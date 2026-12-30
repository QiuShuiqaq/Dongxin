CREATE TABLE dongxin.consumer_users (
  id uuid PRIMARY KEY,
  identity_hash bytea NOT NULL UNIQUE,
  display_name text NOT NULL DEFAULT '家人' CHECK (char_length(display_name) BETWEEN 1 AND 24),
  token_version integer NOT NULL DEFAULT 1 CHECK (token_version > 0),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE dongxin.consumer_claim_codes (
  device_id text PRIMARY KEY,
  code_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz
);

CREATE TABLE dongxin.consumer_memberships (
  device_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES dongxin.consumer_users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('OWNER', 'MEMBER')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, user_id)
);

CREATE UNIQUE INDEX consumer_one_owner_per_device
  ON dongxin.consumer_memberships (device_id) WHERE role = 'OWNER';
CREATE INDEX consumer_memberships_user_idx
  ON dongxin.consumer_memberships (user_id, joined_at DESC);

CREATE TABLE dongxin.consumer_invitations (
  id uuid PRIMARY KEY,
  device_id text NOT NULL,
  issuer_user_id uuid NOT NULL REFERENCES dongxin.consumer_users(id) ON DELETE CASCADE,
  code_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  claimed_by uuid REFERENCES dongxin.consumer_users(id),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX consumer_invitations_device_idx
  ON dongxin.consumer_invitations (device_id, created_at DESC);
CREATE INDEX consumer_invitations_expiry_idx
  ON dongxin.consumer_invitations (expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE dongxin.consumer_proactive_settings (
  device_id text PRIMARY KEY,
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
