import { validateT4Completion } from '../../src/validators/t4Completion.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp, fetch } from '../helpers/authenticatedApp.js';
import { makeRunConversationTurn } from '../../src/domain/ai/runConversationTurn.js';
import { makeAssignmentUseCases } from '../../src/domain/assignments/assignmentUseCases.js';
import { makeCreateLead } from '../../src/domain/leads/createLead.js';
import { makeQualificationUseCases } from '../../src/domain/leads/qualifyLead.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test('Concurrencia (Grupo 8): 50 turnos simultáneos en la misma conversación producen un solo turno guardado sin respuestas contradictorias', { timeout: 15_000 }, async (t) => {
  const conversationId = randomUUID();
  let version = 1;
  let context = null;
  const savedMessages = [];
  let gatewayCalls = 0;
  const requestCount = 50;
  const allSnapshotsLoaded = Promise.withResolvers();
  let barrierTimeout;
  t.after(() => clearTimeout(barrierTimeout));

  // Simula el comportamiento real de conversationTurnRepository (lectura + bloqueo optimista por versión en saveTurn).
  const conversationTurnRepository = {
    async loadTurn(id) {
      if (id !== conversationId) return null;
      return {
        id: conversationId,
        version: String(version),
        leadId: randomUUID(),
        context,
        messages: [...savedMessages],
        name: 'Ana',
        email: 'ana@example.invalid',
        phone: null,
        needs: null,
        budgetAmount: null,
        budgetCurrency: null,
        urgency: null,
      };
    },
    async saveTurn({ conversationId: id, version: expectedVersion, leadContent, assistantContent, context: nextContext }) {
      if (id !== conversationId || expectedVersion !== String(version)) return null;
      version += 1;
      context = nextContext;
      savedMessages.push(
        { role: 'lead', content: leadContent },
        { role: 'assistant', content: assistantContent },
      );
      return { context };
    },
  };

  const aiGateway = {
    async structuredCompletion(request) {
      gatewayCalls += 1;
      const callNumber = gatewayCalls;
      // No turn may save until every request has loaded the same version.
      if (gatewayCalls === 1) {
        barrierTimeout = setTimeout(() => {
          allSnapshotsLoaded.reject(new Error('Not all requests reached the snapshot barrier'));
        }, 5_000);
      }
      if (gatewayCalls === requestCount) {
        clearTimeout(barrierTimeout);
        allSnapshotsLoaded.resolve();
      }
      await allSnapshotsLoaded.promise;
      const last = request.messages.at(-1)?.content ?? '';
      return {
        data: {
          assistant_message: `Respuesta #${callNumber} a: ${last}`,
          extracted_data: {
            contacto: null,
            necesidades: `Necesidad #${callNumber}`,
            presupuesto: null,
            urgencia: null,
          },
          summary: `Resumen #${callNumber}`,
          next_question_key: 'presupuesto',
          missing_fields: ['presupuesto'],
        },
        usage: { input_tokens: 10, output_tokens: 20 },
        model: 'fake',
        latency_ms: 10,
      };
    },
  };

  const runConversationTurn = makeRunConversationTurn({ validateCompletion: validateT4Completion, conversationTurnRepository, aiGateway });
  const app = createApp({
    leads: {
      authenticate: async (auth) => (auth === 'Bearer admin' ? { id: randomUUID(), role: 'administrador', status: 'active' } : null),
      runConversationTurn,
    },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const responses = await Promise.all(
    Array.from({ length: requestCount }, (_, index) =>
      fetch(`${baseUrl}/conversations/${conversationId}/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin' },
        body: JSON.stringify({ content: `Mensaje simultáneo ${index}` }),
      })),
  );

  const statuses = responses.map((r) => r.status);
  const succeeded = statuses.filter((s) => s === 200).length;
  const conflicts = statuses.filter((s) => s === 409).length;

  assert.equal(succeeded, 1, `Solo 1 de 50 turnos simultáneos puede confirmarse; statuses=${JSON.stringify(statuses)}`);
  assert.equal(conflicts, 49, 'Los 49 turnos restantes deben rechazarse con 409 TURN_CONFLICT');
  assert.equal(savedMessages.length, 2, 'Solo puede quedar guardado 1 mensaje de lead y 1 respuesta del asistente');
  assert.equal(version, 2, 'La versión de la conversación solo puede avanzar una vez');
});

test('Concurrencia (Bloque 6): 50 derivaciones simultáneas para el mismo lead asignan exactamente 1 vendedor y envían 1 solo aviso', async (t) => {
  const leadId = randomUUID();
  const adminId = randomUUID();
  const assignmentId = randomUUID();
  let assigned = null;
  let mutex = Promise.resolve();
  let notifyCount = 0;

  const withLock = (fn) => {
    const next = mutex.then(fn, fn);
    mutex = next.catch(() => {});
    return next;
  };

  const repository = {
    list: async () => (assigned ? [assigned] : []),
    eligible: async () => ({ leads: [], sellers: [] }),
    get: async (id) => (assigned?.id === id ? { ...assigned } : null),
    assign: ({ leadId: lid, sellerId, assignedBy }) =>
      withLock(async () => {
        await tick();
        if (lid !== leadId) return { kind: 'not_found' };
        if (assigned) return { kind: 'existing', row: { ...assigned } };
        assigned = {
          id: assignmentId,
          leadId: lid,
          sellerId,
          assignedBy,
          notificationStatus: 'pending',
          attempts: 0,
        };
        return { kind: 'created', row: { ...assigned } };
      }),
    claim: (id) =>
      withLock(async () => {
        if (!assigned || assigned.id !== id || assigned.notificationStatus !== 'pending') return null;
        assigned = { ...assigned, notificationStatus: 'sending', attempts: assigned.attempts + 1 };
        return { ...assigned, sellerEmail: 'vendedor@example.invalid' };
      }),
    settle: async (id, status) =>
      withLock(async () => {
        if (assigned?.id === id) assigned = { ...assigned, notificationStatus: status };
      }),
    recordFirstContact: async () => null,
  };

  const assignments = {
    authenticate: async (auth) => (auth === 'Bearer admin' ? { id: adminId, role: 'administrador', status: 'active' } : null),
    ...makeAssignmentUseCases({
      repository,
      notify: async () => {
        notifyCount += 1;
        await tick();
        return 'sent';
      },
    }),
  };

  const app = createApp({ assignments });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const responses = await Promise.all(
    Array.from({ length: 50 }, () =>
      fetch(`${baseUrl}/assignments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin' },
        body: JSON.stringify({ leadId, sellerId: randomUUID() }),
      })),
  );

  const statuses = responses.map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 201).length, 1);
  assert.equal(statuses.filter((s) => s === 409).length, 49);
  assert.equal(notifyCount, 1, 'La notificación SMTP debe dispararse una sola vez');
  assert.ok(assigned !== null);
});

