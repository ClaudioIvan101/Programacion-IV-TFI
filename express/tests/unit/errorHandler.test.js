import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../../src/http/HttpError.js';
import errorHandler from '../../src/middlewares/errorHandler.js';

const requestId = randomUUID();

function response() {
  return {
    get(name) { return name === 'X-Request-Id' ? requestId : undefined; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; },
  };
}

test('invalid error statuses become a generic 500 response', () => {
  for (const status of [undefined, 200, 399, 600, 1000, '400']) {
    const res = response();
    errorHandler(Object.assign(new Error('private detail'), { status }), {}, res);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error', request_id: requestId } });
  }
});

test('already-started responses close the connection without forwarding a raw stack', () => {
  let destroyed = false;
  errorHandler(new Error('private detail'), {}, {
    headersSent: true,
    destroy() { destroyed = true; },
  }, () => assert.fail('The default handler would log the raw error.'));
  assert.equal(destroyed, true);
});

test('malformed JSON errors do not echo submitted body fragments', () => {
  const res = response();
  const error = { status: 400, type: 'entity.parse.failed', message: 'Unexpected token: secret' };
  errorHandler(error, {}, res);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: { code: 'INVALID_REQUEST', message: 'Invalid JSON body', request_id: requestId } });
});

test('only errors explicitly marked public can supply a response message', () => {
  const publicResponse = response();
  errorHandler(new HttpError(422, 'Invalid input'), {}, publicResponse);
  assert.equal(publicResponse.statusCode, 422);
  assert.deepEqual(publicResponse.body, { error: { code: 'VALIDATION_FAILED', message: 'Invalid input', request_id: requestId } });

  const privateResponse = response();
  errorHandler(Object.assign(new Error('private detail'), { status: 422, code: 'private code' }), {}, privateResponse);
  assert.equal(privateResponse.statusCode, 422);
  assert.deepEqual(privateResponse.body, { error: { code: 'VALIDATION_FAILED', message: 'Datos inválidos.', request_id: requestId } });
});
