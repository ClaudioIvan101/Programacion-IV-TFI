import { parseWorkerConfig } from '../../src/config/worker.js';
import { validateT4Completion } from '../../src/validators/t4Completion.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/app.js';
import { createMemoryLeadRepositories } from '../../src/infra/memoria/leadRepositories.js';
import { createMemoryRequalificationQueueRepository } from '../../src/infra/memoria/requalificationQueueRepository.js';
import { createPostgresRequalificationQueueRepository } from '../../src/infra/requalificationQueueRepository.js';
import { createPerformanceMetrics } from '../../src/infra/performanceMetrics.js';
import { makeApplyQualificationData } from '../../src/domain/leads/applyQualificationData.js';
import { makeQualificationUseCases } from '../../src/domain/leads/qualifyLead.js';
import { createRequalificationExtraction } from '../../src/services/requalificationExtraction.js';
import { createRequalificationWorker } from '../../src/services/requalificationWorker.js';
import { makeRunConversationTurn } from '../../src/domain/ai/runConversationTurn.js';
import { createExperiment } from '../../scripts/performance/stage1-experiment.js';

function createState() {
  return {
    campaigns: new Map(),
    users: new Map(),
    channels: new Map(),
    forms: new Map(),
    leads: new Map(),
    conversations: new Map(),
    messages: new Map(),
    assignments: new Map(),
    ruleSets: new Map(),
    qualifications: new Map(),
    requalificationJobs: new Map(),
    requalificationTasks: new Map(),
  };
}

function seedLeads(state, count = 2000) {
  const fixture = createExperiment();
  const leads = fixture.leads.slice(0, count);
  const campaign = fixture.origins.campaigns[0];
  const form = fixture.origins.forms[0];
  state.campaigns.set(campaign.id, { id: campaign.id, name: 'Synthetic', objective: 'Stage 4' });
  state.channels.set(campaign.id, new Set(campaign.channels));
  state.forms.set(form.id, { id: form.id, name: 'Synthetic', campaignId: campaign.id });

  const baseTime = Date.UTC(2026, 0, 1);
  leads.forEach((lead, index) => {
    state.leads.set(lead.id, { id: lead.id, ...structuredClone(lead.facts), status: 'nuevo', createdAt: new Date(baseTime + index) });
  });
  const def = fixture.ruleSet.definition;
  state.ruleSets.set(fixture.ruleSet.version, {
    version: fixture.ruleSet.version, name: def.name, status: 'active',
    threshold: def.threshold, discardThreshold: def.discardThreshold,
    rules: structuredClone(def.rules), createdAt: new Date(baseTime),
  });
  const conversations = leads.slice(0, Math.min(20, leads.length)).map((lead, index) => {
    const id = randomUUID();
    state.conversations.set(id, { id, leadId: lead.id, createdAt: new Date(baseTime + index), context: null, version: '0' });
    return { id, leadId: lead.id };
  });
  return { fixture, leads, conversations };
}

