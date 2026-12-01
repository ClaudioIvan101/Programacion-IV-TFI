-- Up Migration
ALTER TABLE leads ADD COLUMN ai_previous_messages integer NOT NULL DEFAULT 0
  CHECK (ai_previous_messages >= 0);

-- Los turnos históricos tienen un resultado en el mensaje del asistente.
UPDATE leads l
SET ai_previous_messages = previous.total
FROM (
  SELECT c.lead_id, count(*)::integer AS total
  FROM messages m
  JOIN conversations c ON c.id = m.conversation_id
  WHERE m.role = 'assistant' AND m.turn_result IS NOT NULL
  GROUP BY c.lead_id
) AS previous
WHERE l.id = previous.lead_id;

CREATE TABLE ai_turn_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  operation_key text NOT NULL,
  request_hash text NOT NULL,
  input_tokens integer NOT NULL CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL CHECK (output_tokens >= 0),
  estimated_cost_nano_usd bigint NOT NULL CHECK (estimated_cost_nano_usd >= 0),
  measured boolean NOT NULL DEFAULT false,
  assistant_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, operation_key)
);

-- Down Migration
DROP TABLE ai_turn_usage;
ALTER TABLE leads DROP COLUMN ai_previous_messages;
