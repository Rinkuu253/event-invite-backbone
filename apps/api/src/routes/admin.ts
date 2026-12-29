import { Hono } from 'hono';
import { sign, verify } from 'hono/jwt';
import { z } from 'zod';
import { contentSchemas, eventConfig, EVENT_TYPES, type EventType } from '@undangan/core';
import { normalizePhone, parseCsv, toCsv } from '../csv.ts';
import { query } from '../db.ts';
import { body, clientIp, fail, uuidParam } from '../http.ts';
import { hashPassword, newToken, rateLimiter, sha256, verifyPassword } from '../security.ts';

const secret = process.env.JWT_SECRET ?? '';
if (secret.length < 32) throw new Error('JWT_SECRET minimal 32 karakter (openssl rand -hex 32)');
const webUrl = (process.env.INVITE_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const RETENTION_DAYS = 90;

type Env = { Variables: { tenantId: string } };
export const adminRoutes = new Hono<Env>();

const loginLimit = rateLimiter(10, 15 * 60_000);
const dummyHash = await hashPassword(newToken());

adminRoutes.post('/login', async (c) => {
  const { email, password } = await body(c, z.object({ email: z.string().max(200), password: z.string().max(200) }));
  if (!loginLimit(clientIp(c))) throw fail(429, 'terlalu banyak percobaan login');
  const [u] = await query<{ id: string; tenant_id: string; password_hash: string }>(
    'SELECT id, tenant_id, password_hash FROM users WHERE email = $1', [email.toLowerCase()]);
  // Tetap hitung hash walau email ga ada, biar waktunya ga ngebocorin email terdaftar
  const ok = await verifyPassword(password, u?.password_hash ?? dummyHash);
  if (!u || !ok) throw fail(401, 'email atau password salah');
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  return c.json({ token: await sign({ sub: u.id, tid: u.tenant_id, exp }, secret, 'HS256') });
});

adminRoutes.use('/events/*', auth);
async function auth(c: import('hono').Context<Env>, next: () => Promise<void>) {
  const token = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1];
  let tid: unknown;
  try { tid = (await verify(token ?? '', secret, 'HS256')).tid; } catch { /* ditolak di bawah */ }
  if (typeof tid !== 'string') throw fail(401, 'login dulu');
  c.set('tenantId', tid);
  await next();
  c.header('Cache-Control', 'no-store');
}

const eventFields = z.object({
  slug: z.string().max(80).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'huruf kecil, angka, dan strip saja')
    .refine((s) => !['scan', 'media', 'api', 'admin'].includes(s), 'slug ini dipakai sistem'),
  type: z.enum(EVENT_TYPES),
  themeKey: z.string().min(1).max(60).default('default'),
  status: z.enum(['draft', 'published', 'archived']),
  startsAt: z.iso.datetime({ offset: true }),
  purgeAt: z.iso.datetime({ offset: true }),
  content: z.unknown(),
  config: eventConfig,
});
const COLS = `id, slug, type, theme_key AS "themeKey", status, starts_at AS "startsAt", purge_at AS "purgeAt", content, config`;
type EventRow = z.infer<typeof eventFields> & { id: string };

const parseContent = (type: EventType, content: unknown) => z.object({ content: contentSchemas[type] }).parse({ content }).content;
const checkDates = (startsAt: string | Date, purgeAt: string | Date) => {
  if (new Date(purgeAt) <= new Date(startsAt)) throw fail(400, 'purgeAt harus setelah startsAt');
};
const slugTaken = (e: unknown) => {
  if ((e as { code?: string }).code === '23505') throw fail(409, 'slug sudah dipakai');
  throw e;
};

async function ownEvent(tenantId: string, id: string) {
  const [e] = await query<EventRow>(`SELECT ${COLS} FROM events WHERE id = $1 AND tenant_id = $2`, [id, tenantId]);
  if (!e) throw fail(404, 'acara tidak ditemukan');
  return e;
}

adminRoutes.get('/events', async (c) =>
  c.json(await query(`SELECT ${COLS} FROM events WHERE tenant_id = $1 ORDER BY starts_at DESC`, [c.get('tenantId')])));

adminRoutes.get('/events/:id', async (c) => c.json(await ownEvent(c.get('tenantId'), uuidParam(c))));

