import { validateT4Completion } from '../../src/validators/t4Completion.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/app.js';
import { createMemoryLeadRepositories } from '../../src/infra/memoria/leadRepositories.js';
import { createPostgresQualificationRepository } from '../../src/infra/qualificationRepository.js';
import { makeApplyQualificationData } from '../../src/domain/leads/applyQualificationData.js';
import { makeQualificationUseCases } from '../../src/domain/leads/qualifyLead.js';
import { makeRunConversationTurn } from '../../src/domain/ai/runConversationTurn.js';
import { createExperiment } from '../../scripts/performance/stage1-experiment.js';

function createMemoryState() {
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
  };
}

function seedStage1InMemory(state, fixture = createExperiment(), limit = fixture.leads.length) {
  const campaign = fixture.origins.campaigns[0];
  const form = fixture.origins.forms[0];
  state.campaigns.set(campaign.id, { id: campaign.id, name: 'Synthetic benchmark', objective: 'Controlled measurement' });
  state.channels.set(campaign.id, new Set(campaign.channels));
  state.forms.set(form.id, { id: form.id, name: 'Synthetic form', campaignId: campaign.id });

  const leads = fixture.leads.slice(0, limit);
  const baseTime = Date.UTC(2026, 0, 1);
  leads.forEach((lead, index) => {
    state.leads.set(lead.id, {
      id: lead.id,
      ...structuredClone(lead.facts),
      status: 'nuevo',
      createdAt: new Date(baseTime + index),
    });
  });

  const def = fixture.ruleSet.definition;
  state.ruleSets.set(fixture.ruleSet.version, {
    version: fixture.ruleSet.version,
    name: def.name,
    status: 'active',
    threshold: def.threshold,
    discardThreshold: def.discardThreshold,
    rules: structuredClone(def.rules),
    createdAt: new Date(baseTime),
  });

  const conversations = leads.slice(0, 20).map((lead, index) => {
    const id = randomUUID();
    state.conversations.set(id, { id, leadId: lead.id, createdAt: new Date(baseTime + index), context: null, version: '0' });
    return { id, leadId: lead.id };
  });

  return { fixture, leads, conversations };
}

async function startTestApp(t, state, options = {}) {
  const repos = createMemoryLeadRepositories(state);
  const authenticate = async (header) => ({
    'Bearer admin-token': { id: '11111111-1111-4111-8111-111111111111', role: 'administrador', status: 'active' },
    'Bearer supervisor-token': { id: '22222222-2222-4222-8222-222222222222', role: 'supervisor', status: 'active' },
    'Bearer seller-token': { id: '33333333-3333-4333-8333-333333333333', role: 'vendedor', status: 'active' },
    'Bearer inactive-token': { id: '44444444-4444-4444-8444-444444444444', role: 'administrador', status: 'inactive' },
  })[header] ?? null;

  const qualificationRepository = options.wrapQualificationRepository
    ? options.wrapQualificationRepository(repos.qualificationRepository)
    : repos.qualificationRepository;

  const aiGateway = options.aiGateway ?? {
    structuredCompletion: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        data: {
          assistant_message: '¿En qué zona estás buscando?',
          extracted_data: { contacto: null, necesidades: null, presupuesto: null, urgencia: null },
          summary: 'Interesado consultando propiedades.',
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
      runConversationTurn: makeRunConversationTurn({ validateCompletion: validateT4Completion,
        conversationTurnRepository: repos.conversationTurnRepository,
        aiGateway,
      }),
    },
    qualification: {
      applyQualificationData: makeApplyQualificationData({ qualificationRepository }),
      ...makeQualificationUseCases({ qualificationRepository }),
    },
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, repos };
}

