import { validateT4Completion } from '../../src/validators/t4Completion.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp, fetch } from '../helpers/authenticatedApp.js';
import { makeCreateLead } from '../../src/domain/leads/createLead.js';
import { makeRunConversationTurn } from '../../src/domain/ai/runConversationTurn.js';
import { makeAssignmentUseCases } from '../../src/domain/assignments/assignmentUseCases.js';

const adminId = '11111111-1111-4111-8111-111111111111';
const campaignId = '22222222-2222-4222-8222-222222222222';
const formId = '33333333-3333-4333-8333-333333333333';
const leadId = '44444444-4444-4444-8444-444444444444';
const conversationId = '55555555-5555-4555-8555-555555555555';
const sellerId = '66666666-6666-4666-8666-666666666666';
const assignmentId = '77777777-7777-4777-8777-777777777777';

const adminAuth = async (auth) => (auth === 'Bearer admin' ? { id: adminId, role: 'administrador', status: 'active' } : null);
const authHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer admin' };

test('Idempotencia POST /leads: misma Idempotency-Key ejecuta el alta 1 sola vez y rechaza payload distinto con 409', async (t) => {
  const leadsById = new Map();
  let insertCount = 0;

  const leadRepository = {
    async createLead(input, registrationId) {
      if (registrationId && leadsById.has(registrationId)) {
        const existing = leadsById.get(registrationId);
        if (existing.name !== (input.name ?? null)) {
          const { LeadRegistrationConflictError } = await import('../../src/domain/leads/createLead.js');
          throw new LeadRegistrationConflictError('La clave de registro ya fue usada con otros datos.');
        }
        return existing;
      }
      insertCount += 1;
      const row = { id: registrationId ?? randomUUID(), name: input.name ?? null, email: input.email ?? null, status: 'nuevo' };
      if (registrationId) leadsById.set(registrationId, row);
      return row;
    },
  };

  const app = createApp({ leads: { ...leadRepository, createLead: makeCreateLead({ leadRepository }) } });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const key = randomUUID();
  const body = { name: 'Lucía Gómez', email: 'lucia@example.com' };
  const first = await fetch(`${baseUrl}/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });
  const second = await fetch(`${baseUrl}/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
  });

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal(insertCount, 1);

  const conflict = await fetch(`${baseUrl}/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ name: 'Otro Nombre', email: 'lucia@example.com' }),
  });
  assert.equal(conflict.status, 409);
});

test('Idempotencia POST /conversations/:id/turn: reintento con misma Idempotency-Key no re-ejecuta el AI Gateway ni duplica mensajes', async (t) => {
  let gatewayCalls = 0;
  let saveCalls = 0;
  let version = 1;

  const runConversationTurn = makeRunConversationTurn({ validateCompletion: validateT4Completion,
    conversationTurnRepository: {
      loadTurn: async () => ({
        id: conversationId,
        version: String(version),
        leadId,
        context: null,
        messages: [],
        name: 'Ana',
        email: null,
        phone: null,
        needs: null,
        budgetAmount: null,
        budgetCurrency: null,
        urgency: null,
      }),
      saveTurn: async () => {
        saveCalls += 1;
        version += 1;
        return { context: null };
      },
    },
    aiGateway: {
      structuredCompletion: async () => {
        gatewayCalls += 1;
        return {
          data: {
            assistant_message: '¿Cuál es tu presupuesto?',
            extracted_data: { contacto: null, necesidades: 'Casa', presupuesto: null, urgencia: null },
            summary: 'Busca casa',
            next_question_key: 'presupuesto',
            missing_fields: ['presupuesto'],
          },
          usage: { input_tokens: 5, output_tokens: 10 },
          model: 'fake',
          latency_ms: 5,
        };
      },
    },
  });

  const app = createApp({ leads: { authenticate: adminAuth, runConversationTurn } });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const key = randomUUID();
  const payload = { content: 'Busco casa en Palermo' };
  const first = await fetch(`${baseUrl}/conversations/${conversationId}/turn`, {
    method: 'POST',
    headers: { ...authHeaders, 'Idempotency-Key': key },
    body: JSON.stringify(payload),
  });
  const second = await fetch(`${baseUrl}/conversations/${conversationId}/turn`, {
    method: 'POST',
    headers: { ...authHeaders, 'Idempotency-Key': key },
    body: JSON.stringify(payload),
  });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal(gatewayCalls, 1, 'El AI Gateway solo debe invocarse una vez ante un reintento con la misma Idempotency-Key');
  assert.equal(saveCalls, 1, 'Solo debe guardarse un turno');
});

test('Idempotencia POST /assignments y POST /assignments/:id/retry: misma Idempotency-Key devuelve resultado guardado y notifica 1 sola vez', async (t) => {
  let assignCalls = 0;
  let notifyCalls = 0;
  let row = null;

  const repository = {
    list: async () => (row ? [row] : []),
    eligible: async () => ({ leads: [], sellers: [] }),
    assign: async ({ leadId: lid, sellerId: sid, assignedBy }) => {
      assignCalls += 1;
      if (row) return { kind: 'existing', row };
      row = { id: assignmentId, leadId: lid, sellerId: sid, assignedBy, notificationStatus: 'pending', attempts: 0 };
      return { kind: 'created', row };
    },
    get: async (id) => (row?.id === id ? row : null),
    claim: async (id) => {
      if (row?.id !== id || row.attempts >= 3 || !['pending', 'failed'].includes(row.notificationStatus)) return null;
      row = { ...row, notificationStatus: 'sending', attempts: row.attempts + 1 };
      return { ...row, sellerEmail: 'vendedor@example.invalid' };
    },
    settle: async (_, status) => { row = { ...row, notificationStatus: status }; },
    recordFirstContact: async () => null,
  };

  const app = createApp({
    assignments: {
      authenticate: adminAuth,
      ...makeAssignmentUseCases({
        repository,
        notify: async () => {
          notifyCalls += 1;
          return 'failed';
        },
      }),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const assignKey = randomUUID();
  const a1 = await fetch(`${baseUrl}/assignments`, {
    method: 'POST',
    headers: { ...authHeaders, 'Idempotency-Key': assignKey },
    body: JSON.stringify({ leadId, sellerId }),
  });
  const a2 = await fetch(`${baseUrl}/assignments`, {
    method: 'POST',
    headers: { ...authHeaders, 'Idempotency-Key': assignKey },
    body: JSON.stringify({ leadId, sellerId }),
  });

  assert.equal(a1.status, 201);
  assert.equal(a2.status, 201, 'Reintento con misma Idempotency-Key debe devolver la respuesta guardada original (201)');
  assert.deepEqual(await a1.json(), await a2.json());
  assert.equal(assignCalls, 1, 'No debe volver a ejecutarse assign ante la misma Idempotency-Key');
  assert.equal(notifyCalls, 1);

  const retryKey = randomUUID();
  const r1 = await fetch(`${baseUrl}/assignments/${assignmentId}/retry`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Idempotency-Key': retryKey },
  });
  const r2 = await fetch(`${baseUrl}/assignments/${assignmentId}/retry`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Idempotency-Key': retryKey },
  });

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.deepEqual(await r1.json(), await r2.json());
  assert.equal(notifyCalls, 2, 'El reintento con misma Idempotency-Key no puede volver a disparar el envío SMTP');
});

test('Idempotencia en todas las demás operaciones que crean recursos (Sección 3.2 y Bloque 6)', async (t) => {
  const counts = {
    campaign: 0,
    channel: 0,
    form: 0,
    publicLead: 0,
    user: 0,
    conversation: 0,
    message: 0,
    ruleSet: 0,
    qualification: 0,
  };

  const app = createApp({
    campaigns: {
      create: async (data) => { counts.campaign += 1; return { id: campaignId, ...data }; },
      list: async () => [],
      getById: async () => null,
    },
    capture: {
      authenticate: adminAuth,
      addCampaignChannel: async (cid, channel) => { counts.channel += 1; return { campaignId: cid, channel }; },
      listCampaignChannels: async () => ['form'],
      listCampaignForms: async () => [],
      listForms: async () => [],
      createForm: async (data) => { counts.form += 1; return { id: formId, ...data }; },
      getFormById: async () => ({ id: formId, name: 'Form', campaignId }),
      createLeadFromForm: async () => { counts.publicLead += 1; return true; },
    },
    users: {
      authenticate: adminAuth,
      createUser: async (data) => { counts.user += 1; return { id: randomUUID(), name: data.name, email: data.email, role: data.role, status: 'active' }; },
      listUsers: async () => [],
      getUserById: async () => null,
    },
    leads: {
      authenticate: adminAuth,
      createConversation: async (lid) => { counts.conversation += 1; return { id: conversationId, leadId: lid }; },
      createMessage: async (cid, body) => { counts.message += 1; return { id: randomUUID(), conversationId: cid, ...body }; },
    },
    qualification: {
      authenticate: adminAuth,
      applyQualificationData: async () => null,
      publishRuleSet: async (data) => { counts.ruleSet += 1; return { version: counts.ruleSet, ...data }; },
      listRuleSets: async () => [],
      activateRuleSet: async () => null,
      qualifyLead: async (lid, version) => { counts.qualification += 1; return { id: randomUUID(), leadId: lid, ruleSetVersion: version, decision: 'qualified', score: 10, breakdown: [] }; },
      listQualifications: async () => [],
    },
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const cases = [
    { name: 'POST /campaigns', path: '/campaigns', body: { name: 'Camp A', objective: 'Captar' }, counter: 'campaign', status: 201 },
    { name: 'POST /campaigns/:id/channels', path: `/campaigns/${campaignId}/channels`, body: { channel: 'form' }, counter: 'channel', status: 201 },
    { name: 'POST /forms', path: '/forms', body: { name: 'Form Web', campaignId }, counter: 'form', status: 201 },
    { name: 'POST /public/forms/:id', path: `/public/forms/${formId}`, body: { name: 'Juan', email: 'juan@example.com' }, counter: 'publicLead', status: 201, public: true },
    { name: 'POST /users', path: '/users', body: { name: 'Vendedor', email: 'vend@example.com', password: 'clave-segura-12345', role: 'vendedor' }, counter: 'user', status: 201 },
    { name: 'POST /leads/:leadId/conversations', path: `/leads/${leadId}/conversations`, body: {}, counter: 'conversation', status: 201 },
    { name: 'POST /conversations/:conversationId/messages', path: `/conversations/${conversationId}/messages`, body: { role: 'lead', content: 'Hola' }, counter: 'message', status: 201 },
    { name: 'POST /lead-scoring-rule-sets', path: '/lead-scoring-rule-sets', body: { threshold: 10, rules: [{ type: 'hasNeeds', points: 10 }] }, counter: 'ruleSet', status: 201 },
    { name: 'POST /leads/:leadId/qualifications', path: `/leads/${leadId}/qualifications`, body: { ruleSetVersion: 1 }, counter: 'qualification', status: 201 },
  ];

  const failures = [];
  for (const item of cases) {
    const key = randomUUID();
    const headers = item.public
      ? { 'Content-Type': 'application/json', 'Idempotency-Key': key }
      : { ...authHeaders, 'Idempotency-Key': key };

    const r1 = await fetch(`${baseUrl}${item.path}`, { method: 'POST', headers, body: JSON.stringify(item.body) });
    const b1 = await r1.json();
    const r2 = await fetch(`${baseUrl}${item.path}`, { method: 'POST', headers, body: JSON.stringify(item.body) });
    const b2 = await r2.json();

    if (r1.status !== item.status || r2.status !== item.status || counts[item.counter] !== 1 || JSON.stringify(b1) !== JSON.stringify(b2)) {
      failures.push(`${item.name}: statuses=(${r1.status},${r2.status}) executions=${counts[item.counter]} expected=1`);
    }
  }

  assert.deepEqual(failures, [], `Operaciones sin soporte completo de Idempotency-Key:\n${failures.join('\n')}`);
});

test('Idempotencia: clave reutilizada con distinto cuerpo responde 409 y clave inválida responde 400', async (t) => {
  const app = createApp({
    campaigns: {
      create: async (data) => ({ id: campaignId, ...data }),
      list: async () => [],
      getById: async () => null,
    },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const key = randomUUID();
  const ok = await fetch(`${baseUrl}/campaigns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ name: 'Camp A', objective: 'Objetivo 1' }),
  });
  assert.equal(ok.status, 201);

  const conflict = await fetch(`${baseUrl}/campaigns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ name: 'Camp B', objective: 'Objetivo 2' }),
  });
  assert.equal(conflict.status, 409);

  const invalidKey = await fetch(`${baseUrl}/campaigns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'clave con espacios' },
    body: JSON.stringify({ name: 'Camp C', objective: 'Objetivo 3' }),
  });
  assert.equal(invalidKey.status, 400);
});

