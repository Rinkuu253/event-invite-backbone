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
  assert.deepEqual(imp.json, { added: 2, updated: 0, skipped: 1 });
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
  assert.deepEqual(inv.json.sessions.map((s: any) => [s.key, s.startsAt, s.rsvp]), [['main', '2030-01-10T02:00:00.000Z', { status: 'attending', pax: 2 }]]);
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
  assert.equal(st.guests, 2);
  assert.deepEqual(st.sessions, [{ key: 'main', name: 'Acara', invited: 2, attending: 1, attendingPax: 2, declined: 0, checkedIn: 1, checkedInPax: 2, duplicateScans: 1 }]);
});
test('sync paralel 20 device ga deadlock', async () => {
  const s = (await call('POST', `/v1/admin/events/${id}/scanners`, { auth: a, body: { name: 'P' } })).json.token;
  const rs = await Promise.all(Array.from({ length: 20 }, (_, n) => call('POST', '/v1/scanner/sync', { auth: s, body: { since: null,
    items: (n % 2 ? guests : [...guests].reverse()).map((g) => ({ id: randomUUID(), guestId: g.id, pax: 1, scannedAt: new Date().toISOString() })) } })));
  assert.ok(rs.every((r) => r.status === 200));
});

const agenda = (...keys: string[]) => keys.map((key, i) => ({ key, label: key, startsAt: `2030-01-1${i}T09:00:00+07:00`, place: 'Aula' }));
const rsvp = (token: string, body: object) => call('PUT', `/v1/invites/${token}/rsvp`, { body });
async function newEvent(name: string, content: object, csv: string) {
  const r = await call('POST', '/v1/admin/events', { auth: a, body: { ...event, slug: `${slug}-${name}`, content: { title: name, ...content } } });
  assert.equal(r.status, 201, r.text);
  const base = `/v1/admin/events/${r.json.id}`;
  const imp = await call('POST', `${base}/guests/import`, { auth: a, csv });
  assert.equal(imp.status, 201, imp.text);
  const list = async () => (await call('GET', `${base}/guests`, { auth: a })).json as { id: string; name: string; link: string; sessions: any[] }[];
  const token = async (n: string) => (await list()).find((g) => g.name === n)!.link.split('#')[1]!;
  return { base, list, token, stats: async () => (await call('GET', `${base}/stats`, { auth: a })).json.sessions as any[] };
}

