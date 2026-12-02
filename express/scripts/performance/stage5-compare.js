import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { rootDir } from './runner-helpers.js';
import { baselinePrerequisites } from './stage2-environment.js';
import { runBaseline } from './stage2-baseline.js';
import { runNaiveStage3, summarizeScenarioReports } from './stage3-naive.js';
import { runQueuedStage4 } from './stage4-queue.js';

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

function formatNumber(value, decimals = 2) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(decimals).replace(/\.00$/, '') : '—';
}

export function summarizeFullScenario(scenarioName, reports) {
  if (!Array.isArray(reports) || reports.length === 0) {
    throw Error(`Missing reports for scenario ${scenarioName}`);
  }
  const base = summarizeScenarioReports(reports);
  const workerReports = reports.map((r) => r.batch?.workerMetrics).filter(Boolean);
  const hasWorker = workerReports.length > 0;

  const apiCpuMs = round(median(reports.map((r) => r.metrics?.runtime?.cpuMs)));
  const apiEventLoopP99Ms = round(median(reports.map((r) => r.metrics?.runtime?.eventLoopDelay?.p99Ms)));
  const workerCpuMs = hasWorker ? round(median(workerReports.map((w) => w.runtime?.cpuMs))) : 0;
  const workerRssMiB = hasWorker ? round(median(workerReports.map((w) => (w.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)))) : 0;
  const workerEventLoopP95Ms = hasWorker ? round(median(workerReports.map((w) => w.runtime?.eventLoopDelay?.p95Ms))) : null;
  const queueWaitP95Ms = hasWorker ? round(median(workerReports.map((w) => w.worker?.queueWait?.p95Ms))) : null;
  const taskDurationP95Ms = hasWorker ? round(median(workerReports.map((w) => w.worker?.taskDuration?.p95Ms))) : null;

  const combinedCpuMs = round((apiCpuMs ?? 0) + (workerCpuMs ?? 0));
  const combinedRssMiB = round((base.rssPeakMiB ?? 0) + (workerRssMiB ?? 0));

  return {
    scenario: scenarioName,
    ...base,
    apiCpuMs,
    apiEventLoopP99Ms,
    worker: hasWorker
      ? {
        cpuMs: workerCpuMs,
        rssPeakMiB: workerRssMiB,
        eventLoopDelayP95Ms: workerEventLoopP95Ms,
        queueWaitP95Ms,
        taskDurationP95Ms,
        completedCount: round(median(workerReports.map((w) => w.worker?.outcomes?.completed)), 0),
      }
      : null,
    combinedResources: {
      totalCpuMs: combinedCpuMs,
      totalRssPeakMiB: combinedRssMiB,
    },
    postgresStats: {
      xactCommitMedian: round(median(reports.map((r) => r.databaseStats?.xactCommit)), 0),
      xactRollbackMedian: round(median(reports.map((r) => r.databaseStats?.xactRollback)), 0),
      deadlocksTotal: reports.reduce((sum, r) => sum + (r.databaseStats?.deadlocks ?? 0), 0),
      workerPoolWaitP95Ms: hasWorker ? round(median(workerReports.map((w) => w.database?.poolWait?.p95Ms))) : null,
      workerQueryP95Ms: hasWorker ? round(median(workerReports.map((w) => w.database?.query?.p95Ms))) : null,
    },
    gateway: {
      durationP95Ms: round(median(reports.map((r) => r.metrics?.gateway?.duration?.p95Ms))),
      errorsTotal: reports.reduce((sum, r) => sum + (r.metrics?.gateway?.outcomes?.error ?? 0) + (r.metrics?.gateway?.outcomes?.timeout ?? 0), 0),
    },
    perRun: reports.map((r) => ({
      repetition: r.repetition,
      chatP50Ms: round(r.external?.metrics?.measured_chat_duration?.values?.med),
      chatP95Ms: round(r.external?.metrics?.measured_chat_duration?.values?.['p(95)']),
      chatP99Ms: round(r.external?.metrics?.measured_chat_duration?.values?.['p(99)']),
      chatErrorRate: round(r.external?.metrics?.measured_unexpected_errors?.values?.rate, 4),
      eventLoopP95Ms: round(r.metrics?.runtime?.eventLoopDelay?.p95Ms),
      apiRssMiB: round((r.metrics?.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)),
      workerRssMiB: r.batch?.workerMetrics ? round((r.batch.workerMetrics.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)) : 0,
      batchDurationMs: round(r.batch?.durationMs),
      leadsPerSecond: round(r.batch?.leadsPerSecond),
      finishedWithinMeasuredWindow: r.batch?.finishedWithinMeasuredWindow ?? null,
      persistedQualifications: r.correctness?.persistedQualifications ?? null,
    })),
  };
}