async function startApp(t, state) {
  const repos = createMemoryLeadRepositories(state);
  const authenticate = async (header) => ({
    'Bearer admin-token': { id: '11111111-1111-4111-8111-111111111111', role: 'administrador', status: 'active' },
    'Bearer supervisor-token': { id: '22222222-2222-4222-8222-222222222222', role: 'supervisor', status: 'active' },
    'Bearer seller-token': { id: '33333333-3333-4333-8333-333333333333', role: 'vendedor', status: 'active' },
    'Bearer inactive-token': { id: '44444444-4444-4444-8444-444444444444', role: 'administrador', status: 'inactive' },
  })[header] ?? null;

  const aiGateway = {
    structuredCompletion: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        data: {
          assistant_message: '¿Con qué presupuesto contás?',
          extracted_data: { contacto: null, necesidades: null, presupuesto: null, urgencia: null },
          summary: 'Consulta inmobiliaria.',
          next_question_key: 'presupuesto',
          missing_fields: ['presupuesto'],
        },
        usage: { input_tokens: 10, output_tokens: 8 },
        model: 'test',
        latency_ms: 5,
      };
    },
  };

  const app = createApp({
    authenticate,
    leads: {
      ...repos.leadRepository,
      runConversationTurn: makeRunConversationTurn({ validateCompletion: validateT4Completion, conversationTurnRepository: repos.conversationTurnRepository, aiGateway }),
    },
    qualification: {
      applyQualificationData: makeApplyQualificationData({ qualificationRepository: repos.qualificationRepository }),
      ...makeQualificationUseCases({ qualificationRepository: repos.qualificationRepository }),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  server.keepAliveTimeout = 60_000;
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, repos };
}

test('API separa aceptación (202) de ejecución y restringe inicio/progreso a administradores activos', async (t) => {
  const state = createState();
  const { fixture } = seedLeads(state, 2000);
  const { baseUrl, repos } = await startApp(t, state);

  const enqueue = (body, token = 'Bearer admin-token', headers = {}) => fetch(`${baseUrl}/leads/requalification-jobs`, {
    method: 'POST',
    headers: { ...(token && { Authorization: token }), 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  assert.equal((await enqueue({ ruleSetVersion: 1 }, null)).status, 401);
  assert.equal((await enqueue({ ruleSetVersion: 1 }, 'Bearer seller-token')).status, 403);
  assert.equal((await enqueue({ ruleSetVersion: 1 }, 'Bearer supervisor-token')).status, 403);
  assert.equal((await enqueue({ ruleSetVersion: 1 }, 'Bearer inactive-token')).status, 403);
  assert.equal((await enqueue({ ruleSetVersion: 999 })).status, 404);

  const accepted = await enqueue({ ruleSetVersion: 1 }, 'Bearer admin-token', { 'Idempotency-Key': 'job-2000' });
  assert.equal(accepted.status, 202);
  const job = await accepted.json();
  assert.equal(job.status, 'pending');
  assert.equal(job.totalTasks, 2000);
  assert.deepEqual(job.progress, { pending: 2000, processing: 0, completed: 0, failed: 0 });
  assert.equal(state.qualifications.size, 0);

  // Idempotency replay no crea otro job ni duplica tareas.
  const replay = await enqueue({ ruleSetVersion: 1 }, 'Bearer admin-token', { 'Idempotency-Key': 'job-2000' });
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).id, job.id);
  assert.equal(state.requalificationJobs.size, 1);

  assert.equal((await fetch(`${baseUrl}/leads/requalification-jobs/${job.id}`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/leads/requalification-jobs/${job.id}`, { headers: { Authorization: 'Bearer seller-token' } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/leads/requalification-jobs/not-a-uuid`, { headers: { Authorization: 'Bearer admin-token' } })).status, 400);

  let providerCalls = 0;
  const extractHistorical = createRequalificationExtraction({
    async structuredCompletion(request) {
      assert.equal(request.lane, 'batch');
      providerCalls++;
      return {
        data: {
          assistant_message: 'Consulta recibida.', summary: 'Consulta sintética.',
          extracted_data: { contacto: null, necesidades: null, presupuesto: null, urgencia: null },
          next_question_key: null, missing_fields: [],
        },
        usage: { input_tokens: 0, output_tokens: 0 }, model: 'fake', latency_ms: 1,
      };
    },
  }, { loadHistoricalLead: async id => ({ ...state.leads.get(id), version: '1' }) });
  const metrics = createPerformanceMetrics({ enabled: true });
  const worker = createRequalificationWorker({
    queueRepository: repos.requalificationQueueRepository,
    concurrency: 4,
    performanceMetrics: metrics,
    extractHistorical,
  });
  metrics.start();
  await worker.drainOnce();
  const workerMetrics = metrics.stop();

  const finishedRes = await fetch(`${baseUrl}/leads/requalification-jobs/${job.id}`, {
    headers: { Authorization: 'Bearer admin-token', Connection: 'close' },
  });
  assert.equal(finishedRes.status, 200);
  const finished = await finishedRes.json();
  assert.equal(finished.status, 'completed');
  assert.deepEqual(finished.progress, { pending: 0, processing: 0, completed: 2000, failed: 0 });
  assert.deepEqual(finished.decisions, fixture.manifest.decisions);
  assert.equal(state.qualifications.size, 2000);
  assert.equal(providerCalls, 2000);
  assert.equal(workerMetrics.worker.queueWait.count, 2000);
  assert.equal(workerMetrics.worker.taskDuration.count, 2000);
  assert.equal(workerMetrics.worker.outcomes.completed, 2000);
  assert.ok(workerMetrics.runtime.rssPeakBytes > 0);
  assert.ok(workerMetrics.runtime.cpuMs >= 0);
});

test('recupera fallos transitorios (máximo 3 intentos, esperas 250/1000 ms), falla rápido en permanentes y evita duplicados', async () => {
  const state = createState();
  seedLeads(state, 4);
  let clock = Date.UTC(2026, 0, 1, 12, 0, 0);
  const queueRepository = createMemoryRequalificationQueueRepository(state, { now: () => new Date(clock) });
  const job = await queueRepository.enqueueJob({ ruleSetVersion: 1 });
  const tasks = [...state.requalificationTasks.values()];

  const [transientSuccessTask, transientExhaustedTask, permanentTask, duplicatedTask] = tasks;
  const attemptsSeen = new Map();

  // Simular efecto previo ya persistido para operationId (como caída tras commit de calificación).
  state.qualifications.set('pre-existing', {
    id: 'pre-existing',
    leadId: duplicatedTask.leadId,
    ruleSetVersion: 1,
    operationId: duplicatedTask.operationId,
    decision: 'qualified',
    score: 95,
    breakdown: [],
    createdAt: new Date(clock),
  });

  const worker = createRequalificationWorker({
    queueRepository,
    concurrency: 1,
    async executeTask(task, evaluate) {
      const count = (attemptsSeen.get(task.id) ?? 0) + 1;
      attemptsSeen.set(task.id, count);

      if (task.id === transientSuccessTask.id && count < 3) {
        throw Object.assign(new Error('Deadlock transient'), { code: '40P01' });
      }
      if (task.id === transientExhaustedTask.id) {
        throw Object.assign(new Error('Lock timeout'), { code: '55P03' });
      }
      if (task.id === permanentTask.id) {
        throw Object.assign(new Error('Invalid data'), { code: '23514' });
      }
      return queueRepository.completeTaskWithQualification({
        taskId: task.id,
        jobId: task.jobId,
        leadId: task.leadId,
        ruleSetVersion: task.ruleSetVersion,
        operationId: task.operationId,
        leaseOwner: worker.workerId,
      }, evaluate);
    },
  });

  await worker.drainOnce();
  // Tras intento 1: permanente falló (1 intento), transitorios reprogramados +250 ms, duplicada completada sin insertar segunda fila.
  assert.equal(state.requalificationTasks.get(permanentTask.id).status, 'failed');
  assert.equal(state.requalificationTasks.get(permanentTask.id).attempts, 1);
  assert.equal(state.requalificationTasks.get(transientSuccessTask.id).nextRunAt.getTime(), clock + 250);
  assert.equal(state.requalificationTasks.get(transientExhaustedTask.id).nextRunAt.getTime(), clock + 250);
  assert.equal([...state.qualifications.values()].filter((q) => q.operationId === duplicatedTask.operationId).length, 1);

  // Antes de 250 ms no se reclaman.
  clock += 200;
  assert.equal(await worker.drainOnce(), 0);

  // A los 250 ms ocurre el 2do intento -> reprograma +1000 ms.
  clock += 50;
  await worker.drainOnce();
  assert.equal(state.requalificationTasks.get(transientSuccessTask.id).attempts, 2);
  assert.equal(state.requalificationTasks.get(transientSuccessTask.id).nextRunAt.getTime(), clock + 1000);

  // A los +1000 ms ocurre el 3er intento: una completa, la agotada termina failed con 3 intentos.
  clock += 1000;
  await worker.drainOnce();

  const finalJob = await queueRepository.getJob(job.id);
  assert.equal(finalJob.status, 'completed_with_failures');
  assert.deepEqual(finalJob.progress, { pending: 0, processing: 0, completed: 2, failed: 2 });
  assert.equal(state.requalificationTasks.get(transientSuccessTask.id).attempts, 3);
  assert.equal(state.requalificationTasks.get(transientExhaustedTask.id).attempts, 3);
  assert.equal(state.requalificationTasks.get(permanentTask.id).attempts, 1);
});

test('múltiples consumidores no duplican tareas y recuperan tareas abandonadas tras vencer el lease', async () => {
  const state = createState();
  seedLeads(state, 120);
  let clock = Date.UTC(2026, 0, 1, 15, 0, 0);
  const queueRepository = createMemoryRequalificationQueueRepository(state, { now: () => new Date(clock) });
  const job = await queueRepository.enqueueJob({ ruleSetVersion: 1 });

  // Simular worker caído que tomó la primera tarea y nunca liberó el lease.
  const abandoned = await queueRepository.claimNextTask({ workerId: 'crashed-worker', leaseMs: 500 });
  assert.ok(abandoned);

  const metricsA = createPerformanceMetrics({ enabled: true });
  const metricsB = createPerformanceMetrics({ enabled: true });
  const workerA = createRequalificationWorker({ queueRepository, workerId: 'worker-A', concurrency: 3, performanceMetrics: metricsA });
  const workerB = createRequalificationWorker({ queueRepository, workerId: 'worker-B', concurrency: 3, performanceMetrics: metricsB });
  metricsA.start();
  metricsB.start();

  // Ambos consumidores procesan las 119 tareas pendientes restantes, sin tocar la tarea con lease vigente.
  await Promise.all([workerA.drainOnce(), workerB.drainOnce()]);
  assert.equal(state.qualifications.size, 119);

  // Cuando vence el lease (500 ms), un consumidor vivo recupera la tarea abandonada.
  clock += 500;
  await Promise.all([workerA.drainOnce(), workerB.drainOnce()]);
  const snapA = metricsA.stop();
  const snapB = metricsB.stop();

  const finalJob = await queueRepository.getJob(job.id);
  assert.equal(finalJob.status, 'completed');
  assert.deepEqual(finalJob.progress, { pending: 0, processing: 0, completed: 120, failed: 0 });
  assert.equal(state.qualifications.size, 120);
  assert.equal((snapA.worker.outcomes.recovered ?? 0) + (snapB.worker.outcomes.recovered ?? 0), 1);

  // Si un worker se cae en su 3er y último intento, expireAbandonedTasks la marca como failed.
  const exhausted = await queueRepository.enqueueJob({ ruleSetVersion: 1 });
  const tasks = [...state.requalificationTasks.values()].filter((task) => task.jobId === exhausted.id);
  const stuck = tasks[0];
  stuck.status = 'processing';
  stuck.attempts = 3;
  stuck.leaseOwner = 'crashed-final';
  stuck.leaseExpiresAt = new Date(clock - 1);
  assert.equal(await queueRepository.expireAbandonedTasks(), 1);
  assert.equal(state.requalificationTasks.get(stuck.id).lastErrorCode, 'ABANDONED_MAX_ATTEMPTS');
});

test('conversaciones activas conservan mensajes y hechos actualizados mientras el worker procesa la cola', async (t) => {
  const state = createState();
  const { conversations } = seedLeads(state, 80);
  const target = conversations[0];
  const { baseUrl, repos } = await startApp(t, state);

  const adminHeaders = { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' };
  const enqueueRes = await fetch(`${baseUrl}/leads/requalification-jobs`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ ruleSetVersion: 1 }),
  });
  assert.equal(enqueueRes.status, 202);
  const job = await enqueueRes.json();

  const worker = createRequalificationWorker({
    queueRepository: repos.requalificationQueueRepository,
    concurrency: 4,
    async executeTask(task, evaluate) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return repos.requalificationQueueRepository.completeTaskWithQualification({
        taskId: task.id,
        jobId: task.jobId,
        leadId: task.leadId,
        ruleSetVersion: task.ruleSetVersion,
        operationId: task.operationId,
        leaseOwner: worker.workerId,
      }, evaluate);
    },
  });

  const [, turnRes, patchRes] = await Promise.all([
    worker.drainOnce(),
    fetch(`${baseUrl}/conversations/${target.id}/turn`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Idempotency-Key': 'stage4-live-turn' },
      body: JSON.stringify({ content: 'Necesito departamento en Zona Norte para este mes' }),
    }),
    fetch(`${baseUrl}/leads/${target.leadId}/conversations/${target.id}/qualification-data`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ needs: 'Departamento actualizado con worker activo', urgency: 'Este mes' }),
    }),
  ]);

  assert.equal(turnRes.status, 200);
  assert.equal(patchRes.status, 200);

  const jobState = await repos.requalificationQueueRepository.getJob(job.id);
  assert.equal(jobState.status, 'completed');
  assert.equal(jobState.progress.completed, 80);

  const messagesRes = await fetch(`${baseUrl}/conversations/${target.id}/messages`, {
    headers: { Authorization: 'Bearer admin-token' },
  });
  const messages = await messagesRes.json();
  assert.equal(messages.length, 2);
  assert.equal(messages[0].content, 'Necesito departamento en Zona Norte para este mes');
  assert.equal(state.leads.get(target.leadId).needs, 'Departamento actualizado con worker activo');
  assert.equal(state.leads.get(target.leadId).urgency, 'Este mes');
});

