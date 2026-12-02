import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestJson, rootDir, runIsolatedScenario } from './runner-helpers.js';

function median(values) {
  const numeric = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  if (numeric.length === 0) return null;
  const middle = Math.floor(numeric.length / 2);
  return numeric.length % 2 === 1 ? numeric[middle] : (numeric[middle - 1] + numeric[middle]) / 2;
}

function round(value, decimals = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function summarizeScenarioReports(reports) {
  const httpRate = (report) => {
    const elapsedMs = report.metrics?.window?.elapsedMs ?? 0;
    const count = report.metrics?.http?.duration?.count ?? 0;
    return elapsedMs > 0 ? (count / elapsedMs) * 1000 : null;
  };
  return {
    repetitions: reports.length,
    chatLatencyMs: {
      p50: round(median(reports.map((r) => r.external?.metrics?.measured_chat_duration?.values?.med))),
      p95: round(median(reports.map((r) => r.external?.metrics?.measured_chat_duration?.values?.['p(95)']))),
      p99: round(median(reports.map((r) => r.external?.metrics?.measured_chat_duration?.values?.['p(99)']))),
    },
    httpLatencyMs: {
      p50: round(median(reports.map((r) => r.metrics?.http?.duration?.p50Ms))),
      p95: round(median(reports.map((r) => r.metrics?.http?.duration?.p95Ms))),
      p99: round(median(reports.map((r) => r.metrics?.http?.duration?.p99Ms))),
    },
    requestsPerSecond: round(median(reports.map(httpRate))),
    chatErrorRate: round(median(reports.map((r) => r.external?.metrics?.measured_unexpected_errors?.values?.rate)), 4),
    eventLoopDelayP95Ms: round(median(reports.map((r) => r.metrics?.runtime?.eventLoopDelay?.p95Ms))),
    rssPeakMiB: round(median(reports.map((r) => (r.metrics?.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)))),
    postgresPoolWaitP95Ms: round(median(reports.map((r) => r.metrics?.database?.poolWait?.p95Ms))),
    postgresQueryP95Ms: round(median(reports.map((r) => r.metrics?.database?.query?.p95Ms))),
    batchDurationMs: round(median(reports.map((r) => r.batch?.durationMs))),
    batchLeadsPerSecond: round(median(reports.map((r) => r.batch?.leadsPerSecond))),
  };
}

export function compareStage3AgainstBaseline(baselineReports, naiveReports) {
  const naive = summarizeScenarioReports(naiveReports);
  if (!Array.isArray(baselineReports) || baselineReports.length === 0) {
    return { available: false, reason: 'No baseline measurements found under docs/measurements/', baseline: null, naive, delta: null };
  }
  const baseline = summarizeScenarioReports(baselineReports);
  const diff = (a, b) => (typeof a === 'number' && typeof b === 'number' ? round(b - a, 4) : null);
  return {
    available: true,
    baseline,
    naive,
    delta: {
      chatP50Ms: diff(baseline.chatLatencyMs.p50, naive.chatLatencyMs.p50),
      chatP95Ms: diff(baseline.chatLatencyMs.p95, naive.chatLatencyMs.p95),
      chatP99Ms: diff(baseline.chatLatencyMs.p99, naive.chatLatencyMs.p99),
      httpP95Ms: diff(baseline.httpLatencyMs.p95, naive.httpLatencyMs.p95),
      eventLoopDelayP95Ms: diff(baseline.eventLoopDelayP95Ms, naive.eventLoopDelayP95Ms),
      rssPeakMiB: diff(baseline.rssPeakMiB, naive.rssPeakMiB),
      postgresPoolWaitP95Ms: diff(baseline.postgresPoolWaitP95Ms, naive.postgresPoolWaitP95Ms),
      postgresQueryP95Ms: diff(baseline.postgresQueryP95Ms, naive.postgresQueryP95Ms),
    },
  };
}

async function loadLatestBaselineReports(measurementsDir = join(rootDir, 'docs', 'measurements')) {
  let entries;
  try { entries = await readdir(measurementsDir, { withFileTypes: true }); }
  catch { return []; }
  const dirs = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('baseline-'))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const name of dirs) {
    const dir = join(measurementsDir, name);
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      if (!manifest.stage2Measured || !Array.isArray(manifest.runs) || manifest.runs.length === 0) continue;
      return await Promise.all(manifest.runs.map(async (run) => JSON.parse(await readFile(join(dir, `run-${run.repetition}.json`), 'utf8'))));
    } catch { /* probar corrida anterior si esta está incompleta */ }
  }
  return [];
}