export function buildHonestConclusions({ baseline, naive, queued }) {
  const notes = [];
  if (typeof naive.chatLatencyMs.p95 === 'number' && typeof queued.chatLatencyMs.p95 === 'number') {
    const deltaP95 = round(queued.chatLatencyMs.p95 - naive.chatLatencyMs.p95);
    if (deltaP95 < 0) {
      notes.push(`La latencia p95 del chat bajó ${Math.abs(deltaP95)} ms con cola/worker frente a la versión ingenua (${naive.chatLatencyMs.p95} ms → ${queued.chatLatencyMs.p95} ms).`);
    } else if (deltaP95 > 0) {
      notes.push(`En estas corridas, la latencia p95 del chat no mejoró frente a la versión ingenua (+${deltaP95} ms: ${naive.chatLatencyMs.p95} ms → ${queued.chatLatencyMs.p95} ms); el cambio beneficia principalmente la separación de fallos y recuperación.`);
    } else {
      notes.push(`La latencia p95 del chat resultó equivalente entre ingenua y cola (${queued.chatLatencyMs.p95} ms).`);
    }
  }
  if (typeof baseline.chatLatencyMs.p95 === 'number' && typeof queued.chatLatencyMs.p95 === 'number') {
    const deltaVsBase = round(queued.chatLatencyMs.p95 - baseline.chatLatencyMs.p95);
    notes.push(`Respecto de la referencia sin lote (${baseline.chatLatencyMs.p95} ms p95), el desvío con cola fue ${deltaVsBase >= 0 ? '+' : ''}${deltaVsBase} ms.`);
  }
  if (typeof naive.batchDurationMs === 'number' && typeof queued.batchDurationMs === 'number') {
    const deltaBatch = round(queued.batchDurationMs - naive.batchDurationMs);
    notes.push(`Duración del lote de 2.000 leads: ingenua ${naive.batchDurationMs} ms (${naive.batchLeadsPerSecond} leads/s) vs. cola/worker ${queued.batchDurationMs} ms (${queued.batchLeadsPerSecond} leads/s; diferencia ${deltaBatch >= 0 ? '+' : ''}${deltaBatch} ms).`);
  }
  if (typeof naive.combinedResources.totalRssPeakMiB === 'number' && typeof queued.combinedResources.totalRssPeakMiB === 'number') {
    const deltaRss = round(queued.combinedResources.totalRssPeakMiB - naive.combinedResources.totalRssPeakMiB);
    notes.push(`Costo combinado API + Worker: ${queued.combinedResources.totalRssPeakMiB} MiB RSS (${deltaRss >= 0 ? '+' : ''}${deltaRss} MiB respecto de API ingenua por sostener el proceso separado del worker).`);
  }
  return notes;
}

