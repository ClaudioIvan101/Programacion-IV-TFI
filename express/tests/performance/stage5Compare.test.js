import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { compareThreeScenarios, renderMeasurementsMarkdown } from '../../scripts/performance/stage5-compare.js';

function fakeReport({
  repetition,
  chatP50,
  chatP95,
  chatP99,
  eventLoopP95,
  apiCpuMs,
  apiRssMiB,
  batchMs,
  leadsPerSecond,
  workerCpuMs,
  workerRssMiB,
}) {
  return {
    repetition,
    commit: 'abc1234',
    environment: { node: 'v22.0.0', platform: 'win32', arch: 'x64' },
    metrics: {
      window: { elapsedMs: 60_000 },
      http: { duration: { count: 90, p50Ms: chatP50 - 10, p95Ms: chatP95 - 10, p99Ms: chatP99 - 10 } },
      runtime: {
        cpuMs: apiCpuMs,
        rssPeakBytes: apiRssMiB * 1024 * 1024,
        eventLoopDelay: { p95Ms: eventLoopP95, p99Ms: eventLoopP95 + 5 },
      },
      database: { poolWait: { p95Ms: 2 }, query: { p95Ms: 6 } },
      gateway: { duration: { p95Ms: 105 }, outcomes: { success: 30 } },
    },
    databaseStats: { xactCommit: 150, xactRollback: 0, deadlocks: 0 },
    external: {
      metrics: {
        measured_chat_duration: { values: { med: chatP50, 'p(95)': chatP95, 'p(99)': chatP99 } },
        measured_unexpected_errors: { values: { rate: 0 } },
      },
    },
    correctness: { persistedQualifications: batchMs ? 2000 : null },
    ...(batchMs !== undefined && {
      batch: {
        durationMs: batchMs,
        leadsPerSecond,
        finishedWithinMeasuredWindow: batchMs < 60_000,
        ...(workerCpuMs !== undefined && {
          workerMetrics: {
            runtime: {
              cpuMs: workerCpuMs,
              rssPeakBytes: workerRssMiB * 1024 * 1024,
              eventLoopDelay: { p95Ms: 3 },
            },
            database: { poolWait: { p95Ms: 1.5 }, query: { p95Ms: 4 } },
            worker: {
              queueWait: { p95Ms: 12 },
              taskDuration: { p95Ms: 5 },
              outcomes: { completed: 2000 },
            },
          },
        }),
      },
    }),
  };
}

test('CLI de etapa 5 rechaza credenciales faltantes y corridas inexistentes sin inventar resultados', () => {
  const childEnv = { ...process.env, PGHOST: 'production.invalid', PGDATABASE: 'application', PGPASSWORD: 'private' };
  for (const name of Object.keys(childEnv).filter((name) => name.startsWith('BLOCK7_'))) delete childEnv[name];

  for (const [flag, expected] of [['--check', /Missing explicit isolated settings/], ['--render', /No complete .* measurement/]]) {
    try {
      execFileSync(process.execPath, ['scripts/performance/stage5-compare.js', flag], {
        env: childEnv,
        timeout: 15_000,
        windowsHide: true,
        stdio: 'pipe',
      });
      assert.fail(`Se esperaba rechazo para ${flag}`);
    } catch (error) {
      assert.equal(error.status, 1);
      assert.match(error.stderr.toString(), expected);
      assert.doesNotMatch(error.stderr.toString(), /private|production\.invalid/);
    }
  }
});

test('compara los tres escenarios contemplando recursos combinados de API y worker', () => {
  const baselineReports = [1, 2, 3].map((r) => fakeReport({
    repetition: r, chatP50: 112, chatP95: 128 + r, chatP99: 140, eventLoopP95: 2, apiCpuMs: 250, apiRssMiB: 90,
  }));
  const naiveReports = [1, 2, 3].map((r) => fakeReport({
    repetition: r, chatP50: 165, chatP95: 280 + r * 10, chatP99: 360, eventLoopP95: 22, apiCpuMs: 1600, apiRssMiB: 130,
    batchMs: 5500, leadsPerSecond: 363.6,
  }));
  const queuedReports = [1, 2, 3].map((r) => fakeReport({
    repetition: r, chatP50: 118, chatP95: 140 + r * 2, chatP99: 160, eventLoopP95: 4, apiCpuMs: 320, apiRssMiB: 96,
    batchMs: 3200, leadsPerSecond: 625, workerCpuMs: 1100, workerRssMiB: 84,
  }));

  const comparison = compareThreeScenarios({ baselineReports, naiveReports, queuedReports });
  assert.equal(comparison.baseline.combinedResources.totalRssPeakMiB, 90);
  assert.equal(comparison.naive.combinedResources.totalRssPeakMiB, 130);
  assert.equal(comparison.queued.rssPeakMiB, 96);
  assert.equal(comparison.queued.worker.rssPeakMiB, 84);
  assert.equal(comparison.queued.combinedResources.totalRssPeakMiB, 180);
  assert.equal(comparison.queued.combinedResources.totalCpuMs, 1420);
  assert.equal(comparison.deltas.queuedVsNaive.chatP95Ms, -156);
  assert.equal(comparison.deltas.queuedVsNaive.totalRssMiB, 50);

  const md = renderMeasurementsMarkdown(comparison, { commit: 'abc1234', environment: { node: 'v22.0.0', platform: 'win32', arch: 'x64' } });
  assert.match(md, /Sin lote \(referencia\)/);
  assert.match(md, /Inicial \(ingenua en API\)/);
  assert.match(md, /Optimizada \(cola \+ worker\)/);
  assert.match(md, /180 total API\+Worker/);
  assert.match(md, /ADR-007/);
});

test('redacta conclusión honesta incluso cuando la versión con cola empeora o no mejora la latencia', () => {
  const baselineReports = [1, 2, 3].map((r) => fakeReport({
    repetition: r, chatP50: 110, chatP95: 120, chatP99: 130, eventLoopP95: 2, apiCpuMs: 200, apiRssMiB: 88,
  }));
  const naiveReports = [1, 2, 3].map((r) => fakeReport({
    repetition: r, chatP50: 120, chatP95: 140, chatP99: 160, eventLoopP95: 5, apiCpuMs: 900, apiRssMiB: 105,
    batchMs: 3000, leadsPerSecond: 666.7,
  }));
  const queuedReports = [1, 2, 3].map((r) => fakeReport({
    repetition: r, chatP50: 130, chatP95: 155, chatP99: 180, eventLoopP95: 6, apiCpuMs: 350, apiRssMiB: 95,
    batchMs: 4200, leadsPerSecond: 476.2, workerCpuMs: 1100, workerRssMiB: 85,
  }));

  const comparison = compareThreeScenarios({ baselineReports, naiveReports, queuedReports });
  assert.ok(comparison.conclusions.some((line) => line.includes('no mejoró frente a la versión ingenua')));
});
