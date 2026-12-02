import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, mkdtemp, rm, lstat } from 'node:fs/promises';
import { tmpdir, platform, arch } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { protocol, createExperiment, validateExperiment } from './stage1-experiment.js';
import { baselinePrerequisites, resetOwnedSchema, verifyOwnedSchema, loadUpMigrations, schemaName, loadGeneratorEnv } from './stage2-environment.js';
import { close, controlledGateway, digest, diffDatabaseStats, listen, readDatabaseStats, requestJson, rootDir, seed, verifyFacts } from './runner-helpers.js';

const execute = promisify(execFile);
const raceScript = fileURLToPath(new URL('./stage5-race.k6.js', import.meta.url));

export async function runRaceBenchmark({ env = process.env, mode = 'check' } = {}) {
  if (!['check', 'run'].includes(mode)) throw Error('Unsupported race benchmark mode');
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
    if (mode === 'check') return { ready: true, scenario: 'race_turns', tools, destination: await verifyOwnedSchema(client), measured: false };
    if (env.BLOCK7_ALLOW_SCHEMA_RESET !== protocol.experimentId) throw Error('Explicit BLOCK7_ALLOW_SCHEMA_RESET is required for owned test-schema restoration');

    const fixture = createExperiment();
    validateExperiment(fixture);
    const migrations = await loadUpMigrations();
    directory = await mkdtemp(join(tmpdir(), 'tfiprog-block7-race-'));
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKey = join(directory, 'service-private.pem');
    const publicKey = join(directory, 'service-public.pem');
    await writeFile(privateKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    await writeFile(publicKey, keys.publicKey.export({ type: 'spki', format: 'pem' }));
    gateway = await controlledGateway(publicKey);

    const runId = `${Date.now()}-${randomUUID()}`;
    const evidence = join(rootDir, 'docs', 'measurements', `race-${runId}`);
    await mkdir(evidence, { recursive: true });
    const commit = (await execute('git', ['rev-parse', 'HEAD'], { cwd: rootDir, windowsHide: true })).stdout.trim();
    const runs = [];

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

      const { app, pool, performanceMetrics } = await import(`../../src/composition.js?race=${runId}-${repetition}`);
      let server;
      let control;
      let measuredWindow;

      try {
        server = createServer(app);
        const baseUrl = await listen(server);
        const { accessToken } = await requestJson(baseUrl, '/auth/login', {
          body: { email: 'benchmark-admin@example.invalid', password: prepared.password },
        });
        const smoke = await requestJson(baseUrl, `/conversations/${prepared.conversations[0]}/turn`, {
          token: accessToken,
          body: { content: 'Race functional smoke' },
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
          if (req.url === '/start' && !started) { performanceMetrics.start(); started = true; }
          else if (req.url === '/stop' && started && !measuredWindow) { measuredWindow = performanceMetrics.stop(); }
          else { res.writeHead(409); res.end(); return; }
          res.writeHead(200);
          res.end();
        });

        const controlUrl = await listen(control);
        const configFile = join(directory, `race-${repetition}.json`);
        const summaryFile = join(evidence, `run-${repetition}-k6.json`);
        await writeFile(configFile, JSON.stringify({ baseUrl, control: controlUrl, conversations: prepared.conversations, runId }));

        const dbStatsBefore = await readDatabaseStats(client, database.database);
        await execute('k6', ['run', '--summary-trend-stats=avg,min,med,max,p(90),p(95),p(99)', '--quiet', raceScript], {
          timeout: 120_000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
          env: loadGeneratorEnv({
            BLOCK7_CONFIG: configFile,
            BLOCK7_TOKEN: accessToken,
            BLOCK7_CONTROL_TOKEN: controlToken,
            BLOCK7_K6_SUMMARY: summaryFile,
          }),
        });
        const dbStatsAfter = await readDatabaseStats(client, database.database);
        const external = JSON.parse(await readFile(summaryFile, 'utf8'));

        if (!measuredWindow || external.metrics.race_measured_waves?.values?.count !== 17) {
          throw Error('Race measurement window or traffic accounting is incomplete');
        }
        // 1 smoke + 5 warmup olas + 17 olas medidas = 23 turnos ganadores exactos = 23 pares (46 mensajes).
        const { rows: [messages] } = await client.query(`SELECT count(*) FILTER (WHERE role='lead')::int AS leads,
          count(*) FILTER (WHERE role='assistant')::int AS assistants FROM messages`);
        if (messages.leads !== 23 || messages.assistants !== 23) {
          throw Error(`Expected 23 lead/assistant pairs without duplicates, found ${messages.leads}/${messages.assistants}`);
        }
        await verifyFacts(client, fixture);

        const report = {
          repetition,
          commit,
          schemaIdentity,
          tools,
          environment: { node: process.version, platform: platform(), arch: arch() },
          scenario: 'race_turns',
          provider: protocol.provider,
          metrics: measuredWindow,
          databaseStats: diffDatabaseStats(dbStatsBefore, dbStatsAfter),
          external,
          correctness: {
            expectedWinningTurnsIncludingWarmupAndSmoke: 23,
            messages,
            measuredDistinctCollisions: external.metrics.race_distinct_collisions?.values?.count ?? 0,
            measuredIdempotentReplays: external.metrics.race_idempotent_replays?.values?.count ?? 0,
          },
        };
        await writeFile(join(evidence, `run-${repetition}.json`), `${JSON.stringify(report, null, 2)}\n`);
        runs.push({ repetition, reportSha256: digest(report) });
      } finally {
        performanceMetrics.stop();
        await close(control);
        await close(server);
        await pool.end();
      }
    }

    const manifest = { commit, scenario: 'race_turns', fixture: fixture.manifest, runs, restoredBeforeEachRun: true, stage5RaceMeasured: true };
    await writeFile(join(evidence, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return { measured: true, scenario: 'race_turns', evidence: evidence.slice(rootDir.length).split(sep).join('/'), runs: runs.length };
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
      if (dirname(safe) !== resolve(tmpdir()) || !safe.startsWith(join(resolve(tmpdir()), 'tfiprog-block7-race-')) || (await lstat(safe)).isSymbolicLink()) {
        throw Error('Unsafe temporary cleanup destination');
      }
      await rm(safe, { recursive: true });
    }
    if (cleanupError) throw cleanupError;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argument = process.argv.slice(2);
  if (argument.length !== 1 || !['--check', '--run'].includes(argument[0])) {
    console.error('Usage: node scripts/performance/stage5-race.js --check|--run');
    process.exitCode = 1;
  } else {
    runRaceBenchmark({ mode: argument[0] === '--run' ? 'run' : 'check' }).then((result) => console.log(JSON.stringify(result)), (error) => {
      console.error(error.message.startsWith('Missing explicit isolated settings:') ? error.message
        : `Race benchmark prerequisite or verification failed: ${error.message}`);
      process.exitCode = 1;
    });
  }
}
