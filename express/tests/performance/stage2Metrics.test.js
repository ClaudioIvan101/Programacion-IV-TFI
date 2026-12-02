import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { createApp } from '../../src/app.js';
import pg from 'pg';
import { createPerformanceMetrics, instrumentPostgresPool } from '../../src/infra/performanceMetrics.js';

function fixture(options = {}) {
  let time = 0;
  const histogram = { count: 2, min: 1_000_000, max: 9_000_000, mean: 3_000_000,
    percentile: () => 5_000_000, enable() {}, disable() {}, reset() {} };
  const metrics = createPerformanceMetrics({ enabled: true, now: () => time,
    cpuUsage: () => ({ user: time * 100, system: time * 10 }),
    memoryUsage: () => ({ rss: 1024 * 1024 }), createDelayHistogram: () => histogram, ...options });
  return { metrics, advance: (value) => { time += value; } };
}

test('disabled instrumentation does not allocate timers or histograms', () => {
  const metrics = createPerformanceMetrics({ createDelayHistogram: () => { throw Error('Unexpected histogram'); } });
  metrics.start();
  assert.equal(metrics.stop(), null);
  const pool = {};
  assert.equal(instrumentPostgresPool(pool, metrics), pool);
});

test('measurement reset excludes warmup and in-flight operations across windows', () => {
  const { metrics, advance } = fixture();
  metrics.start();
  const warmup = metrics.begin();
  advance(10);
  metrics.record(warmup, 'query');
  const crossing = metrics.begin();
  metrics.start();
  advance(20);
  metrics.record(crossing, 'query');
  const measured = metrics.begin();
  advance(5);
  metrics.record(measured, 'query');
  const result = metrics.stop();
  assert.equal(result.database.query.count, 1);
  assert.equal(result.database.query.p95Ms, 5);
  assert.equal(result.window.elapsedMs, 25);
  assert.equal(result.runtime.eventLoopDelay.p95Ms, 5);
  assert.equal(result.runtime.rssPeakBytes, 1024 * 1024);
});

test('HTTP observations record errors and aborted responses once without request data', () => {
  const { metrics, advance } = fixture();
  metrics.start();
  const response = new EventEmitter();
  response.statusCode = 429;
  response.writableFinished = true;
  metrics.middleware({ url: '/private?token=secret', headers: { authorization: 'Bearer secret' } }, response, () => {});
  advance(10);
  response.emit('finish');
  response.emit('close');
  const aborted = new EventEmitter();
  aborted.statusCode = 200;
  metrics.middleware({}, aborted, () => {});
  aborted.emit('close');
  const result = metrics.stop();
  assert.equal(result.http.duration.count, 2);
  assert.deepEqual(result.http.outcomes, { rate_limited: 1, aborted: 1 });
  assert.doesNotMatch(JSON.stringify(result), /secret|private|authorization/);
});

test('gateway observations retain usage and typed errors, not bodies or credentials', async () => {
  const { metrics, advance } = fixture();
  metrics.start();
  const client = metrics.instrumentGateway({ structuredCompletion: async () => {
    advance(100);
    return { usage: { input_tokens: 4, output_tokens: 2 }, data: 'private content' };
  } });
  await client.structuredCompletion({ prompt: 'private' });
  const failing = metrics.instrumentGateway({ structuredCompletion: async () => { throw Object.assign(Error('secret'), { code: 'TIMEOUT' }); } });
  await assert.rejects(failing.structuredCompletion({}), /secret/);
  const result = metrics.stop();
  assert.equal(result.gateway.duration.count, 2);
  assert.equal(result.gateway.outcomes.timeout, 1);
  assert.deepEqual(result.gateway.usage, { inputTokens: 4, outputTokens: 2 });
  assert.doesNotMatch(JSON.stringify(result), /private|secret/);
});

