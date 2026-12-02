import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateKeyPairSync, randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, mkdtemp, rm, lstat } from 'node:fs/promises';
import { tmpdir, platform, arch } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { protocol, createExperiment, validateExperiment } from './stage1-experiment.js';
import { baselinePrerequisites, pythonExecutable, resetOwnedSchema, verifyOwnedSchema, loadUpMigrations, schemaName, loadGeneratorEnv } from './stage2-environment.js';
import { hashPassword } from '../../src/infra/passwordHasher.js';

const execute = promisify(execFile);
export const rootDir = fileURLToPath(new URL('../../../', import.meta.url));
export const k6ChatScript = fileURLToPath(new URL('./stage2-chat.k6.js', import.meta.url));
export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

export async function close(server) {
  if (!server) return;
  await new Promise((done) => { server.close(done); server.closeAllConnections(); });
}

export async function controlledGateway(publicKeyFile) {
  const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE']
    .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
  const child = spawn(pythonExecutable, [join(rootDir, 'python', 'scripts', 'block7_gateway.py')], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...env, AI_GATEWAY_SERVICE_JWT_PUBLIC_KEY_FILE: publicKeyFile },
  });
  const ready = new Promise((accept, reject) => {
    let text = '';
    const timeout = setTimeout(() => reject(Error('Controlled gateway startup timed out')), 15_000);
    child.once('error', () => { clearTimeout(timeout); reject(Error('Controlled gateway could not start')); });
    child.once('exit', () => { clearTimeout(timeout); reject(Error('Controlled gateway exited before readiness')); });
    child.stdout.on('data', (part) => {
      text += part.toString();
      if (text.length > 512) { clearTimeout(timeout); reject(Error('Invalid controlled gateway readiness')); return; }
      if (!text.includes('\n')) return;
      try {
        const { port } = JSON.parse(text.split('\n')[0]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error();
        clearTimeout(timeout);
        accept(`http://127.0.0.1:${port}`);
      } catch { clearTimeout(timeout); reject(Error('Invalid controlled gateway readiness')); }
    });
  });
  try { return { child, baseUrl: await ready }; }
  catch (error) { child.kill(); throw error; }
}

export async function seed(client, fixture) {
  const campaign = fixture.origins.campaigns[0];
  const form = fixture.origins.forms[0];
  await client.query('INSERT INTO campaigns(id,name,objective) VALUES($1,$2,$3)', [campaign.id, 'Synthetic benchmark', 'Controlled measurement']);
  for (const channel of campaign.channels) await client.query('INSERT INTO campaign_channels(campaign_id,channel) VALUES($1,$2)', [campaign.id, channel]);
  await client.query('INSERT INTO forms(id,name,campaign_id) VALUES($1,$2,$3)', [form.id, 'Synthetic form', campaign.id]);
  await client.query(`INSERT INTO leads(id,name,email,phone,campaign_id,channel,form_id,needs,budget_amount,budget_currency,urgency,zone,financing,custom_checks)
    SELECT (x->>'id')::uuid, f->>'name',f->>'email',f->>'phone',(f->>'campaignId')::uuid,
    f->>'channel',(f->>'formId')::uuid,f->>'needs',(f->>'budgetAmount')::numeric,f->>'budgetCurrency',
    f->>'urgency',f->>'zone',f->>'financing',f->'customChecks'
    FROM jsonb_array_elements($1::jsonb) x CROSS JOIN LATERAL (SELECT x->'facts' f) facts`, [JSON.stringify(fixture.leads)]);
  const definition = fixture.ruleSet.definition;
  const { rows: [rule] } = await client.query(`INSERT INTO lead_scoring_rule_sets(threshold,rules,name,status,discard_threshold)
    VALUES($1,$2::jsonb,$3,'active',$4) RETURNING version`, [definition.threshold, JSON.stringify(definition.rules), definition.name, definition.discardThreshold]);
  if (rule.version !== fixture.ruleSet.version) throw Error('Persisted fixture rule version differs');
  await verifyFacts(client, fixture);
  const conversations = [];
  for (const lead of fixture.leads.slice(0, protocol.traffic.conversations)) {
    const id = randomUUID();
    await client.query('INSERT INTO conversations(id,lead_id) VALUES($1,$2)', [id, lead.id]);
    conversations.push(id);
  }
  const password = randomBytes(24).toString('hex');
  await client.query(`INSERT INTO users(id,name,email,password_hash,role) VALUES($1,$2,$3,$4,'administrador')`,
    [randomUUID(), 'Synthetic benchmark administrator', 'benchmark-admin@example.invalid', await hashPassword(password)]);
  return { conversations, password };
}

