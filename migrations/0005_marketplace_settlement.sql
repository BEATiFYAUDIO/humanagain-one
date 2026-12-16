ALTER TABLE occurrences ADD COLUMN completion_submitted_at TEXT;
ALTER TABLE occurrences ADD COLUMN completion_note TEXT;
ALTER TABLE occurrences ADD COLUMN reviewed_by TEXT REFERENCES users(id);
ALTER TABLE occurrences ADD COLUMN review_note TEXT;
ALTER TABLE occurrences ADD COLUMN reminder_queued_at TEXT;
ALTER TABLE payments ADD COLUMN processing_fee_minor INTEGER;
ALTER TABLE payments ADD COLUMN balance_transaction_id TEXT;
ALTER TABLE host_transfers ADD COLUMN destination_payment_id TEXT;
ALTER TABLE host_transfers ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
INSERT OR IGNORE INTO platform_settings(key,value) VALUES ('post_event_review_hours','24');

CREATE TABLE host_obligations (
  booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
  host_id TEXT NOT NULL REFERENCES hosts(id),
  gross_minor INTEGER NOT NULL CHECK(gross_minor>=0),
  commission_minor INTEGER NOT NULL CHECK(commission_minor>=0),
  entitlement_minor INTEGER NOT NULL CHECK(entitlement_minor>=0),
  refunded_gross_minor INTEGER NOT NULL DEFAULT 0,
  refunded_commission_minor INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending_event_completion','pending_review','eligible_for_release','transfer_processing','transferred_to_connected_account','bank_payout_pending','paid','blocked','refunded','failed')),
  state_reason TEXT,
  review_hours INTEGER NOT NULL DEFAULT 24,
  review_ends_at TEXT,
  released_at TEXT,
  paid_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_host_obligations_state ON host_obligations(state,review_ends_at);

INSERT OR IGNORE INTO host_obligations(booking_id,host_id,gross_minor,commission_minor,entitlement_minor,currency,state,state_reason,review_hours,released_at)
SELECT b.id,b.host_id,b.amount_minor,b.fee_minor,t.amount_minor,b.currency,
  CASE WHEN b.status='refunded' THEN 'refunded' WHEN t.status='transferred' THEN 'transferred_to_connected_account' WHEN t.status='failed' THEN 'failed' ELSE 'pending_event_completion' END,
  'Migrated from prior transfer ledger',24,t.transferred_at
FROM host_transfers t JOIN bookings b ON b.id=t.booking_id;

CREATE TABLE booking_complaints (
  id TEXT PRIMARY KEY,
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  category TEXT NOT NULL CHECK(category IN ('host_no_show','event_cancelled','not_delivered','other_material_problem')),
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','dismissed')),
  outcome TEXT CHECK(outcome IN ('upheld','dismissed')),
  resolution_note TEXT,
  resolved_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT
);
CREATE INDEX idx_booking_complaints_open ON booking_complaints(booking_id,status);
CREATE UNIQUE INDEX idx_booking_complaints_open_category ON booking_complaints(booking_id,category) WHERE status='open';

CREATE TABLE payment_costs (
  id TEXT PRIMARY KEY,
  booking_id TEXT REFERENCES bookings(id),
  cost_type TEXT NOT NULL CHECK(cost_type IN ('processing','connect','other')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>=0),
  currency TEXT NOT NULL,
  stripe_reference TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE payout_allocations (
  booking_id TEXT PRIMARY KEY REFERENCES bookings(id),
  stripe_payout_id TEXT NOT NULL REFERENCES connected_payouts(stripe_payout_id),
  amount_minor INTEGER NOT NULL,
  confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE ticket_refunds (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id),
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  stripe_refund_id TEXT UNIQUE,
  amount_minor INTEGER NOT NULL,
  host_reduction_minor INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','succeeded','failed')),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT
);

CREATE TABLE payment_disputes (
  stripe_dispute_id TEXT PRIMARY KEY,
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_payment_disputes_booking ON payment_disputes(booking_id);