test('la recalificación ingenua procesa los 2.000 leads de etapa 1 con resultados esperados e idempotencia', async (t) => {
  const state = createMemoryState();
  const { fixture } = seedStage1InMemory(state);
  const { baseUrl } = await startTestApp(t, state);

  const post = (body, headers = {}) => fetch(`${baseUrl}/leads/requalifications`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer admin-token',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });

  const response = await post({ ruleSetVersion: fixture.ruleSet.version }, { 'Idempotency-Key': 'stage3-batch-1' });
  assert.equal(response.status, 200);
  const summary = await response.json();

  assert.equal(summary.ruleSetVersion, 1);
  assert.equal(summary.status, 'completed');
  assert.equal(summary.total, 2000);
  assert.equal(summary.processed, 2000);
  assert.equal(summary.succeeded, 2000);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.failures, []);
  assert.deepEqual(summary.decisions, fixture.manifest.decisions);
  assert.equal(typeof summary.durationMs, 'number');
  assert.ok(summary.durationMs >= 0);

  assert.equal(state.qualifications.size, 2000);
  const persistedByLead = new Map([...state.qualifications.values()].map((q) => [q.leadId, q]));
  assert.equal(persistedByLead.size, 2000);
  for (const lead of fixture.leads) {
    const actual = persistedByLead.get(lead.id);
    assert.ok(actual, `Falta calificación para ${lead.id}`);
    assert.equal(actual.ruleSetVersion, 1);
    assert.equal(actual.decision, lead.expected.decision);
    assert.equal(actual.score, lead.expected.score);
  }

  // El reintento con la misma Idempotency-Key devuelve la respuesta guardada sin duplicar las 2.000 filas.
  const replay = await post({ ruleSetVersion: fixture.ruleSet.version }, { 'Idempotency-Key': 'stage3-batch-1' });
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), summary);
  assert.equal(state.qualifications.size, 2000);

  const conflict = await post({ ruleSetVersion: 2 }, { 'Idempotency-Key': 'stage3-batch-1' });
  assert.equal(conflict.status, 409);
});

