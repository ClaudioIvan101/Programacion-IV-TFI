import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestJson, rootDir, runIsolatedScenario } from './runner-helpers.js';

const workerScript = fileURLToPath(new URL('../../src/worker.js', import.meta.url));

async function startWorkerProcess(env) {
  const child = spawn(process.execPath, [workerScript], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });

  const lines = [];
  let buffer = '';
  let exitMetrics = null;
  let readyInfo = null;

  const ready = new Promise((accept, reject) => {
    const timeout = setTimeout(() => reject(Error('Worker startup timed out')), 15_000);
    child.once('error', () => { clearTimeout(timeout); reject(Error('Worker could not start')); });
    child.once('exit', (code) => {
      if (!readyInfo) { clearTimeout(timeout); reject(Error(`Worker exited early (${code})`)); }
    });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes('\n')) {
        const line = buffer.slice(0, buffer.indexOf('\n')).trim();
        buffer = buffer.slice(buffer.indexOf('\n') + 1);
        if (!line) continue;
        lines.push(line);
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === 'worker.ready' && !readyInfo) {
            readyInfo = parsed;
            clearTimeout(timeout);
            accept(parsed);
          } else if (parsed.event === 'worker.metrics') {
            exitMetrics = parsed.metrics;
          }
        } catch { /* ignorar líneas no JSON */ }
      }
    });
  });

  await ready;
  return {
    info: readyInfo,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([
          once(child, 'exit'),
          new Promise((done) => setTimeout(() => { child.kill(); done(); }, 5000)),
        ]);
      }
      return exitMetrics;
    },
  };
}

async function pollJobCompletion(baseUrl, accessToken, jobId, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await requestJson(baseUrl, `/leads/requalification-jobs/${jobId}`, {
      method: 'GET',
      token: accessToken,
      timeoutMs: 10_000,
    });
    if (['completed', 'completed_with_failures', 'failed'].includes(job.status)) {
      return job;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw Error('Queued requalification job timed out before completion');
}

export async function runQueuedStage4({ env = process.env, mode = 'check' } = {}) {
  const workers = [];
  try {
    return await runIsolatedScenario({
      scenario: 'queued',
      env,
      mode,
      allowThresholdBreach: true,
      strictTrafficCounts: false,
      notApplicable: ['real provider monetary cost'],
      onWindowStart: async ({ baseUrl, accessToken, fixture, repetition, runId }) => {
        const workerEnv = {
          ...process.env,
          PERFORMANCE_METRICS_ENABLED: '1',
          WORKER_EMIT_METRICS_ON_EXIT: '1',
          REQUALIFICATION_WORKER_CONCURRENCY: env.BLOCK7_WORKER_CONCURRENCY ?? '4',
        };
        const worker = await startWorkerProcess(workerEnv);
        workers.push(worker);

        const startedAt = Date.now();
        const accepted = await fetch(`${baseUrl}/leads/requalification-jobs`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': `stage4-queued-${runId}-${repetition}`,
          },
          body: JSON.stringify({ ruleSetVersion: fixture.ruleSet.version }),
          signal: AbortSignal.timeout(15_000),
        });
        if (accepted.status !== 202) throw Error(`Expected 202 Accepted for queued job, got ${accepted.status}`);
        const initialJob = await accepted.json();
        const finalJob = await pollJobCompletion(baseUrl, accessToken, initialJob.id);
        const finishedAt = Date.now();
        const workerMetrics = await worker.stop();
        return { startedAt, finishedAt, durationMs: finishedAt - startedAt, finalJob, workerInfo: worker.info, workerMetrics };
      },
      afterRepetition: async ({ client, fixture, windowStartedAt, windowStoppedAt, windowTaskResult }) => {
        if (!windowTaskResult?.finalJob) throw Error('Queued job completion was not recorded');
        const { finalJob, startedAt, finishedAt, durationMs, workerInfo, workerMetrics } = windowTaskResult;
        if (finalJob.status !== 'completed' || finalJob.progress.completed !== fixture.leads.length || finalJob.progress.failed !== 0) {
          throw Error('Queued job accounting does not match all fixture leads');
        }
        const { rows: [persisted] } = await client.query(
          'SELECT count(*)::int AS total FROM lead_qualifications WHERE rule_set_version = $1',
          [fixture.ruleSet.version],
        );
        if (persisted.total !== fixture.leads.length) {
          throw Error(`Expected ${fixture.leads.length} qualifications, found ${persisted.total}`);
        }
        return {
          batch: {
            mode: 'queued-worker',
            concurrency: workerInfo.concurrency,
            jobId: finalJob.id,
            startedAtOffsetMs: windowStartedAt ? startedAt - windowStartedAt : 0,
            finishedWithinMeasuredWindow: windowStoppedAt ? finishedAt <= windowStoppedAt : false,
            durationMs,
            leadsPerSecond: durationMs > 0 ? Math.round((finalJob.progress.completed / durationMs) * 100000) / 100 : null,
            progress: finalJob.progress,
            attempts: finalJob.attempts,
            workerMetrics,
          },
          correctness: {
            persistedQualifications: persisted.total,
          },
        };
      },
      finalizeManifest: () => ({ stage4Measured: true }),
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.stop().catch(() => {})));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argument = process.argv.slice(2);
  if (argument.length !== 1 || !['--check', '--run'].includes(argument[0])) {
    console.error('Usage: node scripts/performance/stage4-queue.js --check|--run');
    process.exitCode = 1;
  } else {
    runQueuedStage4({ mode: argument[0] === '--run' ? 'run' : 'check' }).then((result) => console.log(JSON.stringify(result)), (error) => {
      console.error(error.message.startsWith('Missing explicit isolated settings:') ? error.message
        : `Stage 4 prerequisite or verification failed; no complete queued measurement is available. (${join(rootDir, 'docs', 'block-7-stage-4-plan.md')})`);
      process.exitCode = 1;
    });
  }
}
