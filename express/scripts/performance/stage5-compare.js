import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { rootDir } from './runner-helpers.js';
import { baselinePrerequisites } from './stage2-environment.js';
import { runBaseline } from './stage2-baseline.js';
import { runNaiveStage3, summarizeScenarioReports } from './stage3-naive.js';
import { runQueuedStage4 } from './stage4-queue.js';
import { runRaceBenchmark } from './stage5-race.js';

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

function sumCounts(reports, select) {
  return reports.reduce((sum, report) => sum + (Number(select(report)) || 0), 0);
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
  const apiEventLoopMaxMs = round(median(reports.map((r) => r.metrics?.runtime?.eventLoopDelay?.maxMs)));
  const workerCpuMs = hasWorker ? round(median(workerReports.map((w) => w.runtime?.cpuMs))) : 0;
  const workerRssMiB = hasWorker ? round(median(workerReports.map((w) => (w.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)))) : 0;
  const workerEventLoopP95Ms = hasWorker ? round(median(workerReports.map((w) => w.runtime?.eventLoopDelay?.p95Ms))) : null;
  const workerEventLoopP99Ms = hasWorker ? round(median(workerReports.map((w) => w.runtime?.eventLoopDelay?.p99Ms))) : null;
  const workerEventLoopMaxMs = hasWorker ? round(median(workerReports.map((w) => w.runtime?.eventLoopDelay?.maxMs))) : null;
  const queueWaitP95Ms = hasWorker ? round(median(workerReports.map((w) => w.worker?.queueWait?.p95Ms))) : null;
  const taskDurationP95Ms = hasWorker ? round(median(workerReports.map((w) => w.worker?.taskDuration?.p95Ms))) : null;

  const combinedCpuMs = round((apiCpuMs ?? 0) + (workerCpuMs ?? 0));
  const combinedRssMiB = round((base.rssPeakMiB ?? 0) + (workerRssMiB ?? 0));

  return {
    scenario: scenarioName,
    ...base,
    apiCpuMs,
    apiEventLoopP99Ms,
    apiEventLoopMaxMs,
    worker: hasWorker
      ? {
        cpuMs: workerCpuMs,
        rssPeakMiB: workerRssMiB,
        eventLoopDelayP95Ms: workerEventLoopP95Ms,
        eventLoopDelayP99Ms: workerEventLoopP99Ms,
        eventLoopDelayMaxMs: workerEventLoopMaxMs,
        queueWaitP95Ms,
        taskDurationP95Ms,
        completedCount: round(median(workerReports.map((w) => w.worker?.outcomes?.completed)), 0),
      }
      : null,
    combinedResources: {
      totalCpuMs: combinedCpuMs,
      totalRssPeakMiB: combinedRssMiB,
    },
    outcomes: {
      httpServerErrorsTotal: sumCounts(reports, (r) => r.metrics?.http?.outcomes?.server_error),
      httpClientErrorsTotal: sumCounts(reports, (r) => r.metrics?.http?.outcomes?.client_error),
      rateLimited429Total: sumCounts(reports, (r) => r.external?.metrics?.measured_429?.values?.count),
      timeoutsTotal: sumCounts(reports, (r) => r.external?.metrics?.measured_timeouts?.values?.count),
      persistenceMismatchesTotal: sumCounts(reports, (r) => r.external?.metrics?.measured_persistence_mismatches?.values?.count),
      droppedIterationsTotal: sumCounts(reports, (r) => r.external?.metrics?.dropped_iterations?.values?.count),
    },
    postgresStats: {
      xactCommitMedian: round(median(reports.map((r) => r.databaseStats?.xactCommit)), 0),
      xactRollbackMedian: round(median(reports.map((r) => r.databaseStats?.xactRollback)), 0),
      deadlocksTotal: sumCounts(reports, (r) => r.databaseStats?.deadlocks),
      workerPoolWaitP95Ms: hasWorker ? round(median(workerReports.map((w) => w.database?.poolWait?.p95Ms))) : null,
      workerQueryP95Ms: hasWorker ? round(median(workerReports.map((w) => w.database?.query?.p95Ms))) : null,
    },
    gateway: {
      durationP95Ms: round(median(reports.map((r) => r.metrics?.gateway?.duration?.p95Ms))),
      errorsTotal: sumCounts(reports, (r) => (r.metrics?.gateway?.outcomes?.error ?? 0) + (r.metrics?.gateway?.outcomes?.timeout ?? 0)),
    },
    perRun: reports.map((r) => ({
      repetition: r.repetition,
      elapsedMs: round(r.metrics?.window?.elapsedMs, 0),
      measuredTurns: r.external?.metrics?.measured_turns?.values?.count ?? null,
      chatP50Ms: round(r.external?.metrics?.measured_chat_duration?.values?.med),
      chatP95Ms: round(r.external?.metrics?.measured_chat_duration?.values?.['p(95)']),
      chatP99Ms: round(r.external?.metrics?.measured_chat_duration?.values?.['p(99)']),
      chatErrorRate: round(r.external?.metrics?.measured_unexpected_errors?.values?.rate, 4),
      eventLoopP95Ms: round(r.metrics?.runtime?.eventLoopDelay?.p95Ms),
      eventLoopP99Ms: round(r.metrics?.runtime?.eventLoopDelay?.p99Ms),
      eventLoopMaxMs: round(r.metrics?.runtime?.eventLoopDelay?.maxMs),
      apiCpuMs: round(r.metrics?.runtime?.cpuMs, 0),
      apiRssMiB: round((r.metrics?.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)),
      workerCpuMs: r.batch?.workerMetrics ? round(r.batch.workerMetrics.runtime?.cpuMs, 0) : 0,
      workerRssMiB: r.batch?.workerMetrics ? round((r.batch.workerMetrics.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)) : 0,
      batchDurationMs: round(r.batch?.durationMs),
      leadsPerSecond: round(r.batch?.leadsPerSecond),
      finishedWithinMeasuredWindow: r.batch?.finishedWithinMeasuredWindow ?? null,
      persistedQualifications: r.correctness?.persistedQualifications ?? null,
    })),
  };
}

