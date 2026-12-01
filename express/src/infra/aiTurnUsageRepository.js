import { inTransaction } from './transaction.js';

export function createPostgresAiTurnUsageRepository(pool) {
  return {
    reserve({ conversationId, operationKey, requestHash, usage, limits }) {
      return inTransaction(pool, async (client) => {
        // Todas las conversaciones de un lead comprueban e insertan bajo el mismo bloqueo.
        const { rows: [lead] } = await client.query(
          `SELECT l.id, l.ai_previous_messages AS previous
           FROM conversations c JOIN leads l ON l.id = c.lead_id
           WHERE c.id = $1 FOR UPDATE OF l`, [conversationId],
        );
        if (!lead) return { kind: 'missing' };

        const { rows: [existing] } = await client.query(
          `SELECT u.request_hash AS hash, m.turn_result AS result
           FROM ai_turn_usage u LEFT JOIN messages m ON m.id = u.assistant_message_id
           WHERE u.conversation_id = $1 AND u.operation_key = $2`, [conversationId, operationKey],
        );
        if (existing) {
          if (existing.hash !== requestHash) return { kind: 'conflict' };
          return existing.result ? { kind: 'replay', result: existing.result } : { kind: 'conflict' };
        }

        const { rows: [total] } = await client.query(
          `SELECT count(*) AS messages, COALESCE(sum(u.estimated_cost_nano_usd), 0) AS cost,
                  COALESCE(sum(u.input_tokens + u.output_tokens)
                    FILTER (WHERE u.conversation_id = $2), 0) AS tokens
           FROM ai_turn_usage u JOIN conversations c ON c.id = u.conversation_id
           WHERE c.lead_id = $1`, [lead.id, conversationId],
        );
        if (Number(total.messages) + lead.previous >= limits.messagesPerLead) return { kind: 'AI_MESSAGE_LIMIT' };
        if (Number(total.tokens) + usage.inputTokens + usage.outputTokens > limits.tokensPerConversation) {
          return { kind: 'AI_TOKEN_LIMIT' };
        }
        if (Number(total.cost) + usage.cost > limits.costPerLead) return { kind: 'AI_COST_LIMIT' };

        const { rows: [{ id }] } = await client.query(
          `INSERT INTO ai_turn_usage
             (conversation_id, operation_key, request_hash, input_tokens, output_tokens, estimated_cost_nano_usd)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [conversationId, operationKey, requestHash, usage.inputTokens, usage.outputTokens, usage.cost],
        );
        return { kind: 'reserved', id };
      });
    },

    async settle(id, usage) {
      // La conciliación solo puede reducir la reserva y puede repetirse sin duplicar el cargo.
      await pool.query(
        `UPDATE ai_turn_usage SET input_tokens = $2, output_tokens = $3,
           estimated_cost_nano_usd = $4, measured = true
         WHERE id = $1 AND NOT measured
           AND input_tokens >= $2 AND output_tokens >= $3 AND estimated_cost_nano_usd >= $4`,
        [id, usage.inputTokens, usage.outputTokens, usage.cost],
      );
    },
  };
}
