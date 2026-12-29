import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, download, type AdminWish, type EventRow, type Guest, type Stats } from './api.ts';
import { EventForm } from './EventForm.tsx';

const TABS = { guests: 'Tamu', wishes: 'Ucapan', detail: 'Detail acara' } as const;
const RSVP = { attending: 'Hadir', declined: 'Tidak hadir' } as const;

export function EventPage({ event, reload }: { event: EventRow; reload: () => Promise<void> }) {
  const [tab, setTab] = useState<keyof typeof TABS>('guests');
  const [stats, setStats] = useState<Stats | null>(null);
  const loadStats = useCallback(() => { api<Stats>('GET', `/events/${event.id}/stats`).then(setStats, () => setStats(null)); }, [event.id]);
  useEffect(loadStats, [loadStats]);
  return (
    <>
      <header><h1>{event.content.title}</h1>
        <p>{new Date(event.startsAt).toLocaleString('id-ID', { dateStyle: 'full', timeStyle: 'short', timeZone: event.config.timeZone })}. Data tamu dihapus {new Date(event.purgeAt).toLocaleDateString('id-ID', { dateStyle: 'long' })}.</p>
        {event.status !== 'published' && <p className="note">Acara ini belum tayang, jadi link tamu belum bisa dibuka. Ubah statusnya di Detail acara.</p>}
      </header>
      {stats && <dl className="stats">
        <div><dt>Diundang</dt><dd>{stats.invited}</dd></div>
        <div><dt>RSVP hadir</dt><dd>{stats.attending}<small>{stats.attendingPax} orang</small></dd></div>
        <div><dt>Tidak hadir</dt><dd>{stats.declined}</dd></div>
        <div><dt>Belum jawab</dt><dd>{stats.invited - stats.attending - stats.declined}</dd></div>
        <div><dt>Check-in</dt><dd>{stats.checkedIn}<small>{stats.checkedInPax} orang{stats.duplicateScans > 0 && `, ${stats.duplicateScans} scan ganda`}</small></dd></div>
      </dl>}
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
  useEffect(() => { void load(); }, [load]);
  const shown = useMemo(() => {
    const s = q.toLowerCase();
    return guests?.filter((g) => `${g.name} ${g.group ?? ''} ${g.phone ?? ''}`.toLowerCase().includes(s)) ?? [];
  }, [guests, q]);

  async function importRows(data: unknown, type?: string) {
    setMsg(null);
    try {
      const r = await api<{ added: number; skipped: number }>('POST', `${base}/import`, data, type);
      setMsg({ ok: true, text: `${r.added} tamu ditambah${r.skipped ? `, ${r.skipped} dilewati karena sudah ada` : ''}` });
      await load(); onChange();
      return true;
    } catch (e) { fail(e as Error); return false; }
  }
  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form));
    if (await importRows([f])) form.reset();
  }
  return (
    <section>
      <form className="row add" onSubmit={add}>
        <label>Nama<input name="name" required maxLength={120} /></label>
        <label>No HP<input name="phone" inputMode="tel" /></label>
        <label>Grup<input name="group" /></label>
        <label className="narrow">Maks. orang<input name="maxPax" type="number" min={1} max={50} defaultValue={2} required /></label>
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
      <p className="hint">Header CSV: <code>nama,hp,grup,pax</code></p>
      <p role="status" className={msg?.ok ? 'ok' : 'error'}>{msg?.text}</p>
      {guests && (shown.length === 0 ? <p className="empty">{guests.length ? 'Ga ada tamu yang cocok.' : 'Belum ada tamu. Tambah satu per satu atau import CSV.'}</p> :
        <div className="scroll"><table>
          <thead><tr><th>Nama</th><th>Grup</th><th>HP</th><th>RSVP</th><th>Check-in</th><th><span className="sr">Aksi</span></th></tr></thead>
          <tbody>{shown.slice(0, 300).map((g) => <tr key={g.id}>
            <td><strong>{g.name}</strong></td><td>{g.group}</td><td>{g.phone}</td>
            <td>{g.rsvp ? <>{RSVP[g.rsvp]}{g.rsvp === 'attending' && `, ${g.pax} orang`}</> : <span className="muted">Belum jawab</span>}</td>
            <td>{g.checkedInAt && new Date(g.checkedInAt).toLocaleTimeString('id-ID', { timeStyle: 'short', timeZone: event.config.timeZone })}</td>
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
