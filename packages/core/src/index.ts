/** Kontrak antara backend dan tema. Ngubah file ini = ngubah semua tema. */
import { z } from 'zod';

const url = z.url({ protocol: /^https?$/ });
const person = z.object({
  name: z.string().min(1),
  fullName: z.string().min(1),
  parents: z.string().optional(),
});

/** Kunci sesi bawaan, dipakai acara yang rangkaiannya ga dipisah. */
export const MAIN_SESSION = 'main';
export const sessionKey = z.string().max(40).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'huruf kecil, angka, dan strip saja')
  .refine((k) => k !== MAIN_SESSION, `"${MAIN_SESSION}" dipakai sistem`);

const base = {
  title: z.string().min(1),
  opening: z.string().optional(),
  closing: z.string().optional(),
  agenda: z.array(z.object({
    label: z.string().min(1),
    startsAt: z.iso.datetime({ offset: true }),
    place: z.string().min(1),
    address: z.string().optional(),
    mapsUrl: url.optional(),
    /** Diisi = rangkaian ini jadi sesi sendiri: daftar tamu, RSVP, dan check-in-nya terpisah. */
    key: sessionKey.optional(),
  })).min(1).superRefine((agenda, ctx) => {
    const keys = agenda.flatMap((a) => a.key ?? []);
    if (keys.length && keys.length < agenda.length) ctx.addIssue({ code: 'custom', message: 'isi key di semua rangkaian, atau kosongkan semuanya' });
    if (new Set(keys).size < keys.length) ctx.addIssue({ code: 'custom', message: 'key rangkaian ga boleh sama' });
  }),
  gifts: z.array(z.object({ bank: z.string(), account: z.string(), holder: z.string() })).default([]),
};

export const weddingContent = z.object({ ...base, couple: z.tuple([person, person]) });
export const generalContent = z.object({ ...base, host: z.string().optional() });

export const EVENT_TYPES = ['wedding', 'general'] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export const contentSchemas = { wedding: weddingContent, general: generalContent };

export const eventConfig = z.object({
  accent: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  timeZone: z.string().refine((tz) => {
    try { new Intl.DateTimeFormat('id', { timeZone: tz }); return true; } catch { return false; }
  }, 'zona waktu tidak dikenal').default('Asia/Jakarta'),
  sections: z.object({
    rsvp: z.boolean().default(true),
    wishes: z.boolean().default(true),
    gifts: z.boolean().default(true),
  }).prefault({}),
});
export type EventConfig = z.infer<typeof eventConfig>;

export type Media = { id: string; key: string; kind: 'image' | 'audio' };
type EventCommon = { slug: string; themeKey: string; startsAt: string; config: EventConfig; media: Media[] };
export type PublicEvent = EventCommon & (
  | { type: 'wedding'; content: z.infer<typeof weddingContent> }
  | { type: 'general'; content: z.infer<typeof generalContent> }
);

export const rsvpInput = z.object({
  /** Kunci sesi. Boleh kosong kalau tamunya cuma diundang ke 1 sesi. */
  session: z.string().max(40).optional(),
  status: z.enum(['attending', 'declined']),
  pax: z.number().int().min(0).max(50),
});
export type RsvpInput = z.infer<typeof rsvpInput>;
export type Rsvp = Pick<RsvpInput, 'status' | 'pax'>;

/** Acara tanpa pemisahan punya tepat 1 sesi dengan key "main". */
export type EventSession = { key: string; name: string; startsAt: string };
export type InviteSession = EventSession & { rsvp: Rsvp | null; checkedInAt: string | null };
export type Invite = {
  eventSlug: string; name: string; groupName: string | null; maxPax: number;
  /** Cuma sesi yang tamu ini diundang. */
  sessions: InviteSession[];
};

export const wishInput = z.object({ message: z.string().trim().min(1).max(500) });
export type Wish = { id: string; name: string; message: string; createdAt: string };
export type WishPage = { items: Wish[]; nextCursor: string | null };

export type ScannerGuest = {
  id: string; token: string; name: string; groupName: string | null; maxPax: number; checkedInAt: string | null;
};
/** Token scanner terikat ke 1 sesi, jadi guests cuma berisi tamu sesi itu. */
export type ScannerBundle = { event: { title: string; slug: string }; session: EventSession; guests: ScannerGuest[]; serverTime: string };
export const scanItem = z.object({
  id: z.uuid(), guestId: z.uuid(), pax: z.number().int().min(1).max(50), scannedAt: z.iso.datetime(),
});
export type ScanItem = z.infer<typeof scanItem>;
export const syncInput = z.object({ items: z.array(scanItem).max(500), since: z.iso.datetime().nullable() });
export type SyncResult = {
  accepted: number; checkedIn: { guestId: string; at: string }[]; serverTime: string;
};
