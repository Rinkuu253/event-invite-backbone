import { Hono } from 'hono';
import { syncInput, type ScannerBundle, type ScannerGuest, type SyncResult } from '@undangan/core';
import { query, tx } from '../db.ts';
import { body, fail } from '../http.ts';
import { sha256 } from '../security.ts';

type Scanner = { id: string; event_id: string; session_id: string };
type Env = { Variables: { scanner: Scanner } };
export const scannerRoutes = new Hono<Env>();

scannerRoutes.use('*', async (c, next) => {
  const token = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1];
  const [s] = token
    ? await query<Scanner>('SELECT id, event_id, session_id FROM scanners WHERE token_hash = $1 AND expires_at > now()', [sha256(token)])
    : [];
  if (!s) throw fail(401, 'token scanner tidak valid atau sudah expired');
  c.set('scanner', s);
  await next();
  c.header('Cache-Control', 'no-store');
});

scannerRoutes.get('/bundle', async (c) => {
  const { session_id } = c.get('scanner');
  const [event] = await query<{ title: string; slug: string; key: string; name: string; startsAt: Date; now: Date }>(`
    SELECT e.content->>'title' AS title, e.slug, s.key, s.name, s.starts_at AS "startsAt", now() AS now
    FROM event_sessions s JOIN events e ON e.id = s.event_id WHERE s.id = $1`, [session_id]);
  if (!event) throw fail(401, 'sesi scanner ini sudah dihapus');
  const guests = await query<ScannerGuest>(`
    SELECT g.id, g.token, g.name, g.group_name AS "groupName", g.max_pax AS "maxPax", gs.checked_in_at AS "checkedInAt"
    FROM guest_sessions gs JOIN guests g ON g.id = gs.guest_id WHERE gs.session_id = $1 ORDER BY g.name`, [session_id]);
  return c.json({
    event: { title: event.title, slug: event.slug }, session: { key: event.key, name: event.name, startsAt: event.startsAt.toISOString() },
    guests, serverTime: event.now.toISOString(),
  } satisfies ScannerBundle);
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
      const args = [JSON.stringify(items), s.session_id];
      // Jam device bisa ngaco ke depan, jadi dibatasi now(). JOIN guest_sessions = tamu acara atau sesi lain dibuang.
      const src = `SELECT i.id, g.id AS guest_id, LEAST(i.pax, g.max_pax) AS pax, LEAST(i."scannedAt", now()) AS scanned_at
        FROM jsonb_to_recordset($1::jsonb) AS i(id uuid, "guestId" uuid, pax int, "scannedAt" timestamptz)
        JOIN guest_sessions gs ON gs.guest_id = i."guestId" AND gs.session_id = $2 JOIN guests g ON g.id = gs.guest_id`;
      await db.query(`UPDATE guest_sessions gs SET checked_in_at = LEAST(COALESCE(gs.checked_in_at, x.at), x.at)
        FROM (SELECT guest_id, min(scanned_at) AS at FROM (${src}) s GROUP BY guest_id ORDER BY guest_id) x WHERE gs.guest_id = x.guest_id AND gs.session_id = $2`, args);
      const ins = await db.query(`INSERT INTO check_ins (id, guest_id, session_id, scanner_id, pax, scanned_at)
        SELECT id, guest_id, $2, $3::uuid, pax, scanned_at FROM (${src}) s ON CONFLICT (id) DO NOTHING`, [...args, s.id]);
      accepted = ins.rowCount ?? 0;
    }
    // Overlap 60 detik: transaksi device lain bisa commit setelah cursor kita diambil
    const { rows: checkedIn } = await db.query<{ guestId: string; at: string }>(`
      SELECT gs.guest_id AS "guestId", gs.checked_in_at AS at FROM guest_sessions gs
      WHERE gs.session_id = $1 AND gs.checked_in_at IS NOT NULL AND ($2::timestamptz IS NULL OR EXISTS (
        SELECT 1 FROM check_ins ci WHERE ci.guest_id = gs.guest_id AND ci.session_id = $1 AND ci.synced_at > $2::timestamptz - interval '60 seconds'))`, [s.session_id, since]);
    return { accepted, checkedIn, serverTime: clock!.now.toISOString() } satisfies SyncResult;
  });
  return c.json(result);
});