test('pool wrapper separates checkout wait and query time for promises and callbacks', async () => {
  const { metrics, advance } = fixture();
  let releases = 0;
  const rawClient = { release() { releases++; }, query(_sql, ...args) {
    advance(7);
    const result = { rows: [] };
    const callback = args.at(-1);
    if (typeof callback === 'function') { queueMicrotask(() => callback(null, result)); return; }
    return Promise.resolve(result);
  } };
  const rawPool = { connect(callback) {
    advance(3);
    if (callback) { queueMicrotask(() => callback(null, rawClient, () => rawClient.release())); return; }
    return Promise.resolve(rawClient);
  }, query(sql, values, callback) {
    this.connect((error, client, release) => {
      if (error) return callback(error);
      client.query(sql, values, (failure, result) => { release(); callback(failure, result); });
    });
  } };
  metrics.start();
  const pool = instrumentPostgresPool(rawPool, metrics);
  const client = await pool.connect();
  await client.query('SELECT $1', ['private']);
  client.release();
  await new Promise((resolve, reject) => pool.query('SELECT $1', ['private'], (error) => error ? reject(error) : resolve()));
  const result = metrics.stop();
  assert.equal(result.database.poolWait.count, 2);
  assert.equal(result.database.poolWait.meanMs, 3);
  assert.equal(result.database.query.count, 2);
  assert.equal(result.database.query.meanMs, 7);
  assert.equal(releases, 2);
  assert.doesNotMatch(JSON.stringify(result), /SELECT|private/);
});

test('bounded observations disclose truncation and stopped collectors ignore later events', () => {
  const { metrics, advance } = fixture({ maxSamples: 2 });
  metrics.start();
  for (let index = 0; index < 4; index++) {
    const token = metrics.begin(); advance(1); metrics.record(token, 'query');
  }
  const token = metrics.begin();
  const result = metrics.stop();
  metrics.record(token, 'query');
  assert.equal(result.database.query.count, 4);
  assert.equal(result.database.query.samples, 2);
  assert.equal(result.database.query.truncated, true);
  assert.equal(metrics.snapshot().database.query.count, 4);
});

test('real HTTP wiring is opt-in and exposes no unauthenticated metrics endpoint', async (t) => {
  const metrics = createPerformanceMetrics({ enabled: true });
  const server = createApp({ performanceMetrics: metrics }).listen(0, '127.0.0.1');
  t.after(() => { metrics.stop(); server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  metrics.start();
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/metrics`)).status, 404);
  const result = metrics.stop();
  assert.equal(result.http.duration.count, 2);
  assert.equal(result.http.outcomes.success, 1);
  assert.equal(result.http.outcomes.client_error, 1);
  assert.ok(result.window.elapsedMs > 0);
});

test('real pg Pool.query Promise and callback control flow preserves errors and release', async () => {
  const { metrics, advance } = fixture();
  const pool = new pg.Pool();
  let released = 0;
  const client = new EventEmitter();
  client.release = () => { released++; };
  client.query = (_text, _values, callback) => { advance(2); queueMicrotask(() => callback(null, { rows: [{ synthetic: true }] })); };
  pool.connect = (callback) => { advance(1); queueMicrotask(() => callback(null, client, client.release)); };
  metrics.start();
  const measured = instrumentPostgresPool(pool, metrics);
  assert.deepEqual((await measured.query('SELECT $1', ['secret'])).rows, [{ synthetic: true }]);
  await new Promise((accept, reject) => measured.query('SELECT $1', ['secret'], (error) => error ? reject(error) : accept()));
  client.query = (_text, _values, callback) => queueMicrotask(() => callback(Error('private query failed')));
  await assert.rejects(measured.query('SELECT $1', ['secret']), /private query failed/);
  const result = metrics.stop();
  assert.equal(released, 3);
  assert.equal(result.database.query.count, 3);
  assert.equal(result.database.poolWait.count, 3);
  assert.doesNotMatch(JSON.stringify(result), /secret|SELECT|private/);
  await pool.end();
});
