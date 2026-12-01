import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../../src/app.js';
import { getCorrelationId } from '../../src/http/requestContext.js';
import { assertHttpError } from '../helpers/assertHttpError.js';

const administrator = { id: randomUUID(), role: 'administrador', status: 'active' };

async function start(t, options = {}) {
  const logs = [];
  const server = createApp({ ...options, writeRequestLog: (line) => logs.push(line) }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, logs };
}

test('concurrent requests keep their own ID across awaits and log safe metadata', { timeout: 5000 }, async (t) => {
  const suppliedId = randomUUID();
  const seen = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { url, logs } = await start(t, {
    authenticate: async () => administrator,
    leads: { async listLeads() {
      const before = getCorrelationId();
      seen.push(before);
      if (seen.length === 2) release();
      await gate;
      await setImmediate();
      assert.equal(getCorrelationId(), before);
      if (before === suppliedId) {
        throw Object.assign(new Error('SQL private-sql-marker'), { detail: 'alice@example.test', code: 'private-driver-code' });
      }
      return [];
    } },
  });
  const requests = [suppliedId, 'invalid-private-id'].map((id) => fetch(url + '/leads', {
    headers: { 'X-Request-Id': id, Authorization: 'Bearer private-bearer-token' },
    signal: AbortSignal.timeout(4000),
  }));
  const [failed, success] = await Promise.all(requests);
  assert.equal(await assertHttpError(failed, 500, 'INTERNAL_ERROR', 'Internal server error'), suppliedId);
  const generatedId = success.headers.get('x-request-id');
  assert.notEqual(generatedId, suppliedId);
  assert.match(generatedId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(await success.json(), []);
  assert.deepEqual(new Set(seen), new Set([suppliedId, generatedId]));
  assert.equal(getCorrelationId(), undefined);

  for (const [id, status] of [[suppliedId, 500], [generatedId, 200]]) {
    const records = logs.map(JSON.parse).filter((entry) => entry.correlationId === id);
    assert.deepEqual(records.map(({ event }) => event), status === 500 ? ['http.error', 'http.request'] : ['http.request']);
    assert.ok(records.every((record) => record.service === 'express' && record.method === 'GET' && record.status === status));
    assert.equal(typeof records.at(-1).durationMs, 'number');
  }
  assert.doesNotMatch(logs.join('\n'), /private-|alice@example\.test|stack/);
});

test('route and middleware errors share a correlation ID and keep protocol headers', async (t) => {
  const { url, logs } = await start(t, {
    authenticate: async (authorization) => authorization ? { ...administrator, role: 'vendedor' } : null,
    users: {},
    auth: { login: async () => null },
    security: { loginLimit: 1 },
  });
  const missingId = await assertHttpError(await fetch(url + '/private-path-marker?token=private-query-marker'), 404, 'NOT_FOUND');
  const unauthorized = await fetch(url + '/users');
  assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer');
  await assertHttpError(unauthorized, 401, 'UNAUTHENTICATED');
  await assertHttpError(await fetch(url + '/users', { headers: { Authorization: 'Bearer private-token-marker' } }), 403, 'FORBIDDEN');

  const login = () => fetch(url + '/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': 'private-forwarded-marker' },
    body: '{"password":"private-body-marker",',
  });
  const loginId = await assertHttpError(await login(), 400, 'INVALID_REQUEST', 'Invalid JSON body');
  const limited = await login();
  assert.ok(limited.headers.get('retry-after'));
  assert.ok(limited.headers.get('ratelimit'));
  const limitedId = await assertHttpError(limited, 429, 'RATE_LIMITED');
  await assertHttpError(await fetch(url + '/ready'), 503, 'SERVICE_UNAVAILABLE');
  assert.ok(logs.map(JSON.parse).some((entry) => entry.event === 'http.error' && entry.correlationId === missingId && entry.code === 'NOT_FOUND'));
  assert.ok(logs.map(JSON.parse).some((entry) => entry.event === 'http.error' && entry.correlationId === limitedId && entry.code === 'RATE_LIMITED'));
  assert.ok(logs.map(JSON.parse).some((entry) => entry.event === 'rate_limit.diagnostic' && entry.correlationId === loginId && entry.code === 'RATE_LIMIT_ERROR'));
  assert.doesNotMatch(logs.join('\n'), /private-.*-marker/);
});

test('a failure to save and release an idempotent response returns a safe 500', async (t) => {
  const { url, logs } = await start(t, {
    authenticate: async () => administrator,
    capture: { createForm: async () => ({ id: randomUUID() }) },
    idempotencyStore: {
      begin: async () => ({ kind: 'acquired' }),
      complete: async () => { throw new Error('private-state'); },
      release: async () => { throw new Error('private-release'); },
    },
  });
  const failed = await fetch(url + '/forms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'test-key' },
    body: JSON.stringify({ name: 'Formulario' }),
    signal: AbortSignal.timeout(4000),
  });
  const id = await assertHttpError(failed, 500, 'INTERNAL_ERROR');
  const codes = logs.map(JSON.parse).filter((entry) => entry.correlationId === id && entry.event === 'http.error')
    .map((entry) => entry.code);
  assert.deepEqual(codes, ['IDEMPOTENCY_RELEASE_FAILED', 'INTERNAL_ERROR']);
  assert.doesNotMatch(logs.join('\n'), /private-state|private-release|test-key/);
});
