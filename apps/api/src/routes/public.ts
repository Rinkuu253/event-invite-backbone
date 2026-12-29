import { Hono } from 'hono';
import { rsvpInput, wishInput, type Invite, type PublicEvent, type Wish, type WishPage } from '@undangan/core';
import { hot, query } from '../db.ts';
import { body, fail } from '../http.ts';
import { rateLimiter } from '../security.ts';

export const publicRoutes = new Hono();

// Limit per tamu, bukan per IP: satu WiFi venue atau operator seluler bisa berbagi 1 IP.
const rsvpLimit = rateLimiter(20, 10 * 60_000);
const wishLimit = rateLimiter(3, 10 * 60_000);

publicRoutes.get('/events/:slug', async (c) => {
  const [e] = await hot<PublicEvent>('event_by_slug', `
    SELECT e.slug, e.type, e.theme_key AS "themeKey", e.starts_at AS "startsAt", e.content, e.config,
      COALESCE((SELECT json_agg(json_build_object('id', m.id, 'key', m.r2_key, 'kind', m.kind) ORDER BY m.sort_order, m.id)
        FROM media m WHERE m.event_id = e.id), '[]') AS media
    FROM events e WHERE e.slug = $1 AND e.status = 'published'`, [c.req.param('slug')]);
  if (!e) throw fail(404, 'acara tidak ditemukan');
  c.header('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
  return c.json(e);
});

const CURSOR = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)_([0-9a-f-]{36})$/;
publicRoutes.get('/events/:slug/wishes', async (c) => {
  const raw = c.req.query('cursor');
  const cur = raw ? CURSOR.exec(raw) : null;
  if (raw && (!cur || Number.isNaN(Date.parse(cur[1]!)))) throw fail(400, 'cursor tidak valid');
  const rows = await hot<Omit<Wish, 'createdAt'> & { createdAt: Date }>('wishes_page', `
    SELECT w.id, g.name, w.message, w.created_at AS "createdAt"
    FROM wishes w JOIN guests g ON g.id = w.guest_id
    WHERE w.event_id = (SELECT id FROM events WHERE slug = $1 AND status = 'published')
      AND NOT w.is_hidden
      AND ($2::timestamptz IS NULL OR (w.created_at, w.id) < ($2::timestamptz, $3::uuid))
    ORDER BY w.created_at DESC, w.id DESC LIMIT 21`, [c.req.param('slug'), cur?.[1] ?? null, cur?.[2] ?? null]);
  const items = rows.slice(0, 20).map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  const last = items.at(-1);
  c.header('Cache-Control', 'public, max-age=0, s-maxage=15, stale-while-revalidate=30');
  return c.json({ items, nextCursor: rows.length > 20 && last ? `${last.createdAt}_${last.id}` : null } satisfies WishPage);
});

publicRoutes.use('/invites/*', async (c, next) => { await next(); c.header('Cache-Control', 'no-store'); });

publicRoutes.get('/invites/:token', async (c) => {
  const [g] = await hot<Invite>('invite_by_token', `
    SELECT e.slug AS "eventSlug", g.name, g.group_name AS "groupName", g.max_pax AS "maxPax", g.checked_in_at AS "checkedInAt",
      CASE WHEN r.guest_id IS NULL THEN NULL ELSE json_build_object('status', r.status, 'pax', r.pax) END AS rsvp
    FROM guests g JOIN events e ON e.id = g.event_id AND e.status = 'published'
    LEFT JOIN rsvps r ON r.guest_id = g.id
    WHERE g.token = $1`, [c.req.param('token')]);
  if (!g) throw fail(404, 'undangan tidak ditemukan');
  return c.json(g);
});

async function guestByToken(token: string) {
  const [g] = await hot<{ id: string; event_id: string; max_pax: number; config: { sections?: { rsvp?: boolean; wishes?: boolean } } }>('guest_by_token', `
    SELECT g.id, g.event_id, g.max_pax, e.config FROM guests g
    JOIN events e ON e.id = g.event_id AND e.status = 'published' WHERE g.token = $1`, [token]);
  if (!g) throw fail(404, 'undangan tidak ditemukan');
  return g;
}

publicRoutes.put('/invites/:token/rsvp', async (c) => {
  const input = await body(c, rsvpInput);
  const g = await guestByToken(c.req.param('token'));
  if (!rsvpLimit(g.id)) throw fail(429, 'terlalu sering, coba lagi nanti');
  if (g.config.sections?.rsvp === false) throw fail(403, 'RSVP ditutup');
  const pax = input.status === 'attending' ? input.pax : 0;
  if (input.status === 'attending' && (pax < 1 || pax > g.max_pax)) throw fail(400, `jumlah tamu harus 1 sampai ${g.max_pax}`);
  await query(`INSERT INTO rsvps (guest_id, status, pax) VALUES ($1, $2, $3)
    ON CONFLICT (guest_id) DO UPDATE SET status = excluded.status, pax = excluded.pax, updated_at = now()`, [g.id, input.status, pax]);
  return c.json({ status: input.status, pax });
});

publicRoutes.post('/invites/:token/wishes', async (c) => {
  const { message } = await body(c, wishInput);
  const g = await guestByToken(c.req.param('token'));
  if (g.config.sections?.wishes === false) throw fail(403, 'ucapan ditutup');
  if (!wishLimit(g.id)) throw fail(429, 'terlalu sering, coba lagi nanti');
  const [w] = await query<Wish>(`
    WITH w AS (INSERT INTO wishes (event_id, guest_id, message) VALUES ($1, $2, $3) RETURNING *)
    SELECT w.id, g.name, w.message, w.created_at AS "createdAt" FROM w JOIN guests g ON g.id = w.guest_id`, [g.event_id, g.id, message]);
  return c.json(w, 201);
});