test('repositorio PostgreSQL usa SKIP LOCKED, ON CONFLICT(operation_id) y parseWorkerConfig valida límites', async () => {
  assert.deepEqual(parseWorkerConfig({ REQUALIFICATION_WORKER_CONCURRENCY: '6', REQUALIFICATION_WORKER_POLL_MS: '25', REQUALIFICATION_WORKER_LEASE_MS: '15000' }), {
    concurrency: 6,
    pollIntervalMs: 25,
    leaseMs: 15000,
  });
  assert.throws(() => parseWorkerConfig({ REQUALIFICATION_WORKER_CONCURRENCY: '0' }));

  const queries = [];
  const client = {
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes('FOR UPDATE SKIP LOCKED')) {
        return { rows: [{ id: 'task-1', jobId: 'job-1', leadId: 'lead-1', ruleSetVersion: 1, operationId: 'op-1', attempts: 1, maxAttempts: 3 }] };
      }
      if (sql.includes('FROM requalification_tasks') && sql.includes('FOR UPDATE')) {
        return { rows: [{ status: 'processing', leaseOwner: 'worker-1' }] };
      }
      if (sql.includes('FROM lead_qualifications WHERE operation_id')) {
        return { rows: [{ decision: 'qualified' }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const repo = createPostgresRequalificationQueueRepository({ connect: async () => client });
  const claimed = await repo.claimNextTask({ workerId: 'worker-1', leaseMs: 30_000 });
  assert.equal(claimed.id, 'task-1');
  assert.ok(queries.some((q) => q.sql.includes('FOR UPDATE SKIP LOCKED')));

  const completed = await repo.completeTaskWithQualification({
    taskId: 'task-1',
    jobId: 'job-1',
    leadId: 'lead-1',
    ruleSetVersion: 1,
    operationId: 'op-1',
    leaseOwner: 'worker-1',
  }, () => ({ decision: 'qualified', score: 90, breakdown: [] }));
  assert.deepEqual(completed, { kind: 'completed', decision: 'qualified', deduplicated: true });
  assert.ok(queries.some((q) => q.sql.includes('FROM requalification_jobs WHERE id = $1 FOR UPDATE')));

  const childEnv = { ...process.env, PGHOST: 'production.invalid', PGDATABASE: 'application', PGPASSWORD: 'private' };
  for (const name of Object.keys(childEnv).filter((name) => name.startsWith('BLOCK7_'))) delete childEnv[name];
  try {
    execFileSync(process.execPath, ['scripts/performance/stage4-queue.js', '--check'], {
      env: childEnv,
      timeout: 15_000,
      windowsHide: true,
      stdio: 'pipe',
    });
    assert.fail('El CLI debe rechazar destinos no configurados explícitamente');
  } catch (error) {
    assert.equal(error.status, 1);
    assert.match(error.stderr.toString(), /Missing explicit isolated settings/);
    assert.doesNotMatch(error.stderr.toString(), /private|production\.invalid|application/);
  }
});