test('sesi: undangan, RSVP, dan rekap akad terpisah dari resepsi', async () => {
  const e = await newEvent('pisah', { agenda: agenda('akad', 'resepsi') }, 'nama,sesi\nKel,akad|resepsi\nTeman,resepsi\nTeman2,Resepsi');
  const [kel, teman] = [await e.token('Kel'), await e.token('Teman')];
  assert.deepEqual((await call('GET', `/v1/invites/${teman}`)).json.sessions.map((s: any) => s.key), ['resepsi']);

  assert.equal((await rsvp(kel, { status: 'attending', pax: 2 })).status, 400, 'harus milih sesi');
  assert.equal((await rsvp(kel, { session: 'akad', status: 'declined', pax: 0 })).status, 200);
  assert.equal((await rsvp(kel, { session: 'resepsi', status: 'attending', pax: 2 })).status, 200);
  assert.deepEqual((await call('GET', `/v1/invites/${kel}`)).json.sessions.map((s: any) => [s.key, s.rsvp]),
    [['akad', { status: 'declined', pax: 0 }], ['resepsi', { status: 'attending', pax: 2 }]]);
  assert.equal((await rsvp(teman, { session: 'akad', status: 'attending', pax: 1 })).status, 403);
  assert.equal((await rsvp(teman, { status: 'attending', pax: 1 })).json.session, 'resepsi', 'tamu 1 sesi ga perlu milih');

  assert.deepEqual((await e.stats()).map((s) => [s.key, s.invited, s.attending, s.attendingPax, s.declined]), [['akad', 1, 0, 0, 1], ['resepsi', 3, 2, 3, 0]]);
  const csv = (await call('GET', `${e.base}/guests?format=csv`, { auth: a })).text.split('\r\n');
  assert.match(csv[0]!, /"sesi","rsvp_akad","rsvp_pax_akad","check_in_akad","rsvp_resepsi"/);
  assert.match(csv[1]!, /"akad\|resepsi","declined","0","","attending","2"/);
});
test('sesi: import wajib nyebut sesi, dan import ulang cuma nambah', async () => {
  const e = await newEvent('import', { agenda: agenda('akad', 'resepsi') }, 'nama,sesi\nAni,akad\nAni,resepsi\nBudi,resepsi');
  assert.deepEqual((await e.list()).map((g) => g.sessions.length), [2, 1], 'baris dobel digabung');
  const imp = (csv: string) => call('POST', `${e.base}/guests/import`, { auth: a, csv });
  assert.equal((await imp('nama\nCici')).status, 400);
  assert.equal((await imp('nama,sesi\nCici,pesta')).status, 400);
  assert.deepEqual((await imp('nama,sesi\nAni,akad\nBudi,akad')).json, { added: 0, updated: 1, skipped: 1 });
  assert.deepEqual((await e.list()).map((g) => g.sessions.length), [2, 2]);
});
test('sesi: ganti undangan 1 tamu, sesi lain ga keganggu', async () => {
  const e = await newEvent('ubah', { agenda: agenda('akad', 'resepsi') }, 'nama,sesi\nAni,akad|resepsi');
  const [g] = await e.list();
  await rsvp(await e.token('Ani'), { session: 'resepsi', status: 'attending', pax: 1 });
  const patch = (sessions: string[], auth = a) => call('PATCH', `${e.base}/guests/${g!.id}`, { auth, body: { sessions } });
  assert.equal((await patch(['resepsi'], b)).status, 404, 'tenant lain');
  assert.equal((await patch([])).status, 400);
  assert.equal((await patch(['resepsi'])).status, 200);
  assert.deepEqual((await e.list())[0]!.sessions.map((s) => [s.key, s.rsvp?.pax]), [['resepsi', 1]]);
});
test('sesi: scanner akad cuma nerima tamu akad, dan check-in-nya ga kebawa ke resepsi', async () => {
  const e = await newEvent('scan', { agenda: agenda('akad', 'resepsi') }, 'nama,sesi\nKel,akad|resepsi\nTeman,resepsi');
  const mk = (session?: string) => call('POST', `${e.base}/scanners`, { auth: a, body: { name: 'G', session } });
  assert.equal((await mk()).status, 400);
  const [akad, resepsi] = [(await mk('akad')).json, (await mk('resepsi')).json];
  assert.equal(resepsi.expiresAt, '2030-01-13T02:00:00.000Z', 'expired dihitung dari sesinya');
  const bundle = (await call('GET', '/v1/scanner/bundle', { auth: akad.token })).json;
  assert.deepEqual([bundle.session.key, bundle.guests.map((g: any) => g.name)], ['akad', ['Kel']]);
  const list = await e.list();
  const scan = (auth: string) => call('POST', '/v1/scanner/sync', { auth, body: { since: null,
    items: list.map((g) => ({ id: randomUUID(), guestId: g.id, pax: 1, scannedAt: '2026-01-01T10:00:00.000Z' })) } });
  const r = (await scan(akad.token)).json;
  assert.deepEqual([r.accepted, r.checkedIn.length], [1, 1]);
  assert.deepEqual((await e.stats()).map((s) => [s.key, s.checkedIn]), [['akad', 1], ['resepsi', 0]]);
  assert.equal((await scan(resepsi.token)).json.accepted, 2);
  assert.deepEqual((await e.stats()).map((s) => [s.checkedIn, s.duplicateScans]), [[1, 0], [2, 0]]);
});
test('sesi: misahin acara bawa RSVP, buang sesi yang ada datanya harus dikonfirmasi', async () => {
  const plain = [{ label: 'Acara', startsAt: '2030-01-10T09:00:00+07:00', place: 'Aula' }];
  const e = await newEvent('split', { agenda: plain }, 'nama\nAni');
  const token = await e.token('Ani');
  await rsvp(token, { status: 'attending', pax: 2 });
  const save = (ag: object[], extra = {}) => call('PATCH', e.base, { auth: a, body: { content: { title: 'x', agenda: ag }, ...extra } });
  assert.equal((await save([...plain, ...agenda('akad')])).status, 400, 'key harus semua atau ga sama sekali');
  assert.equal((await save(agenda('akad', 'akad'))).status, 400);
  assert.deepEqual((await save(agenda('akad', 'resepsi'))).json.sessions.map((s: any) => s.key), ['akad', 'resepsi']);
  assert.deepEqual((await e.list())[0]!.sessions.map((s) => [s.key, s.rsvp.pax]), [['akad', 2], ['resepsi', 2]]);
  // Ganti label dan urutan ga nyentuh data
  assert.equal((await save(agenda('akad', 'resepsi').reverse().map((x) => ({ ...x, label: `${x.key} baru` })))).status, 200);
  assert.deepEqual((await e.list())[0]!.sessions.map((s) => [s.key, s.rsvp.pax]), [['resepsi', 2], ['akad', 2]]);
  const no = await save(agenda('resepsi'));
  assert.deepEqual([no.status, no.json.code], [409, 'session_has_data']);
  assert.equal((await call('GET', e.base, { auth: a })).json.sessions.length, 2, 'ditolak = ga ada yang berubah');
  assert.equal((await save(agenda('resepsi'), { dropSessions: true })).status, 200);
  assert.deepEqual((await e.list())[0]!.sessions.map((s) => s.key), ['resepsi']);
  // Sesi baru mulai kosong
  await save(agenda('resepsi', 'after'));
  assert.deepEqual((await e.stats()).map((s) => [s.key, s.invited]), [['resepsi', 1], ['after', 0]]);
});
test('purge hapus data tamu dan arsipkan acara', async () => {
  await query(`UPDATE events SET starts_at = now() - interval '9 days', purge_at = now() - interval '1 day' WHERE id = $1`, [id]);
  assert.equal(await purgeExpired(), 2);
  assert.equal((await call('GET', `/v1/admin/events/${id}`, { auth: a })).json.status, 'archived');
});
