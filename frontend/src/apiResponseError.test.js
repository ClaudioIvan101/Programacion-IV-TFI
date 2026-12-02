import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { apiResponseError } from './apiResponseError.js';

test('reads the structured error and retains its correlation ID', async () => {
  const requestId = randomUUID();
  const response = Response.json({ error: { code: 'CONFLICT', message: 'Conflicto.', request_id: requestId } }, { status: 409 });
  const error = await apiResponseError(response, 'Operación fallida.');
  assert.equal(error.message, 'Conflicto.');
  assert.equal(error.code, 'CONFLICT');
  assert.equal(error.status, 409);
  assert.equal(error.correlationId, requestId);
});

test('keeps contextual messages and handles a proxy response without JSON', async () => {
  const upstreamError = Response.json({ error: { message: 'Servicio no disponible.' } }, { status: 503 });
  const contextual = await apiResponseError(upstreamError, 'Operación fallida.', 'El asistente no está disponible.');
  assert.equal(contextual.message, 'El asistente no está disponible.');
  const fallback = await apiResponseError(new Response('<html>502</html>', { status: 502 }), 'Operación fallida.');
  assert.equal(fallback.status, 502);
  assert.equal(fallback.message, 'Operación fallida.');
});
