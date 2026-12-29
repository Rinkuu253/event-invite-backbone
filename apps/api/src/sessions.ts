import type pg from 'pg';
import { MAIN_SESSION, type EventSession } from '@undangan/core';
import { fail } from './http.ts';

type Source = { startsAt: string | Date; content: { agenda: { key?: string | undefined; label: string; startsAt: string }[] } };

/** Sesi diturunkan dari agenda: tiap rangkaian yang punya key jadi sesi, tanpa key acaranya punya 1 sesi "main". */
export function sessionsOf({ startsAt, content }: Source): EventSession[] {
  const keyed = content.agenda.flatMap((a) => (a.key ? [{ key: a.key, name: a.label, startsAt: new Date(a.startsAt).toISOString() }] : []));
  return keyed.length ? keyed : [{ key: MAIN_SESSION, name: 'Acara', startsAt: new Date(startsAt).toISOString() }];
}

/** Sesi boleh ga disebut cuma kalau acaranya punya 1 sesi. Selain itu ditolak, biar ga ada tamu yang ga sengaja keundang akad. */
export function pickSessions(all: EventSession[], wanted: string[] | undefined, who?: string): string[] {
  const prefix = who ? `${who}: ` : '';
  const names = all.map((s) => s.key).join(', ');
  if (!wanted?.length) {
    if (all.length === 1) return [all[0]!.key];
    throw fail(400, `${prefix}pilih sesi (${names})`);
  }
  const unknown = wanted.find((k) => !all.some((s) => s.key === k));
  if (unknown !== undefined) throw fail(400, `${prefix}sesi "${unknown}" ga ada, pilihannya ${names}`);
  return all.map((s) => s.key).filter((k) => wanted.includes(k));
}

/** Samain event_sessions dengan agenda. Panggil di transaksi yang sama dengan INSERT/UPDATE events, yang sekaligus ngunci barisnya. */
export async function syncSessions(db: pg.PoolClient, event: Source & { id: string }, dropData = false) {
  const want = sessionsOf(event);
  const { rows: have } = await db.query<{ id: string; key: string; name: string }>('SELECT id, key, name FROM event_sessions WHERE event_id = $1', [event.id]);
  await db.query(`INSERT INTO event_sessions (event_id, key, name, starts_at, sort_order)
    SELECT $1, s->>'key', s->>'name', (s->>'startsAt')::timestamptz, ord
    FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(s, ord)
    ON CONFLICT (event_id, key) DO UPDATE SET name = excluded.name, starts_at = excluded.starts_at, sort_order = excluded.sort_order`,
    [event.id, JSON.stringify(want)]);

  const gone = have.filter((h) => !want.some((w) => w.key === h.key));
  if (!gone.length) return;
  const goneIds = gone.map((g) => g.id);
  // Acara baru dipisah: semua tamu "main" ikut ke tiap sesi beserta jawaban RSVP-nya
  const splitting = gone.some((g) => g.key === MAIN_SESSION);
  if (splitting) {
    await db.query(`INSERT INTO guest_sessions (event_id, guest_id, session_id, rsvp_status, rsvp_pax, rsvp_at)
      SELECT gs.event_id, gs.guest_id, s.id, gs.rsvp_status, gs.rsvp_pax, gs.rsvp_at
      FROM guest_sessions gs JOIN event_sessions s ON s.event_id = gs.event_id AND NOT s.id = ANY($1)
      WHERE gs.session_id = ANY($1)`, [goneIds]);
  } else if (want[0]!.key === MAIN_SESSION) {
    await db.query(`INSERT INTO guest_sessions (event_id, guest_id, session_id)
      SELECT g.event_id, g.id, s.id FROM guests g JOIN event_sessions s ON s.event_id = g.event_id AND s.key = $2
      WHERE g.event_id = $1`, [event.id, MAIN_SESSION]);
  }
  const { rows: [lost] } = await db.query<{ rsvps: number; checkIns: number }>(`
    SELECT count(rsvp_status)::int AS rsvps, count(checked_in_at)::int AS "checkIns" FROM guest_sessions WHERE session_id = ANY($1)`, [goneIds]);
  const rsvps = splitting ? 0 : lost!.rsvps;
  if (!dropData && (rsvps || lost!.checkIns)) {
    throw fail(409, `Perubahan ini menghapus ${rsvps} RSVP dan ${lost!.checkIns} check-in dari sesi ${gone.map((g) => g.name).join(', ')}`, 'session_has_data');
  }
  await db.query('DELETE FROM event_sessions WHERE id = ANY($1)', [goneIds]);
}