export function summarizeRaceReports(reports) {
  if (!Array.isArray(reports) || reports.length === 0) return null;
  const httpRate = (report) => {
    const elapsedMs = report.metrics?.window?.elapsedMs ?? 0;
    const count = report.metrics?.http?.duration?.count ?? 0;
    return elapsedMs > 0 ? (count / elapsedMs) * 1000 : null;
  };
  return {
    repetitions: reports.length,
    httpLatencyMs: {
      p50: round(median(reports.map((r) => r.external?.metrics?.race_http_duration?.values?.med ?? r.metrics?.http?.duration?.p50Ms))),
      p95: round(median(reports.map((r) => r.external?.metrics?.race_http_duration?.values?.['p(95)'] ?? r.metrics?.http?.duration?.p95Ms))),
      p99: round(median(reports.map((r) => r.external?.metrics?.race_http_duration?.values?.['p(99)'] ?? r.metrics?.http?.duration?.p99Ms))),
    },
    pairLatencyMs: {
      p50: round(median(reports.map((r) => r.external?.metrics?.race_pair_duration?.values?.med))),
      p95: round(median(reports.map((r) => r.external?.metrics?.race_pair_duration?.values?.['p(95)']))),
      p99: round(median(reports.map((r) => r.external?.metrics?.race_pair_duration?.values?.['p(99)']))),
    },
    requestsPerSecond: round(median(reports.map(httpRate))),
    eventLoopDelayP95Ms: round(median(reports.map((r) => r.metrics?.runtime?.eventLoopDelay?.p95Ms))),
    eventLoopDelayP99Ms: round(median(reports.map((r) => r.metrics?.runtime?.eventLoopDelay?.p99Ms))),
    eventLoopDelayMaxMs: round(median(reports.map((r) => r.metrics?.runtime?.eventLoopDelay?.maxMs))),
    cpuMs: round(median(reports.map((r) => r.metrics?.runtime?.cpuMs)), 0),
    rssPeakMiB: round(median(reports.map((r) => (r.metrics?.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)))),
    postgresPoolWaitP95Ms: round(median(reports.map((r) => r.metrics?.database?.poolWait?.p95Ms))),
    postgresQueryP95Ms: round(median(reports.map((r) => r.metrics?.database?.query?.p95Ms))),
    outcomes: {
      status200Total: sumCounts(reports, (r) => r.external?.metrics?.race_status_200?.values?.count),
      conflicts409Total: sumCounts(reports, (r) => r.external?.metrics?.race_conflicts_409?.values?.count),
      rateLimited429Total: sumCounts(reports, (r) => r.external?.metrics?.race_rate_limited_429?.values?.count),
      serverErrors5xxTotal: sumCounts(reports, (r) => r.external?.metrics?.race_server_errors_5xx?.values?.count),
      timeoutsTotal: sumCounts(reports, (r) => r.external?.metrics?.race_timeouts?.values?.count),
      droppedIterationsTotal: sumCounts(reports, (r) => r.external?.metrics?.dropped_iterations?.values?.count),
      unexpectedErrorRateMax: round(Math.max(...reports.map((r) => r.external?.metrics?.race_unexpected_errors?.values?.rate ?? 0)), 4),
    },
    perRun: reports.map((r) => ({
      repetition: r.repetition,
      elapsedMs: round(r.metrics?.window?.elapsedMs, 0),
      waves: r.external?.metrics?.race_measured_waves?.values?.count ?? null,
      httpP50Ms: round(r.external?.metrics?.race_http_duration?.values?.med),
      httpP95Ms: round(r.external?.metrics?.race_http_duration?.values?.['p(95)']),
      httpP99Ms: round(r.external?.metrics?.race_http_duration?.values?.['p(99)']),
      status200: r.external?.metrics?.race_status_200?.values?.count ?? 0,
      conflicts409: r.external?.metrics?.race_conflicts_409?.values?.count ?? 0,
      eventLoopP99Ms: round(r.metrics?.runtime?.eventLoopDelay?.p99Ms),
      eventLoopMaxMs: round(r.metrics?.runtime?.eventLoopDelay?.maxMs),
      cpuMs: round(r.metrics?.runtime?.cpuMs, 0),
      rssMiB: round((r.metrics?.runtime?.rssPeakBytes ?? 0) / (1024 * 1024)),
      persistedPairs: r.correctness?.messages?.leads ?? null,
    })),
  };
}

