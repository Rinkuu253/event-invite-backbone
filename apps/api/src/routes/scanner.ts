import { Hono } from 'hono';
import { syncInput, type ScannerBundle, type ScannerGuest, type SyncResult } from '@undangan/core';
import { query, tx } from '../db.ts';
import { body, fail } from '../http.ts';
import { sha256 } from '../security.ts';

type Env = { Variables: { scanner: { id: string; event_id: string } } };
export const scannerRoutes = new Hono<Env>();

scannerRoutes.use('*', async (c, next) => {
  const token = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1];
  const [s] = token
    ? await query<{ id: string; event_id: string }>('SELECT id, event_id FROM scanners WHERE token_hash = $1 AND expires_at > now()', [sha256(token)])
    : [];
  if (!s) throw fail(401, 'token scanner tidak valid atau sudah expired');
  c.set('scanner', s);
  await next();
  c.header('Cache-Control', 'no-store');
});

scannerRoutes.get('/bundle', async (c) => {
  const { event_id } = c.get('scanner');
  const [event] = await query<{ title: string; slug: string; now: Date }>(
    `SELECT content->>'title' AS title, slug, now() AS now FROM events WHERE id = $1`, [event_id]);
  const guests = await query<ScannerGuest>(`
    SELECT id, token, name, group_name AS "groupName", max_pax AS "maxPax", checked_in_at AS "checkedInAt"
    FROM guests WHERE event_id = $1 ORDER BY name`, [event_id]);
  return c.json({ event: { title: event!.title, slug: event!.slug }, guests, serverTime: event!.now.toISOString() } satisfies ScannerBundle);
});

/** Idempotent: aman di-retry berkali-kali dengan item yang sama. */
scannerRoutes.post('/sync', async (c) => {
  const { items, since } = await body(c, syncInput);
  const s = c.get('scanner');
  // Urutan tetap, biar 2 device yang sync bareng ga deadlock
  items.sort((a, b) => a.guestId.localeCompare(b.guestId));
  const result = await tx(async (db) => {
    const { rows: [clock] } = await db.query<{ now: Date }>('SELECT now() AS now');
    let accepted = 0;
    if (items.length) {
      const args = [JSON.stringify(items), s.event_id];
      // Jam device bisa ngaco ke depan, jadi dibatasi now(). JOIN guests = tamu event lain dibuang.
      const src = `SELECT i.id, g.id AS guest_id, LEAST(i.pax, g.max_pax) AS pax, LEAST(i."scannedAt", now()) AS scanned_at
        FROM jsonb_to_recordset($1::jsonb) AS i(id uuid, "guestId" uuid, pax int, "scannedAt" timestamptz)
        JOIN guests g ON g.id = i."guestId" AND g.event_id = $2`;
      await db.query(`UPDATE guests g SET checked_in_at = LEAST(COALESCE(g.checked_in_at, x.at), x.at)
        FROM (SELECT guest_id, min(scanned_at) AS at FROM (${src}) s GROUP BY guest_id ORDER BY guest_id) x WHERE g.id = x.guest_id`, args);
      const ins = await db.query(`INSERT INTO check_ins (id, guest_id, scanner_id, pax, scanned_at)
        SELECT id, guest_id, $3::uuid, pax, scanned_at FROM (${src}) s ON CONFLICT (id) DO NOTHING`, [...args, s.id]);
      accepted = ins.rowCount ?? 0;
    }
    // Overlap 60 detik: transaksi device lain bisa commit setelah cursor kita diambil
    const { rows: checkedIn } = await db.query<{ guestId: string; at: string }>(`
      SELECT g.id AS "guestId", g.checked_in_at AS at FROM guests g
      WHERE g.event_id = $1 AND g.checked_in_at IS NOT NULL AND ($2::timestamptz IS NULL OR EXISTS (
        SELECT 1 FROM check_ins ci WHERE ci.guest_id = g.id AND ci.synced_at > $2::timestamptz - interval '60 seconds'))`, [s.event_id, since]);
    return { accepted, checkedIn, serverTime: clock!.now.toISOString() } satisfies SyncResult;
  });
  return c.json(result);
});
