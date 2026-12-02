import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../../src/http/HttpError.js';
import notFound from '../../src/middlewares/notFound.js';

test('404 delegates to the central handler without including the request URL', () => {
  assert.throws(
    () => notFound({ originalUrl: '/missing?token=private-value', path: '/missing' }),
    (error) => error instanceof HttpError && error.status === 404 && error.message === '',
  );
});