adminRoutes.post('/events', async (c) => {
  const e = await body(c, eventFields.extend({ status: eventFields.shape.status.default('draft'), purgeAt: eventFields.shape.purgeAt.optional(), config: eventConfig.prefault({}) }));
  const purgeAt = e.purgeAt ?? new Date(Date.parse(e.startsAt) + RETENTION_DAYS * 86400_000).toISOString();
  checkDates(e.startsAt, purgeAt);
  const [row] = await query(`INSERT INTO events (tenant_id, slug, type, theme_key, status, starts_at, purge_at, content, config)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${COLS}`,
    [c.get('tenantId'), e.slug, e.type, e.themeKey, e.status, e.startsAt, purgeAt, parseContent(e.type, e.content), e.config]).catch(slugTaken);
  return c.json(row, 201);
});

adminRoutes.patch('/events/:id', async (c) => {
  const cur = await ownEvent(c.get('tenantId'), uuidParam(c));
  const next = { ...cur, ...await body(c, eventFields.extend({ themeKey: z.string().min(1).max(60) }).partial()) };
  checkDates(next.startsAt, next.purgeAt);
  const [row] = await query(`UPDATE events SET slug=$3, type=$4, theme_key=$5, status=$6, starts_at=$7, purge_at=$8, content=$9, config=$10
    WHERE id = $1 AND tenant_id = $2 RETURNING ${COLS}`,
    [cur.id, c.get('tenantId'), next.slug, next.type, next.themeKey, next.status, next.startsAt, next.purgeAt, parseContent(next.type, next.content), next.config]).catch(slugTaken);
  return c.json(row);
});

const guestRow = z.object({
  name: z.string().trim().min(1).max(120),
  phone: z.string().max(30).optional(),
  group: z.string().trim().max(80).optional(),
  maxPax: z.coerce.number().int().min(1).max(50).default(2),
});

/** JSON [{name, phone, group, maxPax}] atau text/csv dengan header nama,hp,grup,pax. Nama+HP yang sama dilewati. */
adminRoutes.post('/events/:id/guests/import', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const isCsv = (c.req.header('content-type') ?? '').startsWith('text/csv');
  const raw = isCsv
    ? parseCsv(await c.req.text()).map((r) => ({
        name: r.nama ?? r.name, phone: r.hp ?? r.phone, group: r.grup ?? r.group, maxPax: (r.pax ?? r.maxpax) || undefined }))
    : await body(c, z.array(z.unknown()));
  const seen = new Set<string>();
  const rows = z.array(guestRow).min(1).max(5000).parse(raw).flatMap((r) => {
    const phone = normalizePhone(r.phone);
    const key = `${r.name.toLowerCase()}|${phone ?? ''}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ token: newToken(), name: r.name, phone, grp: r.group || null, pax: r.maxPax }];
  });
  const added = await query(`INSERT INTO guests (event_id, token, name, phone, group_name, max_pax)
    SELECT $1, r.token, r.name, r.phone, r.grp, r.pax
    FROM jsonb_to_recordset($2::jsonb) AS r(token text, name text, phone text, grp text, pax int)
    WHERE NOT EXISTS (SELECT 1 FROM guests g WHERE g.event_id = $1 AND lower(g.name) = lower(r.name) AND g.phone IS NOT DISTINCT FROM r.phone)
    RETURNING id`, [event.id, JSON.stringify(rows)]);
  return c.json({ added: added.length, skipped: raw.length - added.length }, 201);
});

/** ?format=csv buat export lengkap dengan link undangan. */
adminRoutes.get('/events/:id/guests', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const rows = await query<{ id: string; token: string; name: string; phone: string | null; group: string | null; maxPax: number; rsvp: string | null; pax: number | null; checkedInAt: Date | null }>(`
    SELECT g.id, g.token, g.name, g.phone, g.group_name AS "group", g.max_pax AS "maxPax", r.status AS rsvp, r.pax, g.checked_in_at AS "checkedInAt"
    FROM guests g LEFT JOIN rsvps r ON r.guest_id = g.id WHERE g.event_id = $1 ORDER BY g.name`, [event.id]);
  const guests = rows.map(({ token, ...g }) => ({ ...g, link: `${webUrl}/${event.slug}#${token}` }));
  if (c.req.query('format') !== 'csv') return c.json(guests);
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', `attachment; filename="tamu-${event.slug}.csv"`);
  return c.body('\uFEFF' + toCsv([
    ['nama', 'hp', 'grup', 'maks_pax', 'rsvp', 'rsvp_pax', 'check_in', 'link'],
    ...guests.map((g) => [g.name, g.phone, g.group, g.maxPax, g.rsvp, g.pax, g.checkedInAt?.toISOString() ?? null, g.link]),
  ]));
});

adminRoutes.delete('/events/:id/guests/:guestId', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const gone = await query('DELETE FROM guests WHERE id = $1 AND event_id = $2 RETURNING id', [uuidParam(c, 'guestId'), event.id]);
  if (!gone.length) throw fail(404, 'tamu tidak ditemukan');
  return c.body(null, 204);
});

