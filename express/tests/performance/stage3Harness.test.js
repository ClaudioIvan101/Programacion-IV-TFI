import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { compareStage3AgainstBaseline, summarizeScenarioReports } from '../../scripts/performance/stage3-naive.js';

test('el arnés de etapa 3 rechaza credenciales faltantes sin usar variables de la aplicación', () => {
  const childEnv = { ...process.env, PGHOST: 'production.invalid', PGDATABASE: 'application', PGPASSWORD: 'private' };
  for (const name of Object.keys(childEnv).filter((name) => name.startsWith('BLOCK7_'))) delete childEnv[name];
  try {
    execFileSync(process.execPath, ['scripts/performance/stage3-naive.js', '--check'], {
      env: childEnv,
      timeout: 15_000,
      windowsHide: true,
    });
    assert.fail('El CLI debe rechazar destinos no configurados explícitamente');
  } catch (error) {
    assert.equal(error.status, 1);
    assert.match(error.stderr.toString(), /Missing explicit isolated settings/);
    assert.doesNotMatch(error.stderr.toString(), /private|production\.invalid|application/);
  }
});

test('resume tres repeticiones y compara contra referencia sin fabricar datos si falta línea base', () => {
  const makeReport = (chatMed, chatP95, chatP99, eventLoopP95, rssMiB, batchMs) => ({
    metrics: {
      window: { elapsedMs: 60_000 },
      http: { duration: { count: 90, p50Ms: 120, p95Ms: 180, p99Ms: 210 } },
      runtime: { eventLoopDelay: { p95Ms: eventLoopP95 }, rssPeakBytes: rssMiB * 1024 * 1024 },
      database: { poolWait: { p95Ms: 2 }, query: { p95Ms: 5 } },
    },
    external: {
      metrics: {
        measured_chat_duration: { values: { med: chatMed, 'p(95)': chatP95, 'p(99)': chatP99 } },
        measured_unexpected_errors: { values: { rate: 0 } },
      },
    },
    ...(batchMs !== undefined && { batch: { durationMs: batchMs, leadsPerSecond: 400 } }),
  });

  const naiveReports = [
    makeReport(150, 260, 320, 14, 120, 4800),
    makeReport(160, 280, 340, 18, 125, 5000),
    makeReport(170, 300, 360, 20, 130, 5200),
  ];

  const missingBaseline = compareStage3AgainstBaseline([], naiveReports);
  assert.equal(missingBaseline.available, false);
  assert.equal(missingBaseline.baseline, null);
  assert.equal(missingBaseline.delta, null);
  assert.equal(missingBaseline.naive.chatLatencyMs.p95, 280);
  assert.equal(missingBaseline.naive.batchDurationMs, 5000);
  assert.equal(missingBaseline.naive.requestsPerSecond, 1.5);

  const baselineReports = [
    makeReport(110, 125, 130, 2, 90),
    makeReport(115, 130, 135, 3, 92),
    makeReport(120, 140, 150, 4, 95),
  ];

  const summarizedBaseline = summarizeScenarioReports(baselineReports);
  assert.equal(summarizedBaseline.chatLatencyMs.p95, 130);

  const comparison = compareStage3AgainstBaseline(baselineReports, naiveReports);
  assert.equal(comparison.available, true);
  assert.equal(comparison.delta.chatP95Ms, 150);
  assert.equal(comparison.delta.eventLoopDelayP95Ms, 15);
  assert.equal(comparison.delta.rssPeakMiB, 33);
});