test('rechaza accesos no autorizados, entradas inválidas y registra fallos explícitos por lead', async (t) => {
  const state = createMemoryState();
  const { leads } = seedStage1InMemory(state, createExperiment(), 10);
  const brokenLeadId = leads[3].id;
  const missingLeadId = leads[7].id;

  const { baseUrl } = await startTestApp(t, state, {
    wrapQualificationRepository: (inner) => ({
      ...inner,
      async recordQualification(leadId, version, evaluate) {
        if (leadId === brokenLeadId) {
          const error = new Error('SELECT sensitive_column FROM leads WHERE secret = $1');
          error.code = '23514';
          throw error;
        }
        if (leadId === missingLeadId) return null;
        return inner.recordQualification(leadId, version, evaluate);
      },
    }),
  });

  const call = (body, { token = 'Bearer admin-token', contentType = 'application/json', query = '' } = {}) =>
    fetch(`${baseUrl}/leads/requalifications${query}`, {
      method: 'POST',
      headers: {
        ...(token && { Authorization: token }),
        ...(contentType && { 'Content-Type': contentType }),
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  const unauthenticated = await call({ ruleSetVersion: 1 }, { token: null });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get('WWW-Authenticate'), 'Bearer');
  assert.equal((await call({ ruleSetVersion: 1 }, { token: 'Bearer seller-token' })).status, 403);
  assert.equal((await call({ ruleSetVersion: 1 }, { token: 'Bearer supervisor-token' })).status, 403);
  assert.equal((await call({ ruleSetVersion: 1 }, { token: 'Bearer inactive-token' })).status, 403);
  assert.equal((await call({ ruleSetVersion: 1 }, { contentType: 'text/plain' })).status, 415);
  assert.equal((await call({ ruleSetVersion: 0 })).status, 400);
  assert.equal((await call({ ruleSetVersion: 1, extra: true })).status, 400);
  assert.equal((await call({ ruleSetVersion: 1 }, { query: '?force=1' })).status, 400);
  assert.equal((await call({ ruleSetVersion: 999 })).status, 404);
  assert.equal(state.qualifications.size, 0);

  const partial = await call({ ruleSetVersion: 1 });
  assert.equal(partial.status, 200);
  const summary = await partial.json();
  assert.equal(summary.status, 'completed_with_failures');
  assert.equal(summary.total, 10);
  assert.equal(summary.processed, 10);
  assert.equal(summary.succeeded, 8);
  assert.equal(summary.failed, 2);
  assert.deepEqual(summary.failures, [
    { leadId: brokenLeadId, code: 'INVALID_QUALIFICATION_DATA' },
    { leadId: missingLeadId, code: 'LEAD_OR_RULE_SET_NOT_FOUND' },
  ]);
  assert.doesNotMatch(JSON.stringify(summary), /SELECT|sensitive_column|secret/);
});

test('preserva mensajes y datos actualizados por conversaciones activas durante la recalificación', async (t) => {
  const state = createMemoryState();
  const { leads, conversations } = seedStage1InMemory(state, createExperiment(), 60);
  const target = conversations[0];
  const initialLead = structuredClone(state.leads.get(target.leadId));

  const { baseUrl } = await startTestApp(t, state, {
    wrapQualificationRepository: (inner) => ({
      ...inner,
      async recordQualification(leadId, version, evaluate) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return inner.recordQualification(leadId, version, evaluate);
      },
    }),
  });

  const adminHeaders = { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' };
  const [batchResponse, turnResponse, patchResponse] = await Promise.all([
    fetch(`${baseUrl}/leads/requalifications`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ruleSetVersion: 1 }),
    }),
    fetch(`${baseUrl}/conversations/${target.id}/turn`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Idempotency-Key': 'concurrent-turn-1' },
      body: JSON.stringify({ content: 'Busco departamento de 3 ambientes en zona Norte con urgencia' }),
    }),
    fetch(`${baseUrl}/leads/${target.leadId}/conversations/${target.id}/qualification-data`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ needs: 'Departamento 3 ambientes actualizado en vivo', urgency: 'Inmediata' }),
    }),
  ]);

  assert.equal(batchResponse.status, 200);
  assert.equal(turnResponse.status, 200);
  assert.equal(patchResponse.status, 200);

  const batchSummary = await batchResponse.json();
  assert.equal(batchSummary.total, 60);
  assert.equal(batchSummary.processed, 60);
  assert.equal(batchSummary.succeeded, 60);
  assert.equal(batchSummary.failed, 0);

  const messagesRes = await fetch(`${baseUrl}/conversations/${target.id}/messages`, {
    headers: { Authorization: 'Bearer admin-token' },
  });
  assert.equal(messagesRes.status, 200);
  const messages = await messagesRes.json();
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'lead');
  assert.equal(messages[0].content, 'Busco departamento de 3 ambientes en zona Norte con urgencia');
  assert.equal(messages[1].role, 'assistant');
  assert.equal(messages[1].content, '¿En qué zona estás buscando?');

  const updatedLead = state.leads.get(target.leadId);
  assert.equal(updatedLead.needs, 'Departamento 3 ambientes actualizado en vivo');
  assert.equal(updatedLead.urgency, 'Inmediata');
  assert.equal(updatedLead.zone, initialLead.zone);
  assert.equal(state.qualifications.size, leads.length);
});

test('repositorio PostgreSQL consulta reglas y lista leads en orden determinista sin modificar leads', async () => {
  const queries = [];
  const pool = {
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes('FROM lead_scoring_rule_sets')) {
        return { rows: [{ version: 1, threshold: 70, discardThreshold: 40, rules: [] }] };
      }
      if (sql.includes('SELECT id FROM leads')) {
        return { rows: [{ id: 'lead-1' }, { id: 'lead-2' }] };
      }
      return { rows: [] };
    },
  };
  const repo = createPostgresQualificationRepository(pool);
  const ruleSet = await repo.getRuleSet(1);
  const leadIds = await repo.listLeadIdsForRequalification();

  assert.equal(ruleSet.version, 1);
  assert.deepEqual(leadIds, ['lead-1', 'lead-2']);
  assert.equal(queries.length, 2);
  assert.deepEqual(queries[0].values, [1]);
  assert.match(queries[1].sql, /ORDER BY created_at ASC, id ASC/);
});
