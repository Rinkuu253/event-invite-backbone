import { useState, type FormEvent } from 'react';
import type { EventType } from '@undangan/core';
import { api, ApiError, type AgendaItem, type Content, type EventRow, type Person } from './api.ts';

// Indonesia ga punya daylight saving, jadi offset-nya tetap
const ZONES = { 'Asia/Jakarta': ['WIB', 7], 'Asia/Makassar': ['WITA', 8], 'Asia/Jayapura': ['WIT', 9] } as const;
type Zone = keyof typeof ZONES;
const toLocal = (iso: string, z: Zone) => new Date(Date.parse(iso) + ZONES[z][1] * 3600_000).toISOString().slice(0, 16);
const toIso = (local: string, z: Zone) => `${local}:00+0${ZONES[z][1]}:00`;
const slugify = (s: string) => s.normalize('NFD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
/** Kunci yang sudah ada ga pernah diubah walau labelnya diganti, karena RSVP dan check-in nempel ke situ. */
function withKeys(agenda: AgendaItem[]) {
  const used = new Set(['main', ...agenda.flatMap((a) => a.key ?? [])]);
  return agenda.map((a) => {
    if (a.key) return a;
    const base = slugify(a.label).slice(0, 36).replace(/-$/, '') || 'sesi';
    let key = base;
    for (let n = 2; used.has(key); n++) key = `${base}-${n}`;
    used.add(key);
    return { ...a, key };
  });
}
const clean = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '')) as T;

const person: Person = { name: '', fullName: '', parents: '' };
const agendaRow: AgendaItem = { label: '', startsAt: '', place: '', address: '', mapsUrl: '' };

