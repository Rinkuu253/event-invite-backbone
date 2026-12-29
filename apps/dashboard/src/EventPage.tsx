import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, download, type AdminWish, type EventRow, type Guest, type GuestSession, type Stats } from './api.ts';
import { EventForm } from './EventForm.tsx';

const TABS = { guests: 'Tamu', wishes: 'Ucapan', detail: 'Detail acara' } as const;
const isSplit = (e: EventRow) => e.sessions[0]!.key !== 'main';
const RSVP = { attending: 'Hadir', declined: 'Tidak hadir' } as const;

export function EventPage({ event, reload }: { event: EventRow; reload: () => Promise<void> }) {
  const [tab, setTab] = useState<keyof typeof TABS>('guests');
  const [stats, setStats] = useState<Stats | null>(null);
  const loadStats = useCallback(() => { api<Stats>('GET', `/events/${event.id}/stats`).then(setStats, () => setStats(null)); }, [event.id]);
  // Sesi berubah = rekapnya ikut berubah
  useEffect(loadStats, [loadStats, event]);
  return (
    <>
      <header><h1>{event.content.title}</h1>
        <p>{new Date(event.startsAt).toLocaleString('id-ID', { dateStyle: 'full', timeStyle: 'short', timeZone: event.config.timeZone })}. Data tamu dihapus {new Date(event.purgeAt).toLocaleDateString('id-ID', { dateStyle: 'long' })}.</p>
        {event.status !== 'published' && <p className="note">Acara ini belum tayang, jadi link tamu belum bisa dibuka. Ubah statusnya di Detail acara.</p>}
      </header>
      {stats?.sessions.map((s) => <section key={s.key} aria-label={isSplit(event) ? s.name : 'Rekap'}>
        {isSplit(event) && <h2>{s.name}</h2>}
        <dl className="stats">
          <div><dt>Diundang</dt><dd>{s.invited}</dd></div>
          <div><dt>RSVP hadir</dt><dd>{s.attending}<small>{s.attendingPax} orang</small></dd></div>
          <div><dt>Tidak hadir</dt><dd>{s.declined}</dd></div>
          <div><dt>Belum jawab</dt><dd>{s.invited - s.attending - s.declined}</dd></div>
          <div><dt>Check-in</dt><dd>{s.checkedIn}<small>{s.checkedInPax} orang{s.duplicateScans > 0 && `, ${s.duplicateScans} scan ganda`}</small></dd></div>
        </dl>
      </section>)}
      <div className="tabs">{Object.entries(TABS).map(([k, n]) =>
        <button key={k} aria-pressed={tab === k} onClick={() => setTab(k as keyof typeof TABS)}>{n}</button>)}</div>
      {tab === 'guests' && <Guests event={event} onChange={loadStats} />}
      {tab === 'wishes' && <Wishes event={event} />}
      {tab === 'detail' && <EventForm event={event} onSaved={reload} />}
    </>
  );
}