export function compareThreeScenarios({ baselineReports, naiveReports, queuedReports }) {
  const baseline = summarizeFullScenario('baseline', baselineReports);
  const naive = summarizeFullScenario('naive', naiveReports);
  const queued = summarizeFullScenario('queued', queuedReports);
  const diff = (a, b) => (typeof a === 'number' && typeof b === 'number' ? round(b - a, 4) : null);

  return {
    baseline,
    naive,
    queued,
    deltas: {
      naiveVsBaseline: {
        chatP95Ms: diff(baseline.chatLatencyMs.p95, naive.chatLatencyMs.p95),
        eventLoopP95Ms: diff(baseline.eventLoopDelayP95Ms, naive.eventLoopDelayP95Ms),
        totalRssMiB: diff(baseline.combinedResources.totalRssPeakMiB, naive.combinedResources.totalRssPeakMiB),
      },
      queuedVsNaive: {
        chatP95Ms: diff(naive.chatLatencyMs.p95, queued.chatLatencyMs.p95),
        eventLoopP95Ms: diff(naive.eventLoopDelayP95Ms, queued.eventLoopDelayP95Ms),
        batchDurationMs: diff(naive.batchDurationMs, queued.batchDurationMs),
        leadsPerSecond: diff(naive.batchLeadsPerSecond, queued.batchLeadsPerSecond),
        totalCpuMs: diff(naive.combinedResources.totalCpuMs, queued.combinedResources.totalCpuMs),
        totalRssMiB: diff(naive.combinedResources.totalRssPeakMiB, queued.combinedResources.totalRssPeakMiB),
      },
    },
    conclusions: buildHonestConclusions({ baseline, naive, queued }),
  };
}

export function renderMeasurementsMarkdown(comparison, { commit = 'HEAD', environment = {} } = {}) {
  const rows = [
    ['Sin lote (referencia)', comparison.baseline],
    ['Inicial (ingenua en API)', comparison.naive],
    ['Optimizada (cola + worker)', comparison.queued],
  ];

  const mainTable = rows.map(([label, s]) =>
    `| ${label} | ${formatNumber(s.chatLatencyMs.p50)} / ${formatNumber(s.chatLatencyMs.p95)} / ${formatNumber(s.chatLatencyMs.p99)} | ${formatNumber(s.requestsPerSecond)} | ${formatNumber(s.eventLoopDelayP95Ms)} | ${formatNumber(s.rssPeakMiB)} (${formatNumber(s.combinedResources.totalRssPeakMiB)} total API+Worker) |`
  ).join('\n');

  const batchTable = [
    ['Inicial (ingenua en API)', comparison.naive],
    ['Optimizada (cola + worker)', comparison.queued],
  ].map(([label, s]) =>
    `| ${label} | ${formatNumber(s.batchDurationMs, 0)} ms | ${formatNumber(s.batchLeadsPerSecond)} | ${formatNumber(s.combinedResources.totalCpuMs, 0)} ms | ${formatNumber(s.postgresPoolWaitP95Ms)} / ${formatNumber(s.postgresQueryP95Ms)} ms | ${s.postgresStats.deadlocksTotal} | ${formatNumber(s.gateway.durationP95Ms)} ms (${s.gateway.errorsTotal} err) |`
  ).join('\n');

  const conclusionLines = comparison.conclusions.map((line) => `- ${line}`).join('\n');

  return `# Mediciones de la tarea pesada

- **Hipótesis:** separar la recalificación masiva de 2.000 leads en una cola persistente en PostgreSQL con worker independiente (\`FOR UPDATE SKIP LOCKED\`, concurrencia acotada y reintentos) reduce la contención sobre el event loop y la latencia del chat respecto del procesamiento ingenuo en el proceso de la API, a costa de un proceso adicional de Node.js.
- **Entorno, datos y carga:** commit \`${commit}\`, ${environment.node ?? process.version} (${environment.platform ?? process.platform}/${environment.arch ?? process.arch}), \`2.000\` leads sintéticos deterministas (\`stage1-experiment.js\`), regla \`v1\`, gateway controlado de \`100 ms\` (\`0\` llamadas pagas), protocolo \`10 s\` calentamiento + \`60 s\` medidos a \`0,5\` turnos/s (\`3\` repeticiones por escenario, restaurando la base aislada antes de cada corrida).
- **Comandos para reproducir:**
  \`\`\`powershell
  node scripts/performance/stage5-compare.js --run
  \`\`\`

## Comparación principal (chat y API, mediana de 3 repeticiones)

| Versión | Latencia chat p50 / p95 / p99 (ms) | Solicitudes/s | Retraso del event loop p95 (ms) | Memoria RSS pico (MiB) |
| --- | --- | --- | --- | --- |
${mainTable}

## Trabajo masivo, recursos combinados, PostgreSQL y gateway

| Versión | Duración del lote | Leads/s | CPU total API+Worker | Postgres wait / query p95 | Deadlocks | Gateway p95 (errores) |
| --- | --- | --- | --- | --- | --- | --- |
${batchTable}

## Limitaciones

- Hardware local de desarrollo ejecutando API, worker, PostgreSQL y generador \`k6\` en la misma máquina.
- El proveedor de IA usa el adaptador controlado de \`100 ms\` para evitar costos monetarios y variabilidad externa de red.
- Decisión de arquitectura documentada en [ADR-007](adr/ADR-007-cola-recalificacion.md).

## Conclusiones

${conclusionLines}
`;
}

