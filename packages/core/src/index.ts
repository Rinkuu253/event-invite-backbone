/** Kontrak antara backend dan tema. Ngubah file ini = ngubah semua tema. */
import { z } from 'zod';

const url = z.url({ protocol: /^https?$/ });
const person = z.object({
  name: z.string().min(1),
  fullName: z.string().min(1),
  parents: z.string().optional(),
});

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
  })).min(1),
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
  status: z.enum(['attending', 'declined']),
  pax: z.number().int().min(0).max(50),
});
export type RsvpInput = z.infer<typeof rsvpInput>;

export type Invite = {
  eventSlug: string; name: string; groupName: string | null; maxPax: number;
  rsvp: RsvpInput | null; checkedInAt: string | null;
};

export const wishInput = z.object({ message: z.string().trim().min(1).max(500) });
export type Wish = { id: string; name: string; message: string; createdAt: string };
export type WishPage = { items: Wish[]; nextCursor: string | null };

export type ScannerGuest = {
  id: string; token: string; name: string; groupName: string | null; maxPax: number; checkedInAt: string | null;
};
export type ScannerBundle = { event: { title: string; slug: string }; guests: ScannerGuest[]; serverTime: string };
export const scanItem = z.object({
  id: z.uuid(), guestId: z.uuid(), pax: z.number().int().min(1).max(50), scannedAt: z.iso.datetime(),
});
export type ScanItem = z.infer<typeof scanItem>;
export const syncInput = z.object({ items: z.array(scanItem).max(500), since: z.iso.datetime().nullable() });
export type SyncResult = {
  accepted: number; checkedIn: { guestId: string; at: string }[]; serverTime: string;
};
