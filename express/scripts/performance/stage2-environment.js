import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { protocol } from './stage1-experiment.js';

const execute = promisify(execFile);
export const pythonExecutable = process.env.BLOCK7_PYTHON || fileURLToPath(new URL(
  process.platform === 'win32' ? '../../../python/.venv/Scripts/python.exe' : '../../../python/.venv/bin/python', import.meta.url,
));
export const schemaName = protocol.destination.schema;
const quotedSchema = `"${schemaName}"`;

export function loadGeneratorEnv(extra = {}) {
  const safe = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']
    .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
  return { ...safe, K6_NO_USAGE_REPORT: 'true', K6_NO_TELEMETRY: 'true', ...extra };
}

export function baselineDatabaseConfig(env = process.env) {
  const missing = ['BLOCK7_PGPORT', 'BLOCK7_PGUSER', 'BLOCK7_PGPASSWORD'].filter((name) => !env[name]?.trim());
  if (missing.length) throw Error(`Missing explicit isolated settings: ${missing.join(', ')}`);
  const port = Number(env.BLOCK7_PGPORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid BLOCK7_PGPORT');
  const host = env.BLOCK7_PGHOST ?? '127.0.0.1';
  if (!['127.0.0.1', 'localhost'].includes(host)) throw Error('Only the reserved local database destination is allowed');
  return { host, port, user: env.BLOCK7_PGUSER, password: env.BLOCK7_PGPASSWORD,
    database: protocol.destination.database, options: `-c search_path=${schemaName}`,
    connectionTimeoutMillis: 3000, query_timeout: 3000, application_name: 'block7-baseline' };
}

async function verifyDatabase(client) {
  const { rows: [identity] } = await client.query('SELECT current_database() AS database, current_schema() AS schema');
  if (identity?.database !== protocol.destination.database) throw Error('Isolated database identity does not match');
  return identity;
}

async function verifyOwner(client) {
  try {
    const { rows } = await client.query(`SELECT owner FROM ${quotedSchema}.experiment_owner WHERE singleton = true`);
    if (rows.length !== 1 || rows[0].owner !== protocol.experimentId) throw Error('Unexpected marker');
  } catch { throw Error('Isolated schema ownership marker is absent or does not match'); }
}

export async function verifyOwnedSchema(client) {
  const identity = await verifyDatabase(client);
  if (identity.schema !== schemaName) throw Error('Isolated schema identity does not match');
  await verifyOwner(client);
  return { database: identity.database, schema: schemaName, owner: protocol.experimentId };
}

// The caller holds a session advisory lock for the entire experiment. DDL is
// transactional, fixed-name and confined to a database explicitly reserved above.
export async function resetOwnedSchema(client, migrations) {
  await client.query('BEGIN');
  try {
    await verifyDatabase(client);
    const { rows: [namespace] } = await client.query('SELECT to_regnamespace($1) IS NOT NULL AS exists', [schemaName]);
    if (namespace?.exists) {
      await verifyOwner(client);
      await client.query(`DROP SCHEMA ${quotedSchema} CASCADE`);
    }
    await client.query(`CREATE SCHEMA ${quotedSchema}`);
    await client.query(`SET LOCAL search_path TO ${quotedSchema}`);
    await client.query(`CREATE TABLE ${quotedSchema}.experiment_owner (singleton boolean PRIMARY KEY CHECK(singleton), owner text NOT NULL)`);
    await client.query(`INSERT INTO ${quotedSchema}.experiment_owner VALUES (true, $1)`, [protocol.experimentId]);
    await client.query(`CREATE TABLE ${quotedSchema}.experiment_migrations (name text PRIMARY KEY)`);
    for (const migration of migrations) {
      await client.query(migration.sql);
      await client.query(`INSERT INTO ${quotedSchema}.experiment_migrations VALUES ($1)`, [migration.name]);
    }
    await client.query('COMMIT');
    return await verifyOwnedSchema(client);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function checkTools() {
  const [k6, python] = await Promise.all([
    execute('k6', ['version'], { timeout: 10_000, windowsHide: true, env: loadGeneratorEnv() }),
    execute(pythonExecutable, ['-c', 'import django, jsonschema, jwt; import platform; print(platform.python_version())'], { timeout: 10_000, windowsHide: true }),
  ]);
  // Capture only version strings, never tool paths, inherited environment or errors.
  const k6Version = k6.stdout.match(/k6(?:\.exe)? v[\d.]+/)?.[0];
  if (!k6Version) throw Error('Unsupported k6 version output');
  return { k6: k6Version, python: python.stdout.trim() };
}

export async function loadUpMigrations(directory = new URL('../../database/migrations/', import.meta.url)) {
  const files = (await readdir(directory)).filter((name) => /^\d+.*\.sql$/.test(name)).sort();
  return Promise.all(files.map(async (name) => {
    const raw = await readFile(new URL(name, directory), 'utf8');
    // Algunas migraciones incluyen `-- Down Migration`: solo debe ejecutarse la parte UP.
    const sql = raw.split('-- Down Migration')[0];
    return { name, sql };
  }));
}

export async function baselinePrerequisites({ env = process.env, checkTools: probe = checkTools } = {}) {
  const database = baselineDatabaseConfig(env);
  const tools = await probe();
  return { database, tools };
}