async function verifyPersistedQualifications(client, fixture) {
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

export function runNaiveStage3({ env = process.env, mode = 'check' } = {}) {
  return runIsolatedScenario({
    scenario: 'naive',
    env,
    mode,
    allowThresholdBreach: true,
    strictTrafficCounts: false,
    notApplicable: ['worker metrics', 'queue depth', 'real provider monetary cost'],
    onWindowStart: async ({ baseUrl, accessToken, fixture, repetition, runId }) => {
      const startedAt = Date.now();
      const response = await requestJson(baseUrl, '/leads/requalifications', {
        method: 'POST',
        token: accessToken,
        body: { ruleSetVersion: fixture.ruleSet.version },
        headers: { 'Idempotency-Key': `stage3-naive-${runId}-${repetition}` },
        timeoutMs: 300_000,
        expectedStatus: 200,
      });
      const finishedAt = Date.now();
      return { startedAt, finishedAt, durationMs: finishedAt - startedAt, response };
    },
    afterRepetition: async ({ client, fixture, windowStartedAt, windowStoppedAt, windowTaskResult }) => {
      if (!windowTaskResult?.response) throw Error('Naive batch response was not recorded');
      const { response, startedAt, finishedAt, durationMs } = windowTaskResult;
      if (response.total !== fixture.leads.length || response.processed !== fixture.leads.length
        || response.succeeded !== fixture.leads.length || response.failed !== 0) {
        throw Error('Naive batch accounting does not match all fixture leads');
      }
      const persistedQualifications = await verifyPersistedQualifications(client, fixture);
      const leadsPerSecond = durationMs > 0 ? round((response.succeeded / durationMs) * 1000) : null;
      return {
        batch: {
          mode: 'naive-in-process',
          ruleSetVersion: response.ruleSetVersion,
          startedAtOffsetMs: windowStartedAt ? startedAt - windowStartedAt : 0,
          finishedWithinMeasuredWindow: windowStoppedAt ? finishedAt <= windowStoppedAt : false,
          durationMs,
          apiReportedDurationMs: response.durationMs,
          leadsPerSecond,
          accounting: {
            total: response.total,
            processed: response.processed,
            succeeded: response.succeeded,
            failed: response.failed,
            decisions: response.decisions,
          },
        },
        correctness: {
          persistedQualifications,
        },
      };
    },
    finalizeManifest: async ({ reports }) => {
      const baselineReports = await loadLatestBaselineReports();
      return {
        stage3Measured: true,
        summary: summarizeScenarioReports(reports),
        comparison: compareStage3AgainstBaseline(baselineReports, reports),
      };
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argument = process.argv.slice(2);
  if (argument.length !== 1 || !['--check', '--run'].includes(argument[0])) {
    console.error('Usage: node scripts/performance/stage3-naive.js --check|--run');
    process.exitCode = 1;
  } else {
    runNaiveStage3({ mode: argument[0] === '--run' ? 'run' : 'check' }).then((result) => console.log(JSON.stringify(result)), (error) => {
      console.error(error.message.startsWith('Missing explicit isolated settings:') ? error.message
        : 'Stage 3 prerequisite or verification failed; no complete naive measurement is available.');
      process.exitCode = 1;
    });
  }
}
