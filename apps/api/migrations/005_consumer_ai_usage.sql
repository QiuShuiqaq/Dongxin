CREATE TABLE dongxin.consumer_ai_daily_usage (
  user_id uuid NOT NULL REFERENCES dongxin.consumer_users(id) ON DELETE CASCADE,
  usage_date date NOT NULL,
  requests integer NOT NULL CHECK (requests > 0),
  PRIMARY KEY (user_id, usage_date)
);

CREATE TABLE dongxin.consumer_ai_device_daily_usage (
  device_id text NOT NULL,
  usage_date date NOT NULL,
  requests integer NOT NULL CHECK (requests > 0),
  PRIMARY KEY (device_id, usage_date)
);

CREATE UNIQUE INDEX consumer_claim_codes_hash_idx
  ON dongxin.consumer_claim_codes (code_hash);
