import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInMemoryIdempotencyStore } from '../../src/infra/memoria/inMemoryIdempotencyStore.js';
import { createPostgresIdempotencyStore } from '../../src/infra/idempotencyStore.js';

test('InMemoryIdempotencyStore: concurrencia con misma clave espera el resultado sin duplicar ejecución', async () => {
  const store = createInMemoryIdempotencyStore();
  const params = { scope: 'POST:/campaigns', actorScope: 'public', key: 'k-1', requestHash: 'hash-1' };

  const first = await store.begin(params);
  assert.equal(first.kind, 'acquired');

  // Lanzamos una segunda solicitud idéntica mientras la primera aún está en curso.
  const waiting = store.begin(params);
  await store.complete({ ...params, status: 201, body: { id: 'c1' } });
  const second = await waiting;

  assert.deepEqual(second, { kind: 'replay', status: 201, body: { id: 'c1' } });
  assert.deepEqual(await store.begin({ ...params, requestHash: 'hash-distinto' }), { kind: 'conflict' });
});

test('InMemoryIdempotencyStore: liberar clave fallida permite reintentar', async () => {
  const store = createInMemoryIdempotencyStore();
  const params = { scope: 'POST:/campaigns', actorScope: 'public', key: 'k-2', requestHash: 'hash-2' };

  assert.equal((await store.begin(params)).kind, 'acquired');
  const waiter = store.begin(params);
  await store.release(params);
  assert.equal((await waiter).kind, 'acquired');
});

test('PostgresIdempotencyStore: parametriza consultas y distingue adquirido, repetición y conflicto', async () => {
  const queries = [];
  let row = null;

  const pool = {
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.startsWith('INSERT INTO idempotency_records')) {
        if (!row) {
          row = { requestHash: values[3], status: 'in_progress', responseStatus: null, responseBody: null };
          return { rows: [{ idempotency_key: values[2] }] };
        }
        return { rows: [] };
      }
      if (sql.startsWith('SELECT request_hash')) {
        return { rows: row ? [row] : [] };
      }
      if (sql.startsWith('UPDATE idempotency_records')) {
        row = {
          ...row,
          status: 'completed',
          responseStatus: values[4],
          responseBody: JSON.parse(values[5]),
        };
        return { rows: [] };
      }
      if (sql.startsWith('DELETE FROM idempotency_records')) {
        row = null;
        return { rows: [] };
      }
      return { rows: [] };
    },
  };

  const store = createPostgresIdempotencyStore(pool);
  const params = { scope: 'POST:/forms', actorScope: 'user:u1', key: 'k-pg-1', requestHash: 'h1' };

  assert.deepEqual(await store.begin(params), { kind: 'acquired' });
  await store.complete({ ...params, status: 201, body: { id: 'f1' } });
  assert.deepEqual(await store.begin(params), { kind: 'replay', status: 201, body: { id: 'f1' } });
  assert.deepEqual(await store.begin({ ...params, requestHash: 'h2' }), { kind: 'conflict' });
  assert.ok(queries.every((q) => Array.isArray(q.values) && !q.sql.includes('k-pg-1')));
});
