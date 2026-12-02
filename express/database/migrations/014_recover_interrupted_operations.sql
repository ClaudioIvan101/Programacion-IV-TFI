-- Up Migration
ALTER TABLE lead_assignments ADD COLUMN notification_claimed_at TIMESTAMPTZ;

-- Delivery from an interrupted legacy process cannot be established reliably.
UPDATE lead_assignments SET notification_status = 'uncertain' WHERE notification_status = 'sending';

ALTER TABLE ai_turn_usage ADD COLUMN dispatch_expires_at TIMESTAMPTZ,
  ADD COLUMN dispatch_token UUID;
ALTER TABLE idempotency_records ADD COLUMN claim_token UUID;
CREATE INDEX ai_turn_usage_dispatch_idx ON ai_turn_usage (conversation_id, dispatch_expires_at)
  WHERE dispatch_expires_at IS NOT NULL;

-- Down Migration
ALTER TABLE idempotency_records DROP COLUMN claim_token;
DROP INDEX ai_turn_usage_dispatch_idx;
ALTER TABLE ai_turn_usage DROP COLUMN dispatch_expires_at, DROP COLUMN dispatch_token;
ALTER TABLE lead_assignments DROP COLUMN notification_claimed_at;
