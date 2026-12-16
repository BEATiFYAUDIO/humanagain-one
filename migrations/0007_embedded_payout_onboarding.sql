CREATE TABLE payout_stepup_challenges (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id),
  session_hash TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_payout_stepup_host ON payout_stepup_challenges(host_id, expires_at);

CREATE TABLE payout_stepup_authorizations (
  session_hash TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