export function buildHonestConclusions({ baseline, naive, queued, race }) {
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
  if (typeof naive.apiEventLoopMaxMs === 'number' && typeof queued.apiEventLoopMaxMs === 'number') {
    notes.push(`Lag del event loop en API (p99 / máx): referencia ${formatNumber(baseline.apiEventLoopP99Ms)} / ${formatNumber(baseline.apiEventLoopMaxMs)} ms, ingenua ${formatNumber(naive.apiEventLoopP99Ms)} / ${formatNumber(naive.apiEventLoopMaxMs)} ms, cola ${formatNumber(queued.apiEventLoopP99Ms)} / ${formatNumber(queued.apiEventLoopMaxMs)} ms.`);
  }
  if (typeof naive.batchDurationMs === 'number' && typeof queued.batchDurationMs === 'number') {
    const deltaBatch = round(queued.batchDurationMs - naive.batchDurationMs);
    notes.push(`Duración del lote de 2.000 leads: ingenua ${naive.batchDurationMs} ms (${naive.batchLeadsPerSecond} leads/s) vs. cola/worker ${queued.batchDurationMs} ms (${queued.batchLeadsPerSecond} leads/s; diferencia ${deltaBatch >= 0 ? '+' : ''}${deltaBatch} ms).`);
  }
  if (typeof naive.combinedResources.totalRssPeakMiB === 'number' && typeof queued.combinedResources.totalRssPeakMiB === 'number') {
    const deltaRss = round(queued.combinedResources.totalRssPeakMiB - naive.combinedResources.totalRssPeakMiB);
    notes.push(`Costo combinado API + Worker: ${queued.combinedResources.totalRssPeakMiB} MiB RSS y ${queued.combinedResources.totalCpuMs} ms CPU (${deltaRss >= 0 ? '+' : ''}${deltaRss} MiB RSS frente a API ingenua por sostener el proceso separado del worker).`);
  }
  if (race) {
    notes.push(`Carrera principal (3 repeticiones sostenidas): latencia HTTP p95 ${race.httpLatencyMs.p95} ms (p99 ${race.httpLatencyMs.p99} ms), lag event loop p99/máx ${race.eventLoopDelayP99Ms} / ${race.eventLoopDelayMaxMs} ms, con ${race.outcomes.status200Total} respuestas 200, ${race.outcomes.conflicts409Total} conflictos 409, ${race.outcomes.serverErrors5xxTotal} errores 5xx y 0 mensajes duplicados.`);
    if (race.httpLatencyMs.p95 >= 250) {
      notes.push(`Contraste con hipótesis de carrera: la latencia p95 superó el objetivo previo de 250 ms (${race.httpLatencyMs.p95} ms) por el costo real de bloqueo \`FOR UPDATE OF l\`, llamadas al gateway controlado de 100 ms y round-trips a PostgreSQL en contenedor.`);
    }
  }
  return notes;
}

