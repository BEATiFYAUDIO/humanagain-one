CREATE TABLE connected_payouts (
  stripe_payout_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id),
  stripe_account_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  arrival_date TEXT,
  failure_code TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_connected_payouts_host ON connected_payouts(host_id,updated_at);
