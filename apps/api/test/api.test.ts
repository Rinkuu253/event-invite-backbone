import './env.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { app } from '../src/app.ts';
import { pool, query } from '../src/db.ts';
import { parseCsv, normalizePhone, toCsv } from '../src/csv.ts';
import { purgeExpired } from '../src/purge.ts';
import { hashPassword } from '../src/security.ts';

const call = async (method: string, path: string, o: { auth?: string; body?: unknown; csv?: string } = {}) => {
  const res = await app.request(path, {
    method, headers: { ...(o.auth && { Authorization: `Bearer ${o.auth}` }), 'Content-Type': o.csv ? 'text/csv' : 'application/json' },
    body: o.csv ?? (o.body === undefined ? undefined : JSON.stringify(o.body)),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};
const slug = `t-${randomUUID().slice(0, 8)}`;
const emails = [`${slug}-a@x.test`, `${slug}-b@x.test`];
const event = {
  slug, type: 'general', status: 'published', startsAt: '2030-01-10T09:00:00+07:00',
  content: { title: 'Tes', agenda: [{ label: 'Mulai', startsAt: '2030-01-10T09:00:00+07:00', place: 'Aula' }] },
};
let a = '', b = '', id = '', guests: { id: string; name: string; phone: string; link: string }[] = [];
const tok = (i: number) => guests[i]!.link.split('#')[1]!;

before(async () => {
  const hash = await hashPassword('rahasia-sekali');
  for (const e of emails) {
    const [t] = await query<{ id: string }>('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [e]);
    await query('INSERT INTO users (tenant_id, email, password_hash) VALUES ($1,$2,$3)', [t!.id, e, hash]);
  }
  a = (await call('POST', '/v1/admin/login', { body: { email: emails[0], password: 'rahasia-sekali' } })).json.token;
  b = (await call('POST', '/v1/admin/login', { body: { email: emails[1], password: 'rahasia-sekali' } })).json.token;
  const r = await call('POST', '/v1/admin/events', { auth: a, body: event });
  assert.equal(r.status, 201, r.text);
  id = r.json.id;
  const imp = await call('POST', `/v1/admin/events/${id}/guests/import`, { auth: a, csv: 'nama;hp;grup;pax\r\nAni;0812-111;Kantor;2\r\n"Budi; S.T.";+62813222;;4\r\nAni;62812111;x;2' });
  assert.deepEqual(imp.json, { added: 2, skipped: 1 });
  guests = (await call('GET', `/v1/admin/events/${id}/guests`, { auth: a })).json;
});
after(async () => { await query('DELETE FROM tenants WHERE name = ANY($1)', [emails]); await pool.end(); });

test('csv', () => {
  assert.deepEqual(parseCsv('\uFEFFnama,hp\n"A ""x"", b",1\n\n'), [{ nama: 'A "x", b', hp: '1' }]);
  assert.equal(normalizePhone('0812 3-4'), '6281234');
  assert.equal(toCsv([['=1+1', null]]), '"\'=1+1",""');
});
test('auth: tanpa login, password salah, dan tenant lain ditolak', async () => {
  assert.equal((await call('GET', '/v1/admin/events')).status, 401);
  assert.equal((await call('GET', `/v1/admin/events/${id}`, { auth: 'x.y.z' })).status, 401);
  assert.equal((await call('POST', '/v1/admin/login', { body: { email: emails[0], password: 'salah' } })).status, 401);
  for (const [m, p] of [['GET', ''], ['GET', '/guests'], ['GET', '/stats'], ['GET', '/wishes'], ['DELETE', `/guests/${guests[0]!.id}`]] as const) {
    assert.equal((await call(m, `/v1/admin/events/${id}${p}`, { auth: b })).status, 404, `${m} ${p}`);
  }
  assert.deepEqual((await call('GET', '/v1/admin/events', { auth: b })).json, []);
});
test('validasi event: slug dobel, content salah, slug kepakai sistem', async () => {
  assert.equal((await call('POST', '/v1/admin/events', { auth: a, body: event })).status, 409);
  assert.equal((await call('POST', '/v1/admin/events', { auth: a, body: { ...event, slug: `${slug}-x`, type: 'wedding' } })).status, 400);
  assert.equal((await call('POST', '/v1/admin/events', { auth: a, body: { ...event, slug: 'admin' } })).status, 400);
});
test('patch sebagian ga nge-reset field lain', async () => {
  await call('PATCH', `/v1/admin/events/${id}`, { auth: a, body: { themeKey: 'jawa' } });
  const r = await call('PATCH', `/v1/admin/events/${id}`, { auth: a, body: { status: 'draft' } });
  assert.equal(r.json.themeKey, 'jawa');
  assert.equal((await call('GET', `/v1/events/${slug}`)).status, 404, 'draft ga boleh kebuka');
  assert.equal((await call('GET', `/v1/invites/${tok(0)}`)).status, 404);
  await call('PATCH', `/v1/admin/events/${id}`, { auth: a, body: { status: 'published' } });
});
test('event publik cacheable dan ga bocorin data internal', async () => {
  const r = await call('GET', `/v1/events/${slug}`);
  assert.match(r.headers.get('cache-control')!, /s-maxage=60/);
  assert.equal(r.json.id, undefined);
  assert.ok(!r.text.includes('Ani'));
});
test('rsvp: upsert dan batas pax', async () => {
  const p = `/v1/invites/${tok(0)}/rsvp`;
  assert.equal((await call('PUT', p, { body: { status: 'attending', pax: 3 } })).status, 400);
  assert.equal((await call('PUT', p, { body: { status: 'attending', pax: 1 } })).status, 200);
  assert.equal((await call('PUT', p, { body: { status: 'attending', pax: 2 } })).status, 200);
  const inv = await call('GET', `/v1/invites/${tok(0)}`);
  assert.deepEqual(inv.json.rsvp, { status: 'attending', pax: 2 });
  assert.equal(inv.headers.get('cache-control'), 'no-store');
  assert.ok(!inv.text.includes('62812111'), 'no HP ga boleh ikut keluar');
});
test('ucapan: rate limit, sembunyikan, pagination', async () => {
  for (let i = 0; i < 3; i++) assert.equal((await call('POST', `/v1/invites/${tok(0)}/wishes`, { body: { message: `w${i}` } })).status, 201);
  assert.equal((await call('POST', `/v1/invites/${tok(0)}/wishes`, { body: { message: 'x' } })).status, 429);
  const [w] = (await call('GET', `/v1/admin/events/${id}/wishes`, { auth: a })).json;
  await call('PATCH', `/v1/admin/events/${id}/wishes/${w.id}`, { auth: a, body: { isHidden: true } });
  assert.equal((await call('GET', `/v1/events/${slug}/wishes`)).json.items.length, 2);
  await query(`INSERT INTO wishes (event_id, guest_id, message) SELECT $1, $2, 'b' || n FROM generate_series(1, 40) n`, [id, guests[1]!.id]);
  const seen = new Set<string>(); let cursor = '';
  do {
    const p = (await call('GET', `/v1/events/${slug}/wishes${cursor && `?cursor=${encodeURIComponent(cursor)}`}`)).json;
    for (const i of p.items) { assert.ok(!seen.has(i.id)); seen.add(i.id); }
    cursor = p.nextCursor ?? '';
  } while (cursor);
  assert.equal(seen.size, 42);
  assert.equal((await call('GET', `/v1/events/${slug}/wishes?cursor=ngaco`)).status, 400);
});
test('scanner: idempotent, scan paling awal menang, event lain dibuang, delta sync', async () => {
  const mk = async (name: string) => (await call('POST', `/v1/admin/events/${id}/scanners`, { auth: a, body: { name } })).json.token as string;
  const [s1, s2] = [await mk('Gate 1'), await mk('Gate 2')];
  assert.equal((await call('GET', '/v1/scanner/bundle', { auth: 'salah' })).status, 401);
  const bundle = (await call('GET', '/v1/scanner/bundle', { auth: s1 })).json;
  assert.equal(bundle.guests.length, 2);
  const g = guests[0]!.id;
  const item = { id: randomUUID(), guestId: g, pax: 2, scannedAt: '2026-01-01T10:05:00.000Z' };
  const items = [item, { ...item, id: randomUUID(), guestId: randomUUID() }];
  assert.equal((await call('POST', '/v1/scanner/sync', { auth: s1, body: { items, since: null } })).json.accepted, 1);
  assert.equal((await call('POST', '/v1/scanner/sync', { auth: s1, body: { items, since: null } })).json.accepted, 0);
  const r = await call('POST', '/v1/scanner/sync', { auth: s2, body: { items: [{ ...item, id: randomUUID(), scannedAt: '2026-01-01T10:00:00.000Z' }], since: bundle.serverTime } });
  assert.deepEqual(r.json.checkedIn, [{ guestId: g, at: '2026-01-01T10:00:00.000Z' }]);
  const st = (await call('GET', `/v1/admin/events/${id}/stats`, { auth: a })).json;
  assert.deepEqual([st.invited, st.attendingPax, st.checkedIn, st.checkedInPax, st.duplicateScans], [2, 2, 1, 2, 1]);
});
test('sync paralel 20 device ga deadlock', async () => {
  const s = (await call('POST', `/v1/admin/events/${id}/scanners`, { auth: a, body: { name: 'P' } })).json.token;
  const rs = await Promise.all(Array.from({ length: 20 }, (_, n) => call('POST', '/v1/scanner/sync', { auth: s, body: { since: null,
    items: (n % 2 ? guests : [...guests].reverse()).map((g) => ({ id: randomUUID(), guestId: g.id, pax: 1, scannedAt: new Date().toISOString() })) } })));
  assert.ok(rs.every((r) => r.status === 200));
});
test('purge hapus data tamu dan arsipkan acara', async () => {
  await query(`UPDATE events SET starts_at = now() - interval '9 days', purge_at = now() - interval '1 day' WHERE id = $1`, [id]);
  assert.equal(await purgeExpired(), 2);
  assert.equal((await call('GET', `/v1/admin/events/${id}`, { auth: a })).json.status, 'archived');
});