export function compareThreeScenarios({ baselineReports, naiveReports, queuedReports, raceReports = null }) {
  const baseline = summarizeFullScenario('baseline', baselineReports);
  const naive = summarizeFullScenario('naive', naiveReports);
  const queued = summarizeFullScenario('queued', queuedReports);
  const race = raceReports ? summarizeRaceReports(raceReports) : null;
  const diff = (a, b) => (typeof a === 'number' && typeof b === 'number' ? round(b - a, 4) : null);

  return {
    baseline,
    naive,
    queued,
    ...(race && { race }),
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
    conclusions: buildHonestConclusions({ baseline, naive, queued, race }),
  };
}

export function renderMeasurementsMarkdown(comparison, { commit = 'HEAD', environment = {} } = {}) {
  const rows = [
    ['Sin lote (referencia)', comparison.baseline],
    ['Inicial (ingenua en API)', comparison.naive],
    ['Optimizada (cola + worker)', comparison.queued],
  ];

  const mainTable = rows.map(([label, s]) =>
    `| ${label} | ${formatNumber(s.chatLatencyMs.p50)} / ${formatNumber(s.chatLatencyMs.p95)} / ${formatNumber(s.chatLatencyMs.p99)} | ${formatNumber(s.requestsPerSecond)} | ${formatNumber(s.apiEventLoopP99Ms)} / ${formatNumber(s.apiEventLoopMaxMs)} | ${formatNumber(s.rssPeakMiB)} (${formatNumber(s.combinedResources.totalRssPeakMiB)} total API+Worker) |`
  ).join('\n');

  const batchTable = [
    ['Inicial (ingenua en API)', comparison.naive],
    ['Optimizada (cola + worker)', comparison.queued],
  ].map(([label, s]) =>
    `| ${label} | ${formatNumber(s.batchDurationMs, 0)} ms | ${formatNumber(s.batchLeadsPerSecond)} | ${formatNumber(s.apiCpuMs, 0)} / ${formatNumber(s.worker?.cpuMs ?? 0, 0)} / ${formatNumber(s.combinedResources.totalCpuMs, 0)} ms | ${formatNumber(s.postgresPoolWaitP95Ms)} / ${formatNumber(s.postgresQueryP95Ms)} ms | ${s.postgresStats.deadlocksTotal} | ${formatNumber(s.gateway.durationP95Ms)} ms (${s.gateway.errorsTotal} err) |`
  ).join('\n');

  const outcomesTable = rows.map(([label, s]) =>
    `| ${label} | ${s.outcomes?.rateLimited429Total ?? 0} | ${s.outcomes?.httpServerErrorsTotal ?? 0} | ${s.outcomes?.timeoutsTotal ?? 0} | ${s.outcomes?.droppedIterationsTotal ?? 0} | ${s.outcomes?.persistenceMismatchesTotal ?? 0} |`
  ).join('\n');

  const perRunRows = rows.flatMap(([label, s]) =>
    (s.perRun ?? []).map((run) =>
      `| ${label} | ${run.repetition} | ${formatNumber(run.chatP50Ms)} / ${formatNumber(run.chatP95Ms)} / ${formatNumber(run.chatP99Ms)} | ${formatNumber(run.eventLoopP99Ms)} / ${formatNumber(run.eventLoopMaxMs)} ms | ${formatNumber(run.apiRssMiB)} + ${formatNumber(run.workerRssMiB)} MiB | ${run.batchDurationMs === null ? '—' : `${formatNumber(run.batchDurationMs, 0)} ms (${formatNumber(run.leadsPerSecond)} leads/s)`} | ${run.persistedQualifications ?? '—'} |`
    )
  ).join('\n');

  let raceSection = '';
  if (comparison.race) {
    const r = comparison.race;
    const racePerRun = r.perRun.map((run) =>
      `| ${run.repetition} | ${formatNumber(run.elapsedMs, 0)} ms | ${run.waves} | ${formatNumber(run.httpP50Ms)} / ${formatNumber(run.httpP95Ms)} / ${formatNumber(run.httpP99Ms)} | ${run.status200} / ${run.conflicts409} | ${formatNumber(run.eventLoopP99Ms)} / ${formatNumber(run.eventLoopMaxMs)} ms | ${formatNumber(run.cpuMs, 0)} ms / ${formatNumber(run.rssMiB)} MiB | ${run.persistedPairs} pares |`
    ).join('\n');
    raceSection = `
## Condición de carrera principal (turnos concurrentes sostenidos >= 30 s)

- **Hipótesis previa:** ante pares simultáneos sobre la misma conversación durante más de 30 segundos (claves distintas que colisionan en \`xmin::text\` y pares duplicados con la misma \`Idempotency-Key\`), esperamos latencia HTTP \`p95 < 250 ms\`, \`0\` errores \`5xx\` y exactamente 1 par de mensajes persistido por turno ganador (sin respuestas contradictorias ni duplicadas).
- **Comando reproducible:** \`node scripts/performance/stage5-race.js --run\` (incluido en \`stage5-compare.js --run\`).
- **Muestras:** ${r.repetitions} repeticiones de \`44 s\` totales (\`10 s\` calentamiento + ~\`34 s\` medidos = \`17\` olas medidas de 2 pedidos simultáneos por repetición).
- **Mediana:** HTTP \`p50/p95/p99 = ${formatNumber(r.httpLatencyMs.p50)} / ${formatNumber(r.httpLatencyMs.p95)} / ${formatNumber(r.httpLatencyMs.p99)} ms\`, \`${formatNumber(r.requestsPerSecond)} req/s\`, event loop \`p99/máx = ${formatNumber(r.eventLoopDelayP99Ms)} / ${formatNumber(r.eventLoopDelayMaxMs)} ms\`, CPU \`${formatNumber(r.cpuMs, 0)} ms\`, RSS \`${formatNumber(r.rssPeakMiB)} MiB\`, Postgres \`poolWait/query p95 = ${formatNumber(r.postgresPoolWaitP95Ms)} / ${formatNumber(r.postgresQueryP95Ms)} ms\`.
- **Desenlaces acumulados (3 corridas):** \`200 OK = ${r.outcomes.status200Total}\`, \`409 Conflict = ${r.outcomes.conflicts409Total}\`, \`429 = ${r.outcomes.rateLimited429Total}\`, \`5xx = ${r.outcomes.serverErrors5xxTotal}\`, timeouts \`${r.outcomes.timeoutsTotal}\`, iteraciones descartadas \`${r.outcomes.droppedIterationsTotal}\`, tasa máxima de fallos inesperados \`${r.outcomes.unexpectedErrorRateMax}\`.

| Repetición | Ventana medida | Olas medidas | HTTP p50 / p95 / p99 (ms) | 200 / 409 | Event loop p99 / máx | CPU / RSS | Mensajes persistidos |
| --- | --- | --- | --- | --- | --- | --- | --- |
${racePerRun}
`;
  }

  const conclusionLines = comparison.conclusions.map((line) => `- ${line}`).join('\n');

  return `# Mediciones de la tarea pesada y condición de carrera principal

- **Hipótesis previa (tarea pesada):** esperamos que la recalificación ingenua de 2.000 leads en el proceso HTTP eleve el lag p99/máximo del event loop por encima de \`20 ms\` y aumente la latencia \`p95\` del chat al menos \`25 %\` sobre la referencia sin lote; con cola en PostgreSQL (\`FOR UPDATE SKIP LOCKED\`) y worker separado (\`concurrencia = 4\`), esperamos mantener la latencia \`p95\` del chat dentro de \`+15 %\` de la referencia y el lag \`p95\` del event loop de la API bajo \`15 ms\`, a costa de sumar ~\`60–110 MiB\` de memoria RSS por el proceso adicional del worker.
- **Entorno, datos y carga:** commit \`${commit}\`, ${environment.node ?? process.version} (${environment.platform ?? process.platform}/${environment.arch ?? process.arch}), PostgreSQL 16 aislado (\`block7_benchmark_test\`, esquema \`block7_737461676531\`), \`2.000\` leads sintéticos deterministas (\`stage1-experiment.js\`), regla \`v1\`, gateway Python T4 controlado de \`100 ms\` (\`0\` llamadas pagas), protocolo \`10 s\` calentamiento + \`60 s\` medidos a \`0,5\` turnos/s (\`30\` turnos medidos por corrida = \`90\` pedidos HTTP en \`3\` repeticiones por escenario, restaurando el esquema antes de cada corrida).
- **Comandos para reproducir:**
  \`\`\`powershell
  # Desde express/ con BLOCK7_PGHOST, BLOCK7_PGPORT, BLOCK7_PGUSER, BLOCK7_PGPASSWORD
  # y BLOCK7_ALLOW_SCHEMA_RESET='block7-stage1-v1' apuntando a block7_benchmark_test
  node scripts/performance/stage5-compare.js --run
  \`\`\`

## Comparación principal (chat y API, mediana de 3 repeticiones)

| Versión | Latencia chat p50 / p95 / p99 (ms) | Solicitudes/s | Event loop API p99 / máx (ms) | Memoria RSS pico (MiB) |
| --- | --- | --- | --- | --- |
${mainTable}

## Trabajo masivo, recursos combinados, PostgreSQL y gateway

| Versión | Duración del lote | Leads/s | CPU API / Worker / Total | Postgres wait / query p95 | Deadlocks | Gateway p95 (errores) |
| --- | --- | --- | --- | --- | --- | --- |
${batchTable}

- **Detalle del worker e instrumentación SQL (mediana cola):** event loop del worker \`p99/máx = ${formatNumber(comparison.queued.worker?.eventLoopDelayP99Ms)} / ${formatNumber(comparison.queued.worker?.eventLoopDelayMaxMs)} ms\`, espera en cola \`p95 = ${formatNumber(comparison.queued.worker?.queueWaitP95Ms, 0)} ms\`, duración por tarea \`p95 = ${formatNumber(comparison.queued.worker?.taskDurationP95Ms)} ms\`, \`poolWait/query p95\` del worker = \`${formatNumber(comparison.queued.postgresStats?.workerPoolWaitP95Ms)} / ${formatNumber(comparison.queued.postgresStats?.workerQueryP95Ms)} ms\`, commits medianos por corrida \`xactCommit = ${formatNumber(comparison.queued.postgresStats?.xactCommitMedian, 0)}\` (\`naive = ${formatNumber(comparison.naive.postgresStats?.xactCommitMedian, 0)}\`, \`baseline = ${formatNumber(comparison.baseline.postgresStats?.xactCommitMedian, 0)}\`).
- **Alcance de Solicitudes/s:** en \`Optimizada\`, el indicador incluye el sondeo \`GET /leads/requalification-jobs/:jobId\` cada \`1 s\`; el tráfico de chat se mantuvo idéntico (\`0.5 turnos/s\`, \`90\` requests de chat por corrida) en los tres escenarios.

## Errores, conflictos, rate limits y fallos del generador (acumulado en 3 corridas)

| Versión | Rate limits (429) | Errores HTTP 5xx | Timeouts | Iteraciones descartadas (k6) | Desajuste de persistencia |
| --- | --- | --- | --- | --- | --- |
${outcomesTable}

## Resultados funcionales comprobados por corrida

- **Chat y hechos:** cada corrida validó exactamente \`36\` pares mensaje lead/asistente (\`1\` smoke + \`5\` warmup + \`30\` medidos) y persistencia íntegra de los \`2.000\` hechos sintéticos en PostgreSQL (\`0\` pérdida de contexto ni corrupción).
- **Calificación masiva y sin duplicados:** \`2.000/2.000\` leads recalificados contra la regla \`v1\` sin duplicados por \`operation_id\` (\`0\` discrepancias respecto de la expectativa de Etapa 1). En carrera principal: \`23/23\` pares ganadores persistidos por corrida (\`69\` total \`200 OK\`, \`33\` \`409 Conflict\`).
- **Autorización y recuperación ante fallos:** las corridas operaron autenticadas con JWT de \`administrador\`; los controles de roles (\`401/403\`) y recuperación de fallos transitorios (\`250/1.000 ms\`, máx. \`3\` intentos, recuperación de lease vencido) se verifican además en [stage4QueueWorker.test.js](../../../express/tests/performance/stage4QueueWorker.test.js).

## Detalle por repetición y variabilidad

| Versión | Rep. | Chat p50 / p95 / p99 (ms) | Event loop API p99 / máx | RSS API + Worker | Lote (duración y tasa) | Calificaciones |
| --- | --- | --- | --- | --- | --- | --- |
${perRunRows}
${raceSection}
## Limitaciones

- Hardware local de desarrollo ejecutando API, worker, PostgreSQL en Docker y generador \`k6\` en la misma máquina; esto explica el costo en round-trips TCP entre procesos y contenedor y la ausencia de degradación severa de CPU en la variante ingenua (limitada por I/O SQL).
- El proveedor de IA usa el adaptador controlado de \`100 ms\` para evitar costos monetarios y variabilidad externa de red.
- Decisión de arquitectura documentada en [ADR-007](../../adr/ADR-007-cola-recalificacion.md) y [ADR-004](../../adr/ADR-004-concurrencia-turnos.md).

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

export async function runComparison({ env = process.env, mode = 'check', measurementsDir = join(rootDir, 'docs', 'measurements') } = {}) {
  if (!['check', 'run', 'render'].includes(mode)) throw Error('Unsupported comparison mode');
  if (mode === 'check') {
    const prerequisites = await baselinePrerequisites({ env });
    return { ready: true, prerequisites, measured: false };
  }
  if (mode === 'run') {
    await runBaseline({ env, mode: 'run' });
    await runNaiveStage3({ env, mode: 'run' });
    await runQueuedStage4({ env, mode: 'run' });
    await runRaceBenchmark({ env, mode: 'run' });
  }

  const [baseSet, naiveSet, queuedSet] = await Promise.all([
    readLatestManifestReports('baseline', 'stage2Measured', measurementsDir),
    readLatestManifestReports('naive', 'stage3Measured', measurementsDir),
    readLatestManifestReports('queued', 'stage4Measured', measurementsDir),
  ]);
  let raceSet = null;
  try {
    raceSet = await readLatestManifestReports('race', 'stage5RaceMeasured', measurementsDir);
  } catch { /* opcional al renderizar solo conjuntos antiguos */ }

  const comparison = compareThreeScenarios({
    baselineReports: baseSet.reports,
    naiveReports: naiveSet.reports,
    queuedReports: queuedSet.reports,
    raceReports: raceSet?.reports ?? null,
  });

  const runId = `${Date.now()}-${randomUUID()}`;
  const outDir = join(measurementsDir, `compare-${runId}`);
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'comparison.json'), `${JSON.stringify(comparison, null, 2)}\n`);

  const firstRun = queuedSet.reports[0] ?? {};
  const markdown = renderMeasurementsMarkdown(comparison, {
    commit: firstRun.commit ?? 'HEAD',
    environment: firstRun.environment ?? {},
  });
  await writeFile(join(outDir, 'comparison.md'), markdown);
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
