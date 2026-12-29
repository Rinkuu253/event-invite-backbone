CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'staff')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON users (tenant_id);

CREATE TABLE events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE CASCADE,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  type text NOT NULL,
  theme_key text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  starts_at timestamptz NOT NULL,
  purge_at timestamptz NOT NULL,
  content jsonb NOT NULL,
  config jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (purge_at > starts_at)
);
CREATE INDEX ON events (tenant_id);

CREATE TABLE guests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events ON DELETE CASCADE,
  token text NOT NULL UNIQUE,
  name text NOT NULL,
  phone text,
  group_name text,
  max_pax int NOT NULL DEFAULT 2 CHECK (max_pax BETWEEN 1 AND 50),
  checked_in_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, id)
);

CREATE TABLE rsvps (
  guest_id uuid PRIMARY KEY REFERENCES guests ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('attending', 'declined')),
  pax int NOT NULL CHECK (pax >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE wishes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  guest_id uuid NOT NULL,
  message text NOT NULL,
  is_hidden boolean NOT NULL DEFAULT false,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  -- Ucapan ga mungkin nyangkut ke event yang beda dari event tamunya
  FOREIGN KEY (event_id, guest_id) REFERENCES guests (event_id, id) ON DELETE CASCADE
);
CREATE INDEX ON wishes (event_id, created_at DESC, id DESC) WHERE NOT is_hidden;
CREATE INDEX ON wishes (event_id, guest_id);

CREATE TABLE scanners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON scanners (event_id);

CREATE TABLE check_ins (
  id uuid PRIMARY KEY, -- dibuat di device, biar retry sync idempotent
  guest_id uuid NOT NULL REFERENCES guests ON DELETE CASCADE,
  scanner_id uuid NOT NULL REFERENCES scanners ON DELETE CASCADE,
  pax int NOT NULL CHECK (pax >= 1),
  scanned_at timestamptz NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON check_ins (guest_id);
CREATE INDEX ON check_ins (scanner_id);

CREATE TABLE media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events ON DELETE CASCADE,
  r2_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('image', 'audio')),
  sort_order int NOT NULL DEFAULT 0
);
CREATE INDEX ON media (event_id, sort_order);
