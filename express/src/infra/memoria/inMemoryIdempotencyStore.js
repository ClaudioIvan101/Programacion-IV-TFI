/**
 * Adaptador en memoria del almacén de idempotencia.
 *
 * Implementa el mismo contrato que el adaptador PostgreSQL para pruebas aisladas
 * sin base de datos y para la configuración por defecto de `createApp`.
 * Si dos solicitudes idénticas llegan de forma concurrente con la misma clave,
 * la segunda espera la resolución de la primera y recibe el mismo resultado.
 */
export function createInMemoryIdempotencyStore({ maxEntries = 2048 } = {}) {
  const records = new Map();

  function compositeKey({ scope, actorScope, key }) {
    return `${scope}\0${actorScope}\0${key}`;
  }

  function evictIfNeeded() {
    while (records.size > maxEntries) {
      const oldestKey = records.keys().next().value;
      if (oldestKey === undefined) break;
      records.delete(oldestKey);
    }
  }

  return {
    /**
     * Intenta tomar la exclusividad de una clave de idempotencia.
     * Devuelve `acquired`, `replay`, `conflict` o `in_progress`.
     */
    async begin({ scope, actorScope, key, requestHash }) {
      const id = compositeKey({ scope, actorScope, key });

      while (true) {
        const existing = records.get(id);
        if (!existing) {
          let resolveWaiter;
          const waiter = new Promise((resolve) => {
            resolveWaiter = resolve;
          });
          records.set(id, {
            status: 'in_progress',
            requestHash,
            waiter,
            resolveWaiter,
          });
          evictIfNeeded();
          return { kind: 'acquired' };
        }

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

        // Otra solicitud idéntica está en curso: aguardamos su desenlace antes
        // de decidir si se reproduce la respuesta o se reintenta tras un fallo.
        await existing.waiter;
        const afterWait = records.get(id);
        if (!afterWait) {
          // La ejecución previa falló y liberó la clave: este intento puede adquirirla.
          continue;
        }
        if (afterWait.status === 'completed') {
          return {
            kind: 'replay',
            status: afterWait.responseStatus,
            body: afterWait.responseBody,
          };
        }
        return { kind: 'in_progress' };
      }
    },

    /**
     * Persiste la respuesta exitosa para futuras repeticiones con la misma clave.
     */
    async complete({ scope, actorScope, key, requestHash, status, body }) {
      const id = compositeKey({ scope, actorScope, key });
      const existing = records.get(id);
      records.set(id, {
        status: 'completed',
        requestHash,
        responseStatus: status,
        responseBody: body === undefined ? null : structuredClone(body),
      });
      evictIfNeeded();
      existing?.resolveWaiter?.();
    },

    /**
     * Libera una clave en curso cuando la operación falla para permitir reintentos.
     */
    async release({ scope, actorScope, key }) {
      const id = compositeKey({ scope, actorScope, key });
      const existing = records.get(id);
      if (existing?.status === 'in_progress') {
        records.delete(id);
        existing.resolveWaiter?.();
      }
    },
  };
}