export function EventForm({ event, onSaved }: { event?: EventRow; onSaved: (e: EventRow) => Promise<void> | void }) {
  const [zone, setZone] = useState<Zone>(event && event.config.timeZone in ZONES ? event.config.timeZone as Zone : 'Asia/Jakarta');
  const [type, setType] = useState<EventType>(event?.type ?? 'wedding');
  const [c, setC] = useState<Content>(() => event
    ? { ...event.content, agenda: event.content.agenda.map((a) => ({ ...a, startsAt: toLocal(a.startsAt, zone) })) }
    : { title: '', opening: '', closing: '', agenda: [{ ...agendaRow, label: 'Acara' }], gifts: [] });
  const [split, setSplit] = useState(!!event?.content.agenda.some((a) => a.key));
  const [slug, setSlug] = useState(event?.slug ?? '');
  const [slugTouched, setSlugTouched] = useState(!!event);
  const [status, setStatus] = useState(event?.status ?? 'draft');
  const [themeKey, setThemeKey] = useState(event?.themeKey ?? 'default');
  const [sections, setSections] = useState(event?.config.sections ?? { rsvp: true, wishes: true, gifts: true });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const set = (p: Partial<Content>) => setC((o) => ({ ...o, ...p }));
  const couple = c.couple ?? [person, person];
  const setPerson = (i: 0 | 1, p: Partial<Person>) => set({ couple: couple.map((x, n) => (n === i ? { ...x, ...p } : x)) as [Person, Person] });
  const setAgenda = (i: number, p: Partial<AgendaItem>) => set({ agenda: c.agenda.map((x, n) => (n === i ? { ...x, ...p } : x)) });
  const setGift = (i: number, p: Partial<Content['gifts'][number]>) => set({ gifts: c.gifts.map((x, n) => (n === i ? { ...x, ...p } : x)) });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const rows = split ? withKeys(c.agenda) : c.agenda.map(({ key: _, ...a }) => a);
    const agenda = rows.map((a) => clean({ ...a, startsAt: toIso(a.startsAt, zone) }));
    const startsAt = agenda.map((a) => a.startsAt).sort()[0]!;
    const content = clean({ ...c, agenda, couple: type === 'wedding' ? couple.map(clean) : undefined });
    const data = {
      slug, type, themeKey, status, startsAt, content, config: { ...event?.config, timeZone: zone, sections },
      // Jadwal hapus data ikut geser kalau tanggal acaranya geser
      ...(event && { purgeAt: new Date(Date.parse(event.purgeAt) + Date.parse(startsAt) - Date.parse(event.startsAt)).toISOString() }),
    };
    const send = (extra?: object) => api<EventRow>(event ? 'PATCH' : 'POST', event ? `/events/${event.id}` : '/events', { ...data, ...extra });
    try {
      const saved = await send().catch((err: Error) => {
        if (!(err instanceof ApiError && err.code === 'session_has_data') || !confirm(`${err.message}. Data itu ga bisa dikembalikan. Lanjut?`)) throw err;
        return send({ dropSessions: true });
      });
      set({ agenda: rows });
      await onSaved(saved);
      setMsg({ ok: true, text: 'Tersimpan' });
    } catch (err) { setMsg({ ok: false, text: (err as Error).message }); }
    setBusy(false);
  }

  return (
    <form className="event-form" onSubmit={submit}>
      <fieldset><legend>Dasar</legend>
        <div className="row">
          <label>Judul<input required value={c.title} onChange={(e) => { set({ title: e.target.value }); if (!slugTouched) setSlug(slugify(e.target.value)); }} /></label>
          <label>Slug<input required pattern="[a-z0-9]+(-[a-z0-9]+)*" title="Huruf kecil, angka, dan strip" value={slug} onChange={(e) => { setSlugTouched(true); setSlug(e.target.value); }} /></label>
        </div>
        <div className="row">
          <label>Jenis<select value={type} onChange={(e) => setType(e.target.value as EventType)}><option value="wedding">Pernikahan</option><option value="general">Acara umum</option></select></label>
          <label>Status<select value={status} onChange={(e) => setStatus(e.target.value as EventRow['status'])}><option value="draft">Draf</option><option value="published">Tayang</option><option value="archived">Arsip</option></select></label>
          <label>Zona waktu<select value={zone} onChange={(e) => setZone(e.target.value as Zone)}>{Object.entries(ZONES).map(([k, [n]]) => <option key={k} value={k}>{n}</option>)}</select></label>
          <label>Kode tema<input required value={themeKey} onChange={(e) => setThemeKey(e.target.value)} /></label>
        </div>
      </fieldset>
      {type === 'wedding' && <fieldset><legend>Mempelai</legend>
        {([0, 1] as const).map((i) => <div className="row" key={i}>
          <label>Nama panggilan<input required value={couple[i].name} onChange={(e) => setPerson(i, { name: e.target.value })} /></label>
          <label>Nama lengkap<input required value={couple[i].fullName} onChange={(e) => setPerson(i, { fullName: e.target.value })} /></label>
          <label>Orang tua<input value={couple[i].parents ?? ''} onChange={(e) => setPerson(i, { parents: e.target.value })} /></label>
        </div>)}
      </fieldset>}
      <fieldset><legend>Rangkaian acara</legend>
        <div className="checks"><label><input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} />Pisah tamu, RSVP, dan check-in per rangkaian</label></div>
        {split && <p className="hint">Tiap rangkaian punya daftar undangan sendiri, misalnya akad cuma keluarga dan resepsi semua tamu. {event
          ? 'Kalau baru dipisah sekarang, semua tamu yang ada ikut ke tiap rangkaian. Rangkaian yang ditambah belakangan mulai tanpa tamu.'
          : 'Pilih sesi tiap tamu waktu nambah atau import.'}</p>}
        {c.agenda.map((a, i) => <div className="item" key={i}>
          <div className="row">
            <label>Nama<input required placeholder="Akad" value={a.label} onChange={(e) => setAgenda(i, { label: e.target.value })} /></label>
            <label>Waktu<input required type="datetime-local" value={a.startsAt} onChange={(e) => setAgenda(i, { startsAt: e.target.value })} /></label>
            <label>Tempat<input required value={a.place} onChange={(e) => setAgenda(i, { place: e.target.value })} /></label>
          </div>
          <div className="row">
            <label>Alamat<input value={a.address ?? ''} onChange={(e) => setAgenda(i, { address: e.target.value })} /></label>
            <label>Link Maps<input type="url" value={a.mapsUrl ?? ''} onChange={(e) => setAgenda(i, { mapsUrl: e.target.value })} /></label>
            {c.agenda.length > 1 && <button type="button" onClick={() => set({ agenda: c.agenda.filter((_, n) => n !== i) })}>Hapus</button>}
          </div>
        </div>)}
        <button type="button" onClick={() => set({ agenda: [...c.agenda, { ...agendaRow }] })}>Tambah rangkaian</button>
      </fieldset>
      <fieldset><legend>Teks</legend>
        <label>Pembuka<textarea rows={3} value={c.opening ?? ''} onChange={(e) => set({ opening: e.target.value })} /></label>
        <label>Penutup<textarea rows={3} value={c.closing ?? ''} onChange={(e) => set({ closing: e.target.value })} /></label>
      </fieldset>
      <fieldset><legend>Rekening hadiah</legend>
        {c.gifts.map((g, i) => <div className="row" key={i}>
          <label>Bank<input required value={g.bank} onChange={(e) => setGift(i, { bank: e.target.value })} /></label>
          <label>Nomor<input required inputMode="numeric" value={g.account} onChange={(e) => setGift(i, { account: e.target.value })} /></label>
          <label>Atas nama<input required value={g.holder} onChange={(e) => setGift(i, { holder: e.target.value })} /></label>
          <button type="button" onClick={() => set({ gifts: c.gifts.filter((_, n) => n !== i) })}>Hapus</button>
        </div>)}
        <button type="button" onClick={() => set({ gifts: [...c.gifts, { bank: '', account: '', holder: '' }] })}>Tambah rekening</button>
      </fieldset>
      <fieldset><legend>Bagian yang aktif</legend>
        <div className="checks">{([['rsvp', 'RSVP'], ['wishes', 'Ucapan'], ['gifts', 'Hadiah']] as const).map(([k, n]) =>
          <label key={k}><input type="checkbox" checked={sections[k]} onChange={(e) => setSections({ ...sections, [k]: e.target.checked })} />{n}</label>)}</div>
      </fieldset>
      <div className="save"><button className="primary" disabled={busy}>{busy ? 'Menyimpan…' : 'Simpan acara'}</button>
        <span role="status" className={msg?.ok ? 'ok' : 'error'}>{msg?.text}</span></div>
    </form>
  );
}
