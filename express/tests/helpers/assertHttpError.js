import assert from 'node:assert/strict';
import { z } from 'zod';

export async function assertHttpError(response, status, code, message) {
  assert.equal(response.status, status);
  const requestId = response.headers.get('x-request-id');
  assert.ok(z.uuid().safeParse(requestId).success, 'La respuesta tiene un X-Request-Id válido.');
  const body = await response.json();
  assert.equal(typeof body.error?.message, 'string');
  assert.deepEqual(body, { error: { code, message: message ?? body.error.message, request_id: requestId } });
  return requestId;
}
