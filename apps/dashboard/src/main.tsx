import { StrictMode, useCallback, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { api, session, type EventRow } from './api.ts';
import { EventForm } from './EventForm.tsx';
import { EventPage } from './EventPage.tsx';
import './style.css';

export const STATUS = { draft: 'Draf', published: 'Tayang', archived: 'Arsip' } as const;

function Login({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true); setError('');
    try {
      const { token } = await api<{ token: string }>('POST', '/login', { email: f.get('email'), password: f.get('password') });
      session.set(token); onDone();
    } catch (err) { setError((err as Error).message); setBusy(false); }
  }
  return (
    <main className="login">
      <h1>Dashboard undangan</h1>
      <form onSubmit={submit}>
        <label>Email<input name="email" type="email" autoComplete="username" required autoFocus /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
        <p className="error" role="alert">{error}</p>
        <button className="primary" disabled={busy}>{busy ? 'Masuk…' : 'Masuk'}</button>
      </form>
    </main>
  );
}

function App() {
  const [authed, setAuthed] = useState(!!session.get());
  const [events, setEvents] = useState<EventRow[] | null>(null);
  const [error, setError] = useState('');
  const [route, setRoute] = useState(location.hash.slice(1));
  useEffect(() => {
    const on = () => setRoute(location.hash.slice(1));
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  const load = useCallback(() => {
    setError('');
    return api<EventRow[]>('GET', '/events').then(setEvents, (e: Error) => setError(e.message));
  }, []);
  useEffect(() => { if (authed) void load(); }, [authed, load]);

  if (!authed) return <Login onDone={() => setAuthed(true)} />;
  const current = events?.find((e) => e.id === route);
  return (
    <div className="shell">
      <nav aria-label="Acara">
        <a className="brand" href="#">Undangan</a>
        <a className="button primary" href="#new">Acara baru</a>
        <ul>
          {events?.map((e) => (
            <li key={e.id}><a href={`#${e.id}`} aria-current={e.id === route ? 'page' : undefined}>
              <strong>{e.content.title}</strong>
              <span>{new Date(e.startsAt).toLocaleDateString('id-ID', { dateStyle: 'medium', timeZone: e.config.timeZone })}, {STATUS[e.status].toLowerCase()}</span>
            </a></li>
          ))}
        </ul>
        <button className="quiet" onClick={() => { session.clear(); setEvents(null); setAuthed(false); }}>Keluar</button>
      </nav>
      <main>
        {error && <p className="error" role="alert">{error} <button onClick={load}>Coba lagi</button></p>}
        {route === 'new' ? <><h1>Acara baru</h1><EventForm onSaved={async (e) => { await load(); location.hash = e.id; }} /></>
          : current ? <EventPage key={current.id} event={current} reload={load} />
          : events && <div className="empty"><h1>{events.length ? 'Pilih acara' : 'Belum ada acara'}</h1>
              <p>{events.length ? 'Buka salah satu acara di daftar buat lihat tamu dan RSVP.' : 'Bikin acara pertama, lalu import daftar tamunya.'}</p></div>}
      </main>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
