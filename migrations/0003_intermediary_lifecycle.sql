ALTER TABLE connected_accounts ADD COLUMN transfer_ready INTEGER NOT NULL DEFAULT 0;
ALTER TABLE connected_accounts ADD COLUMN account_model TEXT NOT NULL DEFAULT 'direct';
ALTER TABLE occurrences ADD COLUMN reconfirmed_at TEXT;
ALTER TABLE occurrences ADD COLUMN completed_at TEXT;
ALTER TABLE occurrences ADD COLUMN cancelled_at TEXT;
ALTER TABLE occurrences ADD COLUMN cancellation_reason TEXT;
ALTER TABLE occurrences ADD COLUMN cancellation_requested_at TEXT;
ALTER TABLE payments ADD COLUMN stripe_charge_id TEXT;
CREATE TABLE attendance_reports (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id),
  status TEXT NOT NULL CHECK(status IN ('attended','no_show')),
  reported_by TEXT NOT NULL REFERENCES users(id),
  reported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  ,resolved_at TEXT
);
CREATE TABLE host_transfers (
  booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
  host_id TEXT NOT NULL REFERENCES hosts(id),
  amount_minor INTEGER NOT NULL CHECK(amount_minor >= 0),
  currency TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'held' CHECK(status IN ('held','processing','transferred','failed','reversed')),
  hold_reason TEXT,
  stripe_transfer_id TEXT UNIQUE,
  last_error TEXT,
  attempted_at TEXT,
  transferred_at TEXT,
  reconciled_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_host_transfers_status ON host_transfers(status,host_id);
