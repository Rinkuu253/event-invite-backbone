import { Hono } from 'hono';
import { sign, verify } from 'hono/jwt';
import { z } from 'zod';
import { contentSchemas, eventConfig, EVENT_TYPES, MAIN_SESSION, type EventSession, type EventType, type Rsvp } from '@undangan/core';
import { normalizePhone, parseCsv, toCsv } from '../csv.ts';
import { query, tx } from '../db.ts';
import { body, clientIp, fail, uuidParam } from '../http.ts';
import { hashPassword, newToken, rateLimiter, sha256, verifyPassword } from '../security.ts';
import { pickSessions, sessionsOf, syncSessions } from '../sessions.ts';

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
type EventRow = Omit<z.infer<typeof eventFields>, 'startsAt' | 'purgeAt' | 'content'> & { id: string; startsAt: Date; purgeAt: Date; content: EventContent };

const parseContent = (type: EventType, content: unknown) => z.object({ content: contentSchemas[type] }).parse({ content }).content;
type EventContent = ReturnType<typeof parseContent>;
/** Mulainya sesi terakhir, biar data tamu resepsi ga kehapus gara-gara akadnya jauh lebih dulu. */
const lastStart = (startsAt: string | Date, content: EventContent) =>
  Math.max(new Date(startsAt).getTime(), ...content.agenda.map((a) => Date.parse(a.startsAt)));
const checkDates = (startsAt: string | Date, purgeAt: string | Date, content: EventContent) => {
  if (new Date(purgeAt).getTime() <= lastStart(startsAt, content)) throw fail(400, 'purgeAt harus setelah semua rangkaian acara');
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

adminRoutes.get('/events', async (c) => {
  const rows = await query<EventRow>(`SELECT ${COLS} FROM events WHERE tenant_id = $1 ORDER BY starts_at DESC`, [c.get('tenantId')]);
  return c.json(rows.map((e) => ({ ...e, sessions: sessionsOf(e) })));
});

adminRoutes.get('/events/:id', async (c) => {
  const e = await ownEvent(c.get('tenantId'), uuidParam(c));
  return c.json({ ...e, sessions: sessionsOf(e) });
});

adminRoutes.post('/events', async (c) => {
  const e = await body(c, eventFields.extend({ status: eventFields.shape.status.default('draft'), purgeAt: eventFields.shape.purgeAt.optional(), config: eventConfig.prefault({}) }));
  const content = parseContent(e.type, e.content);
  const purgeAt = e.purgeAt ?? new Date(lastStart(e.startsAt, content) + RETENTION_DAYS * 86400_000).toISOString();
  checkDates(e.startsAt, purgeAt, content);
  const row = await tx(async (db) => {
    const { rows: [row] } = await db.query<EventRow>(`INSERT INTO events (tenant_id, slug, type, theme_key, status, starts_at, purge_at, content, config)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${COLS}`,
      [c.get('tenantId'), e.slug, e.type, e.themeKey, e.status, e.startsAt, purgeAt, content, e.config]).catch(slugTaken);
    await syncSessions(db, row!);
    return row!;
  });
  return c.json({ ...row, sessions: sessionsOf(row) }, 201);
});

/** Sesi yang hilang tapi sudah punya RSVP atau check-in ditolak 409 `session_has_data`, kecuali dropSessions: true. */
adminRoutes.patch('/events/:id', async (c) => {
  const cur = await ownEvent(c.get('tenantId'), uuidParam(c));
  const { dropSessions, ...input } = await body(c, eventFields.extend({ themeKey: z.string().min(1).max(60), dropSessions: z.boolean() }).partial());
  const next = { ...cur, ...input };
  const content = parseContent(next.type, next.content);
  checkDates(next.startsAt, next.purgeAt, content);
  const row = await tx(async (db) => {
    const { rows: [row] } = await db.query<EventRow>(`UPDATE events SET slug=$3, type=$4, theme_key=$5, status=$6, starts_at=$7, purge_at=$8, content=$9, config=$10
    WHERE id = $1 AND tenant_id = $2 RETURNING ${COLS}`,
    [cur.id, c.get('tenantId'), next.slug, next.type, next.themeKey, next.status, next.startsAt, next.purgeAt, content, next.config]).catch(slugTaken);
    if (!row) throw fail(404, 'acara tidak ditemukan');
    await syncSessions(db, row, dropSessions);
    return row;
  });
  return c.json({ ...row, sessions: sessionsOf(row) });
});

type GuestSession = { key: string; rsvp: Rsvp | null; checkedInAt: string | null };
const isSplit = (all: EventSession[]) => all[0]!.key !== MAIN_SESSION;

const guestRow = z.object({
  name: z.string().trim().min(1).max(120),
  phone: z.string().max(30).optional(),
  group: z.string().trim().max(80).optional(),
  maxPax: z.coerce.number().int().min(1).max(50).default(2),
  sessions: z.array(z.string()).optional(),
});

/** JSON [{name, phone, group, maxPax, sessions}] atau text/csv dengan header nama,hp,grup,pax,sesi (mis. "akad|resepsi").
 *  Nama+HP yang sudah ada ga dobel; undangan ke sesi baru ditambahin, yang lama ga pernah dicabut. */
adminRoutes.post('/events/:id/guests/import', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const isCsv = (c.req.header('content-type') ?? '').startsWith('text/csv');
  const raw = isCsv
    ? parseCsv(await c.req.text()).map((r) => ({
        name: r.nama ?? r.name, phone: r.hp ?? r.phone, group: r.grup ?? r.group, maxPax: (r.pax ?? r.maxpax) || undefined,
        sessions: r.sesi?.toLowerCase().split(/[|,;+&\s]+/).filter(Boolean) }))
    : await body(c, z.array(z.unknown()));
  const all = sessionsOf(event);
  const byGuest = new Map<string, { token: string; name: string; phone: string | null; grp: string | null; pax: number; sessions: string[] }>();
  for (const r of z.array(guestRow).min(1).max(5000).parse(raw)) {
    const phone = normalizePhone(r.phone);
    const sessions = pickSessions(all, r.sessions, r.name);
    const key = `${r.name.toLowerCase()}|${phone ?? ''}`;
    const dup = byGuest.get(key);
    if (dup) dup.sessions.push(...sessions);
    else byGuest.set(key, { token: newToken(), name: r.name, phone, grp: r.group || null, pax: r.maxPax, sessions });
  }
  const rows = JSON.stringify([...byGuest.values()]);
  const { added, updated } = await tx(async (db) => {
    // Tahan perubahan sesi acara ini sampai tamunya selesai masuk
    await db.query('SELECT 1 FROM events WHERE id = $1 FOR SHARE', [event.id]);
    const { rows: added } = await db.query<{ id: string }>(`INSERT INTO guests (event_id, token, name, phone, group_name, max_pax)
    SELECT $1, r.token, r.name, r.phone, r.grp, r.pax
    FROM jsonb_to_recordset($2::jsonb) AS r(token text, name text, phone text, grp text, pax int)
    WHERE NOT EXISTS (SELECT 1 FROM guests g WHERE g.event_id = $1 AND lower(g.name) = lower(r.name) AND g.phone IS NOT DISTINCT FROM r.phone)
    RETURNING id`, [event.id, rows]);
    const { rows: invited } = await db.query<{ guest_id: string }>(`INSERT INTO guest_sessions (event_id, guest_id, session_id)
      SELECT $1, g.id, s.id FROM jsonb_to_recordset($2::jsonb) AS r(name text, phone text, sessions jsonb)
      JOIN guests g ON g.event_id = $1 AND lower(g.name) = lower(r.name) AND g.phone IS NOT DISTINCT FROM r.phone
      JOIN event_sessions s ON s.event_id = $1 AND r.sessions ? s.key
      ON CONFLICT DO NOTHING RETURNING guest_id`, [event.id, rows]);
    const isNew = new Set(added.map((g) => g.id));
    return { added: added.length, updated: new Set(invited.map((g) => g.guest_id).filter((g) => !isNew.has(g))).size };
  });
  return c.json({ added, updated, skipped: raw.length - added - updated }, 201);
});

