import { inTransaction } from './transaction.js';

export function createPostgresAiTurnUsageRepository(pool) {
  return {
    reserve({ conversationId, version, operationKey, requestHash, usage, limits }) {
      return inTransaction(pool, async (client) => {
        // Todas las conversaciones de un lead comprueban e insertan bajo el mismo bloqueo.
        const { rows: [lead] } = await client.query(
          `SELECT l.id, l.ai_previous_messages AS previous
           FROM conversations c JOIN leads l ON l.id = c.lead_id
           WHERE c.id = $1 FOR UPDATE OF l`, [conversationId],
        );
        if (!lead) return { kind: 'missing' };

        const { rows: [conversation] } = await client.query(
          'SELECT xmin::text AS version FROM conversations WHERE id = $1 FOR UPDATE', [conversationId],
        );
        if (!conversation) return { kind: 'missing' };
        const { rows: [existing] } = await client.query(
          `SELECT u.id, u.request_hash AS hash, m.turn_result AS result,
                  u.dispatch_expires_at > clock_timestamp() AS active
           FROM ai_turn_usage u LEFT JOIN messages m ON m.id = u.assistant_message_id
           WHERE u.conversation_id = $1 AND u.operation_key = $2`, [conversationId, operationKey],
        );
        if (existing && existing.hash !== requestHash) return { kind: 'conflict' };
        if (existing?.result) return { kind: 'replay', result: existing.result };
        if (existing?.active || (version != null && conversation.version !== version)) return { kind: 'conflict' };
        const { rowCount: active } = await client.query(
          'SELECT 1 FROM ai_turn_usage WHERE conversation_id = $1 AND dispatch_expires_at > clock_timestamp() LIMIT 1',
          [conversationId],
        );
        if (existing && active) return { kind: 'conflict' };
        if (existing) {
          // A prior process might have reached the provider. Recover to human review.
          const { rows: [recovery] } = await client.query(
            `UPDATE ai_turn_usage SET dispatch_token = gen_random_uuid(), dispatch_expires_at = clock_timestamp() + interval '15 seconds'
             WHERE id = $1 RETURNING dispatch_token AS token`, [existing.id],
          );
          return { kind: 'recover', id: existing.id, token: recovery.token };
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

        if (active) return { kind: 'conflict' };

        const { rows: [{ id, token }] } = await client.query(
          `INSERT INTO ai_turn_usage
             (conversation_id, operation_key, request_hash, input_tokens, output_tokens, estimated_cost_nano_usd, dispatch_token, dispatch_expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, gen_random_uuid(), clock_timestamp() + interval '15 seconds')
           RETURNING id, dispatch_token AS token`,
          [conversationId, operationKey, requestHash, usage.inputTokens, usage.outputTokens, usage.cost],
        );
        return { kind: 'reserved', id, token };
      });
    },

    async releaseDispatch(id, token) {
      await pool.query(
        'UPDATE ai_turn_usage SET dispatch_expires_at = NULL WHERE id = $1 AND dispatch_token = $2 AND dispatch_expires_at IS NOT NULL',
        [id, token],
      );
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
