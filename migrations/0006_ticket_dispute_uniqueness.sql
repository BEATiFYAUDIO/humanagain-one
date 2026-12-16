DROP INDEX IF EXISTS idx_booking_complaints_open_category;
CREATE UNIQUE INDEX idx_booking_complaints_open_ticket_category ON booking_complaints(ticket_id,category) WHERE status='open';