/** ?format=csv buat export lengkap dengan link undangan. */
adminRoutes.get('/events/:id/guests', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const rows = await query<{ id: string; token: string; name: string; phone: string | null; group: string | null; maxPax: number; sessions: GuestSession[] }>(`
    SELECT g.id, g.token, g.name, g.phone, g.group_name AS "group", g.max_pax AS "maxPax",
      COALESCE(json_agg(json_build_object('key', s.key, 'checkedInAt', gs.checked_in_at,
        'rsvp', CASE WHEN gs.rsvp_status IS NULL THEN NULL ELSE json_build_object('status', gs.rsvp_status, 'pax', gs.rsvp_pax) END)
        ORDER BY s.sort_order) FILTER (WHERE s.id IS NOT NULL), '[]') AS sessions
    FROM guests g LEFT JOIN guest_sessions gs ON gs.guest_id = g.id LEFT JOIN event_sessions s ON s.id = gs.session_id
    WHERE g.event_id = $1 GROUP BY g.id ORDER BY g.name`, [event.id]);
  const guests = rows.map(({ token, ...g }) => ({ ...g, link: `${webUrl}/${event.slug}#${token}` }));
  if (c.req.query('format') !== 'csv') return c.json(guests);
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', `attachment; filename="tamu-${event.slug}.csv"`);
  // Acara tanpa pemisahan tetap dapat kolom polos; kalau dipisah, kolomnya per sesi
  const all = sessionsOf(event), split = isSplit(all);
  const col = (name: string, key: string) => (split ? `${name}_${key}` : name);
  return c.body('\uFEFF' + toCsv([
    ['nama', 'hp', 'grup', 'maks_pax', ...(split ? ['sesi'] : []), ...all.flatMap(({ key }) => [col('rsvp', key), col('rsvp_pax', key), col('check_in', key)]), 'link'],
    ...guests.map((g) => [g.name, g.phone, g.group, g.maxPax, ...(split ? [g.sessions.map((s) => s.key).join('|')] : []),
      ...all.flatMap(({ key }) => {
        const s = g.sessions.find((x) => x.key === key);
        return [s?.rsvp?.status ?? null, s?.rsvp?.pax ?? null, s?.checkedInAt ? new Date(s.checkedInAt).toISOString() : null];
      }), g.link]),
  ]));
});

