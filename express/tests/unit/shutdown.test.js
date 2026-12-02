import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShutdown } from '../../src/shutdown.js';

test('apagado espera HTTP y pool y no se ejecuta dos veces', async () => {
  let closed = 0;
  let callback;
  let pools = 0;
  const shutdown = createShutdown({ server: { close(cb) { closed++; callback = cb; } }, closePool: async () => { pools++; }, timeoutMs: 1000 });
  shutdown(); shutdown();
  assert.equal(closed, 1);
  assert.equal(pools, 0);
  await callback();
  assert.equal(pools, 1);
});

test('apagado bloqueado registra timeout y sale con error', async () => {
  const messages = [];
  let exitCode;
  let forced = false;
  const shutdown = createShutdown({
    server: { close() {}, closeAllConnections() { forced = true; } },
    closePool: async () => {}, timeoutMs: 10,
    exit: (code) => { exitCode = code; }, log: (message) => messages.push(message),
  });
  shutdown();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(exitCode, 1);
  assert.equal(forced, true);
  assert.match(messages[0], /tiempo máximo/);
});