function Guests({ event, onChange }: { event: EventRow; onChange: () => void }) {
  const [guests, setGuests] = useState<Guest[] | null>(null);
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState('');
  const base = `/events/${event.id}/guests`;
  const fail = (e: Error) => setMsg({ ok: false, text: e.message });
  const load = useCallback(() => api<Guest[]>('GET', base).then(setGuests, fail), [base]);
  useEffect(() => { void load(); }, [load, event]);
  const split = isSplit(event);
  const time = (iso: string) => new Date(iso).toLocaleTimeString('id-ID', { timeStyle: 'short', timeZone: event.config.timeZone });
  const answer = (s: GuestSession | undefined) => (s?.rsvp ? <>{RSVP[s.rsvp.status]}{s.rsvp.status === 'attending' && `, ${s.rsvp.pax} orang`}</> : <span className="muted">Belum jawab</span>);
  const shown = useMemo(() => {
    const s = q.toLowerCase();
    return guests?.filter((g) => `${g.name} ${g.group ?? ''} ${g.phone ?? ''}`.toLowerCase().includes(s)) ?? [];
  }, [guests, q]);

  async function importRows(data: unknown, type?: string) {
    setMsg(null);
    try {
      const r = await api<{ added: number; updated: number; skipped: number }>('POST', `${base}/import`, data, type);
      setMsg({ ok: true, text: `${r.added} tamu ditambah${r.updated ? `, ${r.updated} tamu lama dapat sesi tambahan` : ''}${r.skipped ? `, ${r.skipped} dilewati karena sudah ada` : ''}` });
      await load(); onChange();
      return true;
    } catch (e) { fail(e as Error); return false; }
  }
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const f = { ...Object.fromEntries(data), sessions: split ? data.getAll('sessions') : undefined };
    if (await importRows([f])) form.reset();
  }
  async function toggle(g: Guest, key: string) {
    const cur = g.sessions.find((s) => s.key === key);
    const name = event.sessions.find((s) => s.key === key)!.name;
    if (cur && g.sessions.length === 1) return setMsg({ ok: false, text: `${g.name} cuma diundang ke ${name}. Pilih sesi lain dulu, atau hapus tamunya.` });
    if ((cur?.rsvp || cur?.checkedInAt) && !confirm(`Cabut undangan ${name} buat ${g.name}? RSVP dan check-in-nya di sesi itu ikut terhapus.`)) return;
    const keys = g.sessions.map((s) => s.key);
    setMsg(null);
    try {
      await api('PATCH', `${base}/${g.id}`, { sessions: cur ? keys.filter((k) => k !== key) : [...keys, key] });
      await load(); onChange();
    } catch (e) { fail(e as Error); }
  }
  return (
    <section>
      <form className="row add" onSubmit={add}>
        <label>Nama<input name="name" required maxLength={120} /></label>
        <label>No HP<input name="phone" inputMode="tel" /></label>
        <label>Grup<input name="group" /></label>
        <label className="narrow">Maks. orang<input name="maxPax" type="number" min={1} max={50} defaultValue={2} required /></label>
        {split && <fieldset className="pick"><legend>Diundang ke</legend>{event.sessions.map((s) =>
          <label key={s.key}><input type="checkbox" name="sessions" value={s.key} />{s.name}</label>)}</fieldset>}
        <button className="primary">Tambah tamu</button>
      </form>
      <div className="toolbar">
        <input type="search" aria-label="Cari tamu" placeholder="Cari nama, grup, atau HP" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="button">Import CSV<input type="file" accept=".csv,text/csv" onChange={async (e) => {
          const input = e.currentTarget, file = input.files?.[0];
          if (file) await importRows(await file.text(), 'text/csv');
          input.value = '';
        }} /></label>
        <button onClick={() => download(`${base}?format=csv`, `tamu-${event.slug}.csv`).catch(fail)}>Export CSV + link</button>
      </div>
      <p className="hint">Header CSV: <code>nama,hp,grup,pax{split && ',sesi'}</code>{split && <>. Isi kolom sesi pakai <code>{event.sessions.map((s) => s.key).join('|')}</code> atau salah satunya. Import ulang tamu lama buat nambahin sesinya.</>}</p>
      <p role="status" className={msg?.ok ? 'ok' : 'error'}>{msg?.text}</p>
      {guests && (shown.length === 0 ? <p className="empty">{guests.length ? 'Ga ada tamu yang cocok.' : 'Belum ada tamu. Tambah satu per satu atau import CSV.'}</p> :
        <div className="scroll"><table>
          <thead><tr><th>Nama</th><th>Grup</th><th>HP</th>{split ? event.sessions.map((s) => <th key={s.key}>{s.name}</th>) : <><th>RSVP</th><th>Check-in</th></>}<th><span className="sr">Aksi</span></th></tr></thead>
          <tbody>{shown.slice(0, 300).map((g) => <tr key={g.id}>
            <td><strong>{g.name}</strong></td><td>{g.group}</td><td>{g.phone}</td>
            {split ? event.sessions.map(({ key, name }) => {
              const s = g.sessions.find((x) => x.key === key);
              return <td key={key}><label className="invited">
                <input type="checkbox" checked={!!s} aria-label={`${g.name} diundang ke ${name}`} onChange={() => toggle(g, key)} />
                {s ? <span>{answer(s)}{s.checkedInAt && <small>Masuk {time(s.checkedInAt)}</small>}</span> : <span className="muted">Tidak diundang</span>}
              </label></td>;
            }) : <><td>{answer(g.sessions[0])}</td><td>{g.sessions[0]?.checkedInAt && time(g.sessions[0].checkedInAt)}</td></>}
            <td className="actions">
              <button onClick={() => navigator.clipboard.writeText(g.link).then(() => setCopied(g.id), () => prompt('Copy link ini:', g.link))}>{copied === g.id ? 'Tersalin' : 'Copy link'}</button>
              <button className="danger" onClick={async () => {
                if (!confirm(`Hapus ${g.name}? RSVP dan ucapannya ikut terhapus.`)) return;
                try { await api('DELETE', `${base}/${g.id}`); await load(); onChange(); } catch (e) { fail(e as Error); }
              }}>Hapus</button>
            </td></tr>)}</tbody>
        </table></div>)}
      {shown.length > 300 && <p className="hint">Nampilin 300 dari {shown.length} tamu. Pakai pencarian buat nyaring.</p>}
    </section>
  );
}

function Wishes({ event }: { event: EventRow }) {
  const [wishes, setWishes] = useState<AdminWish[] | null>(null);
  const [error, setError] = useState('');
  const base = `/events/${event.id}/wishes`;
  useEffect(() => { api<AdminWish[]>('GET', base).then(setWishes, (e: Error) => setError(e.message)); }, [base]);
  return (
    <section>
      <p className="error" role="alert">{error}</p>
      {wishes?.length === 0 && <p className="empty">Belum ada ucapan.</p>}
      <ul className="wishes">{wishes?.map((w) => <li key={w.id} className={w.isHidden ? 'hidden' : ''}>
        <div><strong>{w.name}</strong><p>{w.message}</p></div>
        <button onClick={() => api('PATCH', `${base}/${w.id}`, { isHidden: !w.isHidden }).then(
          () => setWishes((l) => l!.map((x) => (x.id === w.id ? { ...x, isHidden: !w.isHidden } : x))), (e: Error) => setError(e.message))}>
          {w.isHidden ? 'Tampilkan' : 'Sembunyikan'}</button>
      </li>)}</ul>
    </section>
  );
}