async function readLatestManifestReports(prefix, flag, measurementsDir = join(rootDir, 'docs', 'measurements')) {
  let entries;
  try { entries = await readdir(measurementsDir, { withFileTypes: true }); }
  catch { entries = []; }
  const dirs = entries.filter((entry) => entry.isDirectory() && entry.name.startsWith(`${prefix}-`)).map((entry) => entry.name).sort().reverse();
  for (const name of dirs) {
    const dir = join(measurementsDir, name);
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      if (!manifest[flag] || !Array.isArray(manifest.runs) || manifest.runs.length === 0) continue;
      return {
        manifest,
        reports: await Promise.all(manifest.runs.map(async (run) => JSON.parse(await readFile(join(dir, `run-${run.repetition}.json`), 'utf8')))),
      };
    } catch { /* intentar siguiente directorio */ }
  }
  throw Error(`No complete ${prefix} measurement set found`);
}

export async function runComparison({ env = process.env, mode = 'check' } = {}) {
  if (!['check', 'run', 'render'].includes(mode)) throw Error('Unsupported comparison mode');
  if (mode === 'check') {
    const prerequisites = await baselinePrerequisites({ env });
    return { ready: true, prerequisites, measured: false };
  }
  if (mode === 'run') {
    await runBaseline({ env, mode: 'run' });
    await runNaiveStage3({ env, mode: 'run' });
    await runQueuedStage4({ env, mode: 'run' });
  }

  const [baseSet, naiveSet, queuedSet] = await Promise.all([
    readLatestManifestReports('baseline', 'stage2Measured'),
    readLatestManifestReports('naive', 'stage3Measured'),
    readLatestManifestReports('queued', 'stage4Measured'),
  ]);

  const comparison = compareThreeScenarios({
    baselineReports: baseSet.reports,
    naiveReports: naiveSet.reports,
    queuedReports: queuedSet.reports,
  });

  const runId = `${Date.now()}-${randomUUID()}`;
  const outDir = join(rootDir, 'docs', 'measurements', `compare-${runId}`);
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'comparison.json'), `${JSON.stringify(comparison, null, 2)}\n`);

  const firstRun = queuedSet.reports[0] ?? {};
  const markdown = renderMeasurementsMarkdown(comparison, {
    commit: firstRun.commit ?? 'HEAD',
    environment: firstRun.environment ?? {},
  });
  await writeFile(join(rootDir, 'docs', 'mediciones.md'), markdown);
  return { compared: true, outDir: `docs/measurements/compare-${runId}`, comparison };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = process.argv.slice(2);
  if (arg.length !== 1 || !['--check', '--run', '--render'].includes(arg[0])) {
    console.error('Usage: node scripts/performance/stage5-compare.js --check|--run|--render');
    process.exitCode = 1;
  } else {
    const mode = arg[0].slice(2);
    runComparison({ mode }).then((result) => console.log(JSON.stringify(result)), (error) => {
      console.error(error.message.startsWith('Missing explicit isolated settings:') ? error.message
        : error.message.startsWith('No complete ') ? error.message
          : 'Stage 5 prerequisite or comparison failed; no fabricated measurements written.');
      process.exitCode = 1;
    });
  }
}
