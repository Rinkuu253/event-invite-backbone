import type { EventConfig, EventSession, EventType, Rsvp } from '@undangan/core';

const KEY = 'undangan.token';
export const session = {
  get: () => sessionStorage.getItem(KEY),
  set: (t: string) => sessionStorage.setItem(KEY, t),
  clear: () => sessionStorage.removeItem(KEY),
};

export type AgendaItem = { key?: string; label: string; startsAt: string; place: string; address?: string; mapsUrl?: string };
export type Person = { name: string; fullName: string; parents?: string };
export type Content = {
  title: string; opening?: string; closing?: string; host?: string;
  couple?: [Person, Person]; agenda: AgendaItem[]; gifts: { bank: string; account: string; holder: string }[];
};
export type EventRow = {
  id: string; slug: string; type: EventType; themeKey: string; status: 'draft' | 'published' | 'archived';
  startsAt: string; purgeAt: string; content: Content; config: EventConfig;
  /** Selalu minimal 1. Kalau ga dipisah isinya cuma key "main". */
  sessions: EventSession[];
};
export type Guest = {
  id: string; name: string; phone: string | null; group: string | null; maxPax: number;
  sessions: GuestSession[]; link: string;
};
export type GuestSession = { key: string; rsvp: Rsvp | null; checkedInAt: string | null };
export type Stats = { guests: number; sessions: SessionStats[] };
export type SessionStats = {
  key: string; name: string; invited: number; attending: number; attendingPax: number; declined: number;
  checkedIn: number; checkedInPax: number; duplicateScans: number;
};
export type AdminWish = { id: string; name: string; message: string; isHidden: boolean; createdAt: string };

export class ApiError extends Error {
  code: string | undefined;
  constructor(message: string, code?: string) { super(message); this.code = code; }
}

async function send(method: string, path: string, data?: unknown, type = 'application/json') {
  const token = session.get();
  let res: Response;
  try {
    res = await fetch(`/v1/admin${path}`, {
      method,
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(data !== undefined && { 'Content-Type': type }) },
      body: data === undefined ? undefined : type === 'application/json' ? JSON.stringify(data) : String(data),
    });
  } catch { throw new Error('API ga bisa dihubungi. Cek koneksi lalu coba lagi.'); }
  if (res.ok) return res;
  const err = await res.json().catch(() => ({})) as { error?: string; code?: string; issues?: { path: string; message: string }[] };
  if (res.status === 401 && token) { session.clear(); location.reload(); }
  const detail = err.issues?.map((i) => `${i.path}: ${i.message}`).join('; ');
  throw new ApiError([err.error ?? `Error ${res.status}`, detail].filter(Boolean).join('. '), err.code);
}
export async function api<T>(method: string, path: string, data?: unknown, type?: string): Promise<T> {
  const res = await send(method, path, data, type);
  return (res.status === 204 ? undefined : await res.json()) as T;
}
export async function download(path: string, filename: string) {
  const url = URL.createObjectURL(await (await send('GET', path)).blob());
  Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
