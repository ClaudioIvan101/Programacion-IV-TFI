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
    async begin({ scope, actorScope, key, requestHash }) {
      for (let attempt = 0; attempt <= MAX_WAIT_ATTEMPTS; attempt += 1) {
        const { rows: [inserted] } = await pool.query(
          `INSERT INTO idempotency_records (scope, actor_scope, idempotency_key, request_hash, status)
           VALUES ($1, $2, $3, $4, 'in_progress')
           ON CONFLICT (scope, actor_scope, idempotency_key) DO NOTHING
           RETURNING idempotency_key`,
          [scope, actorScope, key, requestHash],
        );
        if (inserted) return { kind: 'acquired' };

        const { rows: [existing] } = await pool.query(
          `SELECT request_hash AS "requestHash", status,
                  response_status AS "responseStatus", response_body AS "responseBody"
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
        if (attempt < MAX_WAIT_ATTEMPTS) {
          await sleep(WAIT_INTERVAL_MS);
        }
      }
      return { kind: 'in_progress' };
    },

    /**
     * Guarda el código y cuerpo de respuesta definitivos al finalizar la operación.
     */
    async complete({ scope, actorScope, key, requestHash, status, body }) {
      await pool.query(
        `UPDATE idempotency_records
         SET status = 'completed',
             response_status = $5,
             response_body = $6::jsonb,
             updated_at = clock_timestamp()
         WHERE scope = $1 AND actor_scope = $2 AND idempotency_key = $3
           AND request_hash = $4`,
        [scope, actorScope, key, requestHash, status, JSON.stringify(body ?? null)],
      );
    },

    /**
     * Elimina el bloqueo en curso si la operación falló sin completar.
     */
    async release({ scope, actorScope, key }) {
      await pool.query(
        `DELETE FROM idempotency_records
         WHERE scope = $1 AND actor_scope = $2 AND idempotency_key = $3
           AND status = 'in_progress'`,
        [scope, actorScope, key],
      );
    },
  };
}