adminRoutes.get('/events/:id/stats', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const [s] = await query(`
    WITH g AS (SELECT id, checked_in_at FROM guests WHERE event_id = $1),
    first_in AS (SELECT DISTINCT ON (ci.guest_id) ci.guest_id, ci.pax FROM check_ins ci JOIN g ON g.id = ci.guest_id ORDER BY ci.guest_id, ci.scanned_at)
    SELECT (SELECT count(*)::int FROM g) AS invited,
      (SELECT count(*)::int FROM rsvps r JOIN g ON g.id = r.guest_id WHERE r.status = 'attending') AS attending,
      (SELECT COALESCE(sum(r.pax), 0)::int FROM rsvps r JOIN g ON g.id = r.guest_id) AS "attendingPax",
      (SELECT count(*)::int FROM rsvps r JOIN g ON g.id = r.guest_id WHERE r.status = 'declined') AS declined,
      (SELECT count(*)::int FROM g WHERE checked_in_at IS NOT NULL) AS "checkedIn",
      (SELECT COALESCE(sum(pax), 0)::int FROM first_in) AS "checkedInPax",
      (SELECT count(*)::int FROM (SELECT 1 FROM check_ins ci JOIN g ON g.id = ci.guest_id GROUP BY ci.guest_id HAVING count(*) > 1) d) AS "duplicateScans"`, [event.id]);
  return c.json(s);
});

adminRoutes.post('/events/:id/scanners', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const { name, expiresAt } = await body(c, z.object({ name: z.string().trim().min(1).max(60), expiresAt: z.iso.datetime({ offset: true }).optional() }));
  const token = newToken();
  const exp = expiresAt ?? new Date(new Date(event.startsAt).getTime() + 2 * 86400_000).toISOString();
  const [s] = await query<{ id: string }>('INSERT INTO scanners (event_id, name, token_hash, expires_at) VALUES ($1,$2,$3,$4) RETURNING id', [event.id, name, sha256(token), exp]);
  // Token cuma muncul sekali; DB nyimpen hash-nya doang
  return c.json({ id: s!.id, name, expiresAt: exp, token }, 201);
});

adminRoutes.get('/events/:id/wishes', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  return c.json(await query(`SELECT w.id, g.name, w.message, w.is_hidden AS "isHidden", w.created_at AS "createdAt"
    FROM wishes w JOIN guests g ON g.id = w.guest_id WHERE w.event_id = $1 ORDER BY w.created_at DESC LIMIT 1000`, [event.id]));
});
adminRoutes.patch('/events/:id/wishes/:wishId', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const { isHidden } = await body(c, z.object({ isHidden: z.boolean() }));
  const [w] = await query('UPDATE wishes SET is_hidden = $3 WHERE id = $1 AND event_id = $2 RETURNING id, is_hidden AS "isHidden"', [uuidParam(c, 'wishId'), event.id, isHidden]);
  if (!w) throw fail(404, 'ucapan tidak ditemukan');
  return c.json(w);
});

/** Ganti seluruh daftar media. File-nya di-upload sendiri ke R2; di sini cuma key-nya. */
adminRoutes.put('/events/:id/media', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const items = await body(c, z.array(z.object({ key: z.string().regex(/^[\w./-]+$/).max(300), kind: z.enum(['image', 'audio']) })).max(60));
  await query(`WITH del AS (DELETE FROM media WHERE event_id = $1)
    INSERT INTO media (event_id, r2_key, kind, sort_order)
    SELECT $1, m->>'key', m->>'kind', ord FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(m, ord)`, [event.id, JSON.stringify(items)]);
  return c.json({ count: items.length });
});