export async function verifyFacts(client, fixture) {
  const { rows } = await client.query(`SELECT id,name,email,phone,campaign_id AS "campaignId",channel,form_id AS "formId",
    needs,budget_amount::double precision AS "budgetAmount",budget_currency AS "budgetCurrency",urgency,zone,financing,custom_checks AS "customChecks" FROM leads`);
  if (rows.length !== fixture.leads.length) throw Error('Fixture lead count differs');
  const facts = new Map(rows.map(({ id, ...value }) => [id, value]));
  for (const lead of fixture.leads) {
    const row = facts.get(lead.id);
    if (!row) throw Error('A fixture lead is missing');
    const ordered = Object.fromEntries(Object.keys(lead.facts).map((key) => [key, row[key]]));
    if (digest(ordered) !== lead.factsSha256) throw Error('Persisted facts differ from the immutable fixture');
  }
}

export async function requestJson(baseUrl, path, { method, token, body, headers = {}, timeoutMs = 12_000, expectedStatus = 200 } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status !== expectedStatus) throw Error(`Benchmark functional request failed (${response.status})`);
  return response.json();
}

export async function readDatabaseStats(client, databaseName) {
  const { rows: [stats] } = await client.query(
    `SELECT xact_commit::bigint AS "xactCommit", xact_rollback::bigint AS "xactRollback",
            blks_read::bigint AS "blksRead", blks_hit::bigint AS "blksHit",
            deadlocks::bigint AS deadlocks
     FROM pg_stat_database WHERE datname = $1`,
    [databaseName],
  );
  return stats ?? null;
}

export function diffDatabaseStats(before, after) {
  if (!before || !after) return null;
  return {
    xactCommit: Number(after.xactCommit) - Number(before.xactCommit),
    xactRollback: Number(after.xactRollback) - Number(before.xactRollback),
    blksRead: Number(after.blksRead) - Number(before.blksRead),
    blksHit: Number(after.blksHit) - Number(before.blksHit),
    deadlocks: Number(after.deadlocks) - Number(before.deadlocks),
  };
}

export async function verifyPersistedQualifications(client, fixture) {
  const { rows } = await client.query(
    `SELECT lead_id AS "leadId", rule_set_version AS "ruleSetVersion", decision, score
     FROM lead_qualifications
     WHERE rule_set_version = $1`,
    [fixture.ruleSet.version],
  );
  if (rows.length !== fixture.leads.length) {
    throw Error(`Expected ${fixture.leads.length} qualifications for rule set ${fixture.ruleSet.version}, found ${rows.length}`);
  }
  const byLead = new Map(rows.map((row) => [row.leadId, row]));
  for (const lead of fixture.leads) {
    const row = byLead.get(lead.id);
    if (!row || row.decision !== lead.expected.decision || row.score !== lead.expected.score) {
      throw Error(`Persisted qualification differs from expected stage-1 outcome for lead ${lead.id}`);
    }
  }
  return rows.length;
}

export async function runK6Chat({ configFile, rawFile, summaryFile, token, controlToken, allowThresholdBreach = false }) {
  try {
    await execute('k6', [
      'run',
      '--summary-trend-stats=avg,min,med,max,p(90),p(95),p(99)',
      '--quiet',
      '--out',
      `json=${rawFile}`,
      k6ChatScript,
    ], {
      timeout: 120_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: loadGeneratorEnv({
        BLOCK7_CONFIG: configFile,
        BLOCK7_TOKEN: token,
        BLOCK7_CONTROL_TOKEN: controlToken,
        BLOCK7_K6_SUMMARY: summaryFile,
      }),
    });
    return { external: JSON.parse(await readFile(summaryFile, 'utf8')), thresholdsPassed: true };
  } catch (error) {
    // k6 sale con código 99 si algún threshold no cumple; conservar la medición si ya escribió el resumen.
    if (allowThresholdBreach && error.code === 99) {
      const external = JSON.parse(await readFile(summaryFile, 'utf8'));
      return { external, thresholdsPassed: false };
    }
    throw error;
  }
}

