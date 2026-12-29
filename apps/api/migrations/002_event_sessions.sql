-- Sesi (akad, resepsi, ...) diturunkan dari content.agenda yang punya key.
-- Acara tanpa pemisahan punya tepat 1 sesi dengan key 'main'.
CREATE TABLE event_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events ON DELETE CASCADE,
  key text NOT NULL,
  name text NOT NULL,
  starts_at timestamptz NOT NULL,
  sort_order int NOT NULL DEFAULT 0,
  UNIQUE (event_id, key),
  UNIQUE (event_id, id)
);

-- 1 baris = 1 tamu diundang ke 1 sesi, beserta RSVP dan check-in-nya di sesi itu.
-- Menggantikan tabel rsvps dan kolom guests.checked_in_at.
CREATE TABLE guest_sessions (
  guest_id uuid NOT NULL,
  session_id uuid NOT NULL,
  event_id uuid NOT NULL,
  rsvp_status text CHECK (rsvp_status IN ('attending', 'declined')),
  rsvp_pax int CHECK (rsvp_pax >= 0),
  rsvp_at timestamptz,
  checked_in_at timestamptz,
  PRIMARY KEY (guest_id, session_id),
  CHECK ((rsvp_status IS NULL) = (rsvp_pax IS NULL)),
  -- Tamu ga mungkin diundang ke sesi milik acara lain
  FOREIGN KEY (event_id, guest_id) REFERENCES guests (event_id, id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, session_id) REFERENCES event_sessions (event_id, id) ON DELETE CASCADE
);
CREATE INDEX ON guest_sessions (session_id);
CREATE INDEX ON guest_sessions (event_id, guest_id);

INSERT INTO event_sessions (event_id, key, name, starts_at) SELECT id, 'main', 'Acara', starts_at FROM events;
INSERT INTO guest_sessions (guest_id, session_id, event_id, rsvp_status, rsvp_pax, rsvp_at, checked_in_at)
  SELECT g.id, s.id, g.event_id, r.status, r.pax, r.updated_at, g.checked_in_at
  FROM guests g JOIN event_sessions s ON s.event_id = g.event_id LEFT JOIN rsvps r ON r.guest_id = g.id;

ALTER TABLE scanners ADD COLUMN session_id uuid;
UPDATE scanners sc SET session_id = s.id FROM event_sessions s WHERE s.event_id = sc.event_id;
ALTER TABLE scanners ALTER COLUMN session_id SET NOT NULL,
  ADD FOREIGN KEY (event_id, session_id) REFERENCES event_sessions (event_id, id) ON DELETE CASCADE;
CREATE INDEX ON scanners (session_id);

ALTER TABLE check_ins ADD COLUMN session_id uuid;
UPDATE check_ins ci SET session_id = gs.session_id FROM guest_sessions gs WHERE gs.guest_id = ci.guest_id;
ALTER TABLE check_ins ALTER COLUMN session_id SET NOT NULL,
  DROP CONSTRAINT check_ins_guest_id_fkey,
  ADD FOREIGN KEY (guest_id, session_id) REFERENCES guest_sessions (guest_id, session_id) ON DELETE CASCADE;
CREATE INDEX ON check_ins (guest_id, session_id);
CREATE INDEX ON check_ins (session_id);
DROP INDEX check_ins_guest_id_idx;

DROP TABLE rsvps;
ALTER TABLE guests DROP COLUMN checked_in_at;