test('Idempotencia + Concurrencia: 20 reintentos simultáneos con misma Idempotency-Key llaman al AI Gateway 1 sola vez', async (t) => {
  let gatewayCalls = 0;
  let version = 1;
  const runConversationTurn = makeRunConversationTurn({ validateCompletion: validateT4Completion,
    conversationTurnRepository: {
      loadTurn: async () => ({
        id: conversationId,
        version: String(version),
        leadId,
        context: null,
        messages: [],
        name: 'Ana',
        email: null,
        phone: null,
        needs: null,
        budgetAmount: null,
        budgetCurrency: null,
        urgency: null,
      }),
      saveTurn: async () => {
        version += 1;
        return { context: null };
      },
    },
    aiGateway: {
      structuredCompletion: async () => {
        gatewayCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          data: {
            assistant_message: '¿En qué zona buscás?',
            extracted_data: { contacto: null, necesidades: null, presupuesto: null, urgencia: null },
            summary: 'Inicio',
            next_question_key: 'presupuesto',
            missing_fields: ['presupuesto'],
          },
          usage: { input_tokens: 5, output_tokens: 5 },
          model: 'fake',
          latency_ms: 10,
        };
      },
    },
  });

  const app = createApp({ leads: { authenticate: adminAuth, runConversationTurn } });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const key = randomUUID();
  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      fetch(`${baseUrl}/conversations/${conversationId}/turn`, {
        method: 'POST',
        headers: { ...authHeaders, 'Idempotency-Key': key },
        body: JSON.stringify({ content: 'Hola' }),
      })),
  );

  assert.equal(gatewayCalls, 1);
  assert.ok(responses.every((r) => r.status === 200));
});