export async function runIsolatedScenario({
  scenario,
  env = process.env,
  mode = 'check',
  allowThresholdBreach = false,
  strictTrafficCounts = true,
  notApplicable = [],
  onWindowStart,
  afterRepetition,
  finalizeManifest,
} = {}) {
  if (!['check', 'run'].includes(mode)) throw Error(`Unsupported ${scenario} mode`);
  const { database, tools } = await baselinePrerequisites({ env });
  const client = new pg.Client(database);
  let connected = false;
  let directory;
  let gateway;
  let reserved = false;
  let schemaPrepared = false;
  const changed = {};
  const override = (key, value) => { if (!Object.hasOwn(changed, key)) changed[key] = process.env[key]; process.env[key] = value; };

  try {
    await client.connect();
    connected = true;
    const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock(727007, 2) AS acquired');
    if (!lock?.acquired) throw Error('Another isolated experiment owns the destination');
    reserved = true;
    if (mode === 'check') return { ready: true, scenario, tools, destination: await verifyOwnedSchema(client), measured: false };
    if (env.BLOCK7_ALLOW_SCHEMA_RESET !== protocol.experimentId) throw Error('Explicit BLOCK7_ALLOW_SCHEMA_RESET is required for owned test-schema restoration');

    const fixture = createExperiment();
    validateExperiment(fixture);
    const migrations = await loadUpMigrations();
    directory = await mkdtemp(join(tmpdir(), 'tfiprog-block7-'));
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = join(directory, 'service-private.pem');
    const publicKey = join(directory, 'service-public.pem');
    await writeFile(privateKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    await writeFile(publicKey, keys.publicKey.export({ type: 'spki', format: 'pem' }));
    gateway = await controlledGateway(publicKey);

    const runId = `${Date.now()}-${randomUUID()}`;
    const evidence = join(rootDir, 'docs', 'measurements', `${scenario}-${runId}`);
    await mkdir(evidence, { recursive: true });
    const commit = (await execute('git', ['rev-parse', 'HEAD'], { cwd: rootDir, windowsHide: true })).stdout.trim();
    const runs = [];
    const reports = [];

    // Dos restauraciones iniciales validan el aislamiento del esquema antes de medir.
    await resetOwnedSchema(client, migrations);
    schemaPrepared = true;
    await seed(client, fixture);

    for (let repetition = 1; repetition <= protocol.traffic.repetitions; repetition++) {
      await resetOwnedSchema(client, migrations);
      const prepared = await seed(client, fixture);
      const schemaIdentity = await verifyOwnedSchema(client);
      const setting = {
        NODE_ENV: 'test',
        PGHOST: database.host,
        PGPORT: String(database.port),
        PGDATABASE: database.database,
        PGUSER: database.user,
        PGPASSWORD: database.password,
        PGOPTIONS: database.options,
        JWT_SECRET_HEX: randomBytes(32).toString('hex'),
        PERFORMANCE_METRICS_ENABLED: '1',
        AI_GATEWAY_URL: gateway.baseUrl,
        SERVICE_JWT_PRIVATE_KEY_FILE: privateKey,
      };
      for (const [key, value] of Object.entries(setting)) override(key, value);

      const { app, pool, performanceMetrics } = await import(`../../src/composition.js?${scenario}=${runId}-${repetition}`);
      let server;
      let control;
      let measuredWindow;
      let windowStartedAt;
      let windowStoppedAt;
      let windowTask;

      try {
        server = createServer(app);
        const baseUrl = await listen(server);
        const { accessToken } = await requestJson(baseUrl, '/auth/login', {
          body: { email: 'benchmark-admin@example.invalid', password: prepared.password },
        });
        const smoke = await requestJson(baseUrl, `/conversations/${prepared.conversations[0]}/turn`, {
          token: accessToken,
          body: { content: 'Synthetic functional smoke' },
        });
        if (smoke.humanReviewRequired || !smoke.assistantMessage) throw Error('Controlled gateway smoke failed');

        const controlToken = randomBytes(32).toString('hex');
        let started = false;
        control = createServer((req, res) => {
          if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${controlToken}`) {
            res.writeHead(403);
            res.end();
            return;
          }
          if (req.url === '/start' && !started) {
            performanceMetrics.start();
            started = true;
            windowStartedAt = Date.now();
            if (onWindowStart) {
              windowTask = Promise.resolve()
                .then(() => onWindowStart({
                  baseUrl,
                  accessToken,
                  fixture,
                  repetition,
                  runId,
                  windowStartedAt,
                }))
                .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
            }
          } else if (req.url === '/stop' && started && !measuredWindow) {
            windowStoppedAt = Date.now();
            measuredWindow = performanceMetrics.stop();
          } else {
            res.writeHead(409);
            res.end();
            return;
          }
          res.writeHead(200);
          res.end();
        });

        const controlUrl = await listen(control);
        const configFile = join(directory, `run-${repetition}.json`);
        const summaryFile = join(evidence, `run-${repetition}-k6.json`);
        const rawFile = join(evidence, `run-${repetition}-raw.jsonl`);
        await writeFile(configFile, JSON.stringify({ baseUrl, control: controlUrl, conversations: prepared.conversations, protocol, runId }));

        const dbStatsBefore = await readDatabaseStats(client, database.database);
        const k6Result = await runK6Chat({
          configFile,
          rawFile,
          summaryFile,
          token: accessToken,
          controlToken,
          allowThresholdBreach,
        });
        const windowTaskOutcome = windowTask ? await windowTask : null;
        if (windowTaskOutcome && !windowTaskOutcome.ok) throw windowTaskOutcome.error;
        const windowTaskResult = windowTaskOutcome?.value ?? null;
        const dbStatsAfter = await readDatabaseStats(client, database.database);

        if (!measuredWindow) throw Error('Measurement window was not recorded');
        if (strictTrafficCounts) {
          if (k6Result.external.metrics.measured_turns?.values.count !== 30
            || measuredWindow.http.duration.count !== 90
            || measuredWindow.gateway.duration.count !== 30) {
            throw Error('Measurement window or traffic accounting is incomplete');
          }
        }

        const { rows: [messages] } = await client.query(`SELECT count(*) FILTER (WHERE role='lead')::int AS leads,
          count(*) FILTER (WHERE role='assistant')::int AS assistants FROM messages`);
        if (messages.leads !== 36 || messages.assistants !== 36) throw Error('Persisted message accounting differs');
        await verifyFacts(client, fixture);

        const extra = afterRepetition
          ? await afterRepetition({
            client,
            fixture,
            repetition,
            windowStartedAt,
            windowStoppedAt,
            windowTaskResult,
            measuredWindow,
            k6Result,
          })
          : {};

        const report = {
          repetition,
          commit,
          protocolSha256: fixture.manifest.protocolSha256,
          datasetSha256: fixture.manifest.datasetSha256,
          schemaIdentity,
          tools,
          environment: { node: process.version, platform: platform(), arch: arch() },
          scenario,
          provider: protocol.provider,
          metrics: measuredWindow,
          databaseStats: diffDatabaseStats(dbStatsBefore, dbStatsAfter),
          external: k6Result.external,
          thresholdsPassed: k6Result.thresholdsPassed,
          correctness: {
            expectedLeads: fixture.leads.length,
            persistedLeads: fixture.leads.length,
            expectedTurnPairsIncludingWarmupAndSmoke: 36,
            messages,
            ...extra.correctness,
          },
          ...(extra.batch && { batch: extra.batch }),
          ...(notApplicable.length && { notApplicable }),
        };

        await writeFile(join(evidence, `run-${repetition}.json`), `${JSON.stringify(report, null, 2)}\n`);
        reports.push(report);
        runs.push({ repetition, reportSha256: digest(report) });
      } finally {
        performanceMetrics.stop();
        await close(control);
        await close(server);
        await pool.end();
      }
    }

    const extraManifest = finalizeManifest ? await finalizeManifest({ reports, evidence }) : {};
    const manifest = {
      commit,
      scenario,
      fixture: fixture.manifest,
      runs,
      restoredBeforeEachRun: true,
      ...extraManifest,
    };
    await writeFile(join(evidence, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return {
      measured: true,
      scenario,
      evidence: evidence.slice(rootDir.length).split(sep).join('/'),
      runs: runs.length,
      ...extraManifest,
    };
  } finally {
    for (const [key, value] of Object.entries(changed)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (gateway) {
      gateway.child.kill();
      if (gateway.child.exitCode === null) await Promise.race([once(gateway.child, 'exit'), new Promise((done) => setTimeout(done, 5000))]);
    }
    let cleanupError;
    try {
      if (connected && schemaPrepared) {
        await verifyOwnedSchema(client);
        await client.query(`DROP SCHEMA "${schemaName}" CASCADE`);
      }
    } catch (error) { cleanupError = error; }
    try { if (reserved) await client.query('SELECT pg_advisory_unlock(727007, 2)'); }
    catch (error) { cleanupError ??= error; }
    finally { if (connected) await client.end(); }
    if (directory) {
      const safe = resolve(directory);
      if (dirname(safe) !== resolve(tmpdir()) || !safe.startsWith(join(resolve(tmpdir()), 'tfiprog-block7-')) || (await lstat(safe)).isSymbolicLink()) {
        throw Error('Unsafe temporary cleanup destination');
      }
      await rm(safe, { recursive: true });
    }
    if (cleanupError) throw cleanupError;
  }
}
