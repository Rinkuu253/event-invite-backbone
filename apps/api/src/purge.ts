import { tx } from './db.ts';

/** Hapus data tamu (plus RSVP, ucapan, check-in) yang lewat purge_at, lalu arsipkan acaranya. */
export async function purgeExpired() {
  return tx(async (db) => {
    const { rows } = await db.query<{ id: string }>('SELECT id FROM events WHERE purge_at <= now()');
    const ids = rows.map((r) => r.id);
    const g = await db.query('DELETE FROM guests WHERE event_id = ANY($1)', [ids]);
    await db.query('DELETE FROM scanners WHERE event_id = ANY($1)', [ids]);
    await db.query(`UPDATE events SET status = 'archived' WHERE id = ANY($1)`, [ids]);
    return g.rowCount ?? 0;
  });
}