/** Atur ulang undangan sesi 1 tamu. Sesi yang ga disebut dicabut, termasuk RSVP dan check-in-nya. */
adminRoutes.patch('/events/:id/guests/:guestId', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const guestId = uuidParam(c, 'guestId');
  const input = await body(c, z.object({ sessions: z.array(z.string()) }));
  const keys = pickSessions(sessionsOf(event), input.sessions);
  await tx(async (db) => {
    const { rows: [g] } = await db.query('SELECT id FROM guests WHERE id = $1 AND event_id = $2 FOR UPDATE', [guestId, event.id]);
    if (!g) throw fail(404, 'tamu tidak ditemukan');
    await db.query(`DELETE FROM guest_sessions gs USING event_sessions s
      WHERE gs.guest_id = $1 AND s.id = gs.session_id AND NOT s.key = ANY($2)`, [guestId, keys]);
    await db.query(`INSERT INTO guest_sessions (event_id, guest_id, session_id)
      SELECT event_id, $1, id FROM event_sessions WHERE event_id = $2 AND key = ANY($3) ON CONFLICT DO NOTHING`, [guestId, event.id, keys]);
  });
  return c.json({ sessions: keys });
});

adminRoutes.delete('/events/:id/guests/:guestId', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const gone = await query('DELETE FROM guests WHERE id = $1 AND event_id = $2 RETURNING id', [uuidParam(c, 'guestId'), event.id]);
  if (!gone.length) throw fail(404, 'tamu tidak ditemukan');
  return c.body(null, 204);
});

adminRoutes.get('/events/:id/stats', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const [total] = await query<{ guests: number }>('SELECT count(*)::int AS guests FROM guests WHERE event_id = $1', [event.id]);
  // Orang yang masuk dihitung dari scan paling awal; scan kedua dan seterusnya cuma dicatat sebagai ganda
  const sessions = await query(`
    WITH scans AS (
      SELECT ci.session_id, ci.guest_id, (array_agg(ci.pax ORDER BY ci.scanned_at))[1] AS pax, count(*) AS n
      FROM check_ins ci JOIN event_sessions s ON s.id = ci.session_id AND s.event_id = $1 GROUP BY ci.session_id, ci.guest_id)
    SELECT s.key, s.name, count(gs.guest_id)::int AS invited,
      (count(*) FILTER (WHERE gs.rsvp_status = 'attending'))::int AS attending,
      COALESCE(sum(gs.rsvp_pax), 0)::int AS "attendingPax",
      (count(*) FILTER (WHERE gs.rsvp_status = 'declined'))::int AS declined,
      count(gs.checked_in_at)::int AS "checkedIn",
      COALESCE(sum(x.pax), 0)::int AS "checkedInPax",
      (count(*) FILTER (WHERE x.n > 1))::int AS "duplicateScans"
    FROM event_sessions s LEFT JOIN guest_sessions gs ON gs.session_id = s.id
    LEFT JOIN scans x ON x.session_id = gs.session_id AND x.guest_id = gs.guest_id
    WHERE s.event_id = $1 GROUP BY s.id ORDER BY s.sort_order`, [event.id]);
  return c.json({ guests: total!.guests, sessions });
});

adminRoutes.post('/events/:id/scanners', async (c) => {
  const event = await ownEvent(c.get('tenantId'), uuidParam(c));
  const { name, session, expiresAt } = await body(c, z.object({ name: z.string().trim().min(1).max(60), session: z.string().optional(), expiresAt: z.iso.datetime({ offset: true }).optional() }));
  const all = sessionsOf(event);
  const [key] = pickSessions(all, session === undefined ? undefined : [session]);
  const token = newToken();
  const exp = expiresAt ?? new Date(Date.parse(all.find((s) => s.key === key)!.startsAt) + 2 * 86400_000).toISOString();
  const [s] = await query<{ id: string }>(`INSERT INTO scanners (event_id, session_id, name, token_hash, expires_at)
    SELECT event_id, id, $3, $4, $5 FROM event_sessions WHERE event_id = $1 AND key = $2 RETURNING id`, [event.id, key, name, sha256(token), exp]);
  if (!s) throw fail(409, 'sesi baru saja berubah, coba lagi');
  // Token cuma muncul sekali; DB nyimpen hash-nya doang
  return c.json({ id: s.id, name, session: key, expiresAt: exp, token }, 201);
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