test('Concurrencia (Bloque 6): 50 altas simultáneas de lead con misma Idempotency-Key crean exactamente 1 registro', async (t) => {
  const store = new Map();
  let insertAttempts = 0;

  const leadRepository = {
    async createLead(input, registrationId) {
      await tick();
      if (!registrationId) {
        const id = randomUUID();
        const row = { id, ...input, status: 'nuevo' };
        store.set(id, row);
        insertAttempts += 1;
        return row;
      }
      if (!store.has(registrationId)) {
        insertAttempts += 1;
        store.set(registrationId, { id: registrationId, ...input, status: 'nuevo' });
      }
      return store.get(registrationId);
    },
  };

  const app = createApp({
    leads: {
      ...leadRepository,
      createLead: makeCreateLead({ leadRepository }),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const key = randomUUID();
  const responses = await Promise.all(
    Array.from({ length: 50 }, () =>
      fetch(`${baseUrl}/leads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ name: 'Lead Concurrente', email: 'concurrente@example.com' }),
      })),
  );

  for (const res of responses) {
    assert.equal(res.status, 201);
  }
  const bodies = await Promise.all(responses.map((r) => r.json()));
  assert.equal(store.size, 1);
  assert.equal(insertAttempts, 1);
  assert.equal(new Set(bodies.map((b) => b.id)).size, 1);
});

test('Concurrencia (Bloque 6): 50 activaciones/publicaciones simultáneas de reglas dejan exactamente 1 versión activa', async (t) => {
  const versions = [];
  let mutex = Promise.resolve();
  const withLock = (fn) => {
    const next = mutex.then(fn, fn);
    mutex = next.catch(() => {});
    return next;
  };

  const qualificationRepository = {
    createRuleSet: (data) =>
      withLock(async () => {
        await tick();
        if ((data.status ?? 'active') === 'active') {
          for (const v of versions) {
            if (v.status === 'active') v.status = 'archived';
          }
        }
        const record = { version: versions.length + 1, status: data.status ?? 'active', ...data };
        versions.push(record);
        return record;
      }),
    listRuleSets: async () => [...versions].reverse(),
    activateRuleSet: (version) =>
      withLock(async () => {
        await tick();
        const target = versions.find((v) => v.version === version);
        if (!target) return null;
        for (const v of versions) {
          v.status = v.version === version ? 'active' : 'archived';
        }
        return target;
      }),
    recordQualification: async () => null,
    listQualifications: async () => [],
    updateLeadFromConversation: async () => null,
    updateLead: async () => null,
  };

  const app = createApp({
    qualification: {
      authenticate: async (auth) => (auth === 'Bearer admin' ? { id: randomUUID(), role: 'administrador', status: 'active' } : null),
      applyQualificationData: async () => null,
      ...makeQualificationUseCases({ qualificationRepository }),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const responses = await Promise.all(
    Array.from({ length: 50 }, (_, index) =>
      fetch(`${baseUrl}/lead-scoring-rule-sets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin' },
        body: JSON.stringify({
          name: `Regla ${index}`,
          threshold: 10,
          rules: [{ type: 'hasNeeds', points: 10 }],
        }),
      })),
  );

  assert.ok(responses.every((r) => r.status === 201));
  const activeCount = versions.filter((v) => v.status === 'active').length;
  assert.equal(activeCount, 1, `Debe haber exactamente 1 regla activa, pero hay ${activeCount}`);
});
