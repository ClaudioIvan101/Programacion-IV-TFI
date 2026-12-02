-- Up Migration
ALTER TABLE conversations
  ADD COLUMN public_token_hash TEXT UNIQUE,
  ADD COLUMN public_expires_at TIMESTAMPTZ,
  ADD CONSTRAINT conversations_public_access_pair CHECK ((public_token_hash IS NULL) = (public_expires_at IS NULL));

ALTER TABLE lead_assignments
  DROP CONSTRAINT lead_assignments_lead_id_key,
  ADD COLUMN superseded_at TIMESTAMPTZ,
  ADD COLUMN previous_assignment_id UUID UNIQUE REFERENCES lead_assignments(id),
  ADD COLUMN conversation_summary TEXT,
  ADD CONSTRAINT lead_assignments_superseded_order CHECK (superseded_at >= assigned_at);
CREATE UNIQUE INDEX lead_assignments_current_idx ON lead_assignments (lead_id) WHERE superseded_at IS NULL;

CREATE TABLE conversation_reviews (
  assistant_message_id UUID PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  resolved_at TIMESTAMPTZ,
  resolved_by UUID REFERENCES users(id),
  resolution TEXT,
  CHECK ((resolved_at IS NULL AND resolved_by IS NULL AND resolution IS NULL) OR
    (resolved_at IS NOT NULL AND resolved_by IS NOT NULL AND resolution IS NOT NULL))
);
CREATE INDEX conversation_reviews_pending_idx ON conversation_reviews (created_at) WHERE resolved_at IS NULL;
INSERT INTO conversation_reviews (assistant_message_id, conversation_id, created_at)
SELECT id, conversation_id, created_at FROM messages
WHERE role = 'assistant' AND turn_result @> '{"humanReviewRequired":true}';

-- Down Migration
DROP TABLE conversation_reviews;
DROP INDEX lead_assignments_current_idx;
ALTER TABLE lead_assignments DROP COLUMN previous_assignment_id;
ALTER TABLE lead_assignments DROP COLUMN conversation_summary, DROP COLUMN superseded_at;
ALTER TABLE lead_assignments ADD CONSTRAINT lead_assignments_lead_id_key UNIQUE (lead_id);
ALTER TABLE conversations DROP CONSTRAINT conversations_public_access_pair,
  DROP COLUMN public_token_hash, DROP COLUMN public_expires_at;
