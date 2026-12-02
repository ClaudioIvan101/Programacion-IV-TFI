import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baselineDatabaseConfig, resetOwnedSchema, verifyOwnedSchema, loadUpMigrations, baselinePrerequisites, loadGeneratorEnv } from '../../scripts/performance/stage2-environment.js';
import { protocol, createExperiment } from '../../scripts/performance/stage1-experiment.js';

const env = { BLOCK7_PGHOST: '127.0.0.1', BLOCK7_PGPORT: '6543', BLOCK7_PGUSER: 'benchmark', BLOCK7_PGPASSWORD: 'synthetic' };
test('baseline database configuration never falls through to application PG variables', () => {
  assert.throws(() => baselineDatabaseConfig({ PGHOST: 'production', PGDATABASE: 'production', PGPASSWORD: 'private' }), /BLOCK7_/);
  assert.throws(() => baselineDatabaseConfig({ ...env, BLOCK7_PGHOST: 'production' }), /reserved/);
  assert.throws(() => baselineDatabaseConfig({ ...env, BLOCK7_PGPORT: 'invalid' }), /BLOCK7_PGPORT/);
  const config = baselineDatabaseConfig(env);
  assert.equal(config.database, protocol.destination.database);
  assert.equal(config.options, `-c search_path=${protocol.destination.schema}`);
  assert.equal(config.connectionTimeoutMillis, 3000);
});

test('ownership verification rejects another database, absent or foreign ownership markers', async () => {
  for (const database of ['production', protocol.destination.database]) {
    const client = { query: async (sql) => ({ rows: sql.includes('current_database')
      ? [{ database, schema: protocol.destination.schema }] : [] }) };
    await assert.rejects(verifyOwnedSchema(client), /identity|ownership/);
  }
});

test('schema reset refuses foreign schemas before any DROP and contains destructive work', async () => {
  const seen = [];
  const client = { query: async (sql) => {
    seen.push(sql);
    if (sql.includes('current_database')) return { rows: [{ database: protocol.destination.database }] };
    if (sql.includes('to_regnamespace')) return { rows: [{ exists: true }] };
    if (sql.includes('experiment_owner')) return { rows: [{ owner: 'another-experiment' }] };
    return { rows: [] };
  } };
  await assert.rejects(resetOwnedSchema(client, []), /ownership/);
  assert.equal(seen.some((sql) => /DROP SCHEMA/.test(sql)), false);
  assert.ok(seen.includes('ROLLBACK'));
});

test('owned reset restores migrations only inside the reserved schema', async () => {
  const seen = [];
  const client = { query: async (sql) => {
    seen.push(sql);
    if (sql.includes('current_database')) return { rows: [{ database: protocol.destination.database, schema: protocol.destination.schema }] };
    if (sql.includes('to_regnamespace')) return { rows: [{ exists: true }] };
    if (sql.startsWith('SELECT owner')) return { rows: [{ owner: protocol.experimentId }] };
    return { rows: [] };
  } };
  await resetOwnedSchema(client, [{ name: 'test_migration', sql: 'CREATE TABLE fixture_probe(id integer)' }]);
  assert.deepEqual(seen.filter((sql) => /DROP SCHEMA/.test(sql)), [`DROP SCHEMA "${protocol.destination.schema}" CASCADE`]);
  assert.ok(seen.includes(`SET LOCAL search_path TO "${protocol.destination.schema}"`));
  assert.ok(seen.includes('COMMIT'));
  assert.equal(createExperiment().leads.length, 2000);
});

test('prerequisite refusal reports missing settings without creating measurement evidence', async () => {
  await assert.rejects(baselinePrerequisites({ env: {}, checkTools: async () => {} }), /BLOCK7_/);
});

test('baseline CLI refuses missing explicit credentials without using application defaults', () => {
  const childEnv = { ...process.env, PGHOST: 'production.invalid', PGDATABASE: 'application', PGPASSWORD: 'private' };
  for (const name of Object.keys(childEnv).filter((name) => name.startsWith('BLOCK7_'))) delete childEnv[name];
  try {
    execFileSync(process.execPath, ['scripts/performance/stage2-baseline.js', '--check'], { env: childEnv, timeout: 15_000, windowsHide: true });
    assert.fail('The CLI must refuse unconfigured isolated targets');
  } catch (error) {
    assert.equal(error.status, 1);
    assert.match(error.stderr.toString(), /Missing explicit isolated settings/);
    assert.doesNotMatch(error.stderr.toString(), /private|production\.invalid|application/);
  }
});

test('installed k6 can parse the frozen single-scenario baseline without sending traffic', async (t) => {
  try { execFileSync('k6', ['version'], { timeout: 30_000, windowsHide: true, stdio: 'pipe', env: loadGeneratorEnv() }); }
  catch (error) {
    if (process.env.REQUIRE_K6 === '1' || error.code !== 'ENOENT') throw error;
    t.skip('k6 CLI is not installed in this optional native run');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'tfiprog-block7-parse-'));
  try {
    const config = join(directory, 'config.json');
    await writeFile(config, JSON.stringify({ protocol, conversations: createExperiment().leads.slice(0, 20).map((lead) => lead.id) }));
    const script = fileURLToPath(new URL('../../scripts/performance/stage2-chat.k6.js', import.meta.url));
    const parsed = JSON.parse(execFileSync('k6', ['inspect', '--include-system-env-vars', script], {
      env: loadGeneratorEnv({ BLOCK7_CONFIG: config }), timeout: 30_000, windowsHide: true,
    }).toString());
    assert.equal(Object.keys(parsed.scenarios).length, 1);
    assert.equal(parsed.scenarios.baseline.rate, 1);
    assert.equal(parsed.scenarios.baseline.timeUnit, '2s');
    assert.equal(parsed.scenarios.baseline.maxVUs, 8);
    assert.equal(parsed.scenarios.baseline.duration, '1m10s');
    const source = await readFile(script, 'utf8');
    assert.match(source, /iterationInTest/);
    assert.match(source, /measured_turns: \['count==30'\]/);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(directory.startsWith(join(tmpdir(), 'tfiprog-block7-parse-')));
    await rm(directory, { recursive: true });
  }
});

test('load generator environment does not inherit credential, TLS key-log or debug settings', () => {
  const env = loadGeneratorEnv({ BLOCK7_CONFIG: 'synthetic.json' });
  assert.equal(env.SSLKEYLOGFILE, undefined);
  assert.equal(env.PGPASSWORD, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.K6_HTTP_DEBUG, undefined);
});

test('loadUpMigrations omits Down Migration statements so schema restoration keeps tables', async () => {
  const migrations = await loadUpMigrations();
  assert.ok(migrations.length >= 11);
  assert.ok(migrations.some((m) => m.name.startsWith('011_')));
  for (const migration of migrations) {
    assert.doesNotMatch(migration.sql, /--\s*Down Migration/i);
    assert.doesNotMatch(migration.sql, /DROP TABLE\s+(lead_assignments|idempotency_records)/i);
  }
});
