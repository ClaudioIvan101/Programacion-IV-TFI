import { randomUUID } from 'node:crypto';

const WAIT_INTERVAL_MS = 25;
const MAX_WAIT_ATTEMPTS = 40;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Adaptador PostgreSQL del almacén de idempotencia.
 *
 * Garantiza exclusión mutua entre solicitudes concurrentes mediante la clave
 * primaria `(scope, actor_scope, idempotency_key)` y `ON CONFLICT DO NOTHING`.
 */
export function createPostgresIdempotencyStore(pool) {
  return {
    /**
     * Registra la clave como `in_progress` o recupera el estado existente.
     */
    async begin({ scope, actorScope, key, requestHash, recoverable = false }) {
      const claimToken = recoverable ? randomUUID() : null;
      for (let attempt = 0; attempt <= MAX_WAIT_ATTEMPTS; attempt += 1) {
        const { rows: [inserted] } = await pool.query(
          `INSERT INTO idempotency_records (scope, actor_scope, idempotency_key, request_hash, status, claim_token)
           VALUES ($1, $2, $3, $4, 'in_progress', $5)
           ON CONFLICT (scope, actor_scope, idempotency_key) DO NOTHING
           RETURNING idempotency_key`,
          [scope, actorScope, key, requestHash, claimToken],
        );
        if (inserted) return { kind: 'acquired', ...(claimToken && { claimToken }) };

        const { rows: [existing] } = await pool.query(
          `SELECT request_hash AS "requestHash", status,
                  response_status AS "responseStatus", response_body AS "responseBody",
                  claim_token IS NULL AND updated_at < clock_timestamp() - interval '5 minutes' AS abandoned
           FROM idempotency_records
           WHERE scope = $1 AND actor_scope = $2 AND idempotency_key = $3`,
          [scope, actorScope, key],
        );
        // Si la operación concurrente liberó la clave justo entre el INSERT y el SELECT, reintentamos.
        if (!existing) continue;

        if (existing.requestHash !== requestHash) {
          return { kind: 'conflict' };
        }
        if (existing.status === 'completed') {
          return {
            kind: 'replay',
            status: existing.responseStatus,
            body: existing.responseBody,
          };
        }
        if (!recoverable && existing.abandoned) return { kind: 'indeterminate' };
        if (recoverable) {
          const { rowCount } = await pool.query(
            `UPDATE idempotency_records SET claim_token = $5, updated_at = clock_timestamp()
             WHERE scope = $1 AND actor_scope = $2 AND idempotency_key = $3 AND request_hash = $4
               AND status = 'in_progress' AND updated_at < clock_timestamp() - interval '5 minutes'`,
            [scope, actorScope, key, requestHash, claimToken],
          );
          if (rowCount) return { kind: 'acquired', claimToken };
        }
        if (attempt < MAX_WAIT_ATTEMPTS) {
          await sleep(WAIT_INTERVAL_MS);
        }
      }
      return { kind: 'in_progress' };
    },

    /**
     * Guarda el código y cuerpo de respuesta definitivos al finalizar la operación.
     */
    async complete({ scope, actorScope, key, requestHash, status, body, claimToken = null }) {
      await pool.query(
        `UPDATE idempotency_records
         SET status = 'completed',
             response_status = $5,
             response_body = $6::jsonb,
             updated_at = clock_timestamp()
         WHERE scope = $1 AND actor_scope = $2 AND idempotency_key = $3
           AND request_hash = $4 AND claim_token IS NOT DISTINCT FROM $7::uuid AND status = 'in_progress'`,
        [scope, actorScope, key, requestHash, status, JSON.stringify(body ?? null), claimToken],
      );
    },

    /**
     * Elimina el bloqueo en curso si la operación falló sin completar.
     */
    async release({ scope, actorScope, key, claimToken = null }) {
      await pool.query(
        `DELETE FROM idempotency_records
         WHERE scope = $1 AND actor_scope = $2 AND idempotency_key = $3
           AND status = 'in_progress' AND claim_token IS NOT DISTINCT FROM $4::uuid`,
        [scope, actorScope, key, claimToken],
      );
    },
  };
}
