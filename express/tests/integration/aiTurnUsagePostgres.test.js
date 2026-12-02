import { validateT4Completion } from '../../src/validators/t4Completion.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { makeRunConversationTurn } from '../../src/domain/ai/runConversationTurn.js';
import { createPostgresAiTurnUsageRepository } from '../../src/infra/aiTurnUsageRepository.js';
import { createPostgresConversationTurnRepository } from '../../src/infra/conversationTurnRepository.js';
import { createPostgresPool } from '../../src/infra/postgres.js';
import { parseAiLimits } from '../../src/config/aiLimits.js';

const limits = { tokensPerConversation: 100, messagesPerLead: 10, costPerLead: 200 };
const usage = { inputTokens: 8, outputTokens: 2, cost: 20 };

async function fixture(t) {
  const pool = createPostgresPool();
  const { rows: [{ id }] } = await pool.query("INSERT INTO leads (name) VALUES ('Prueba de cuota') RETURNING id");
  t.after(async () => {
    try {
      await pool.query('DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE lead_id = $1)', [id]);
      await pool.query('DELETE FROM conversations WHERE lead_id = $1', [id]);
      await pool.query('DELETE FROM leads WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  });
  const { rows } = await pool.query('INSERT INTO conversations (lead_id) VALUES ($1), ($1) RETURNING id', [id]);
  const [first, second] = rows.map((row) => row.id);
  return { pool, leadId: id, first, second, repository: createPostgresAiTurnUsageRepository(pool) };
}

function reserve(repository, conversationId, policy = limits, expected = usage) {
  return repository.reserve({ conversationId, operationKey: randomUUID(), requestHash: 'test', usage: expected, limits: policy });
}

test('una reserva que deja los tokens y el costo exactamente en el límite se admite', async (t) => {
  const { repository, first, second, pool, leadId } = await fixture(t);
  const policy = { ...limits, tokensPerConversation: 10, costPerLead: 20 };
  assert.equal((await reserve(repository, first, policy)).kind, 'reserved');
  assert.equal((await reserve(repository, first, policy)).kind, 'AI_TOKEN_LIMIT');
  assert.equal((await reserve(repository, second, policy)).kind, 'AI_COST_LIMIT');

  await pool.query('UPDATE leads SET ai_previous_messages = $2 WHERE id = $1', [leadId, 9]);
  assert.equal((await reserve(repository, second, policy)).kind, 'AI_MESSAGE_LIMIT');
});

for (const [dimension, overrides, code, sharing] of [
  ['tokens', { tokensPerConversation: 10 }, 'AI_TOKEN_LIMIT', false],
  ['mensajes', { messagesPerLead: 1 }, 'AI_MESSAGE_LIMIT', true],
  ['costo', { costPerLead: 20 }, 'AI_COST_LIMIT', true],
]) {
  test(`12 solicitudes simultáneas respetan el último cupo de ${dimension}`, async (t) => {
    const { repository, first, second, pool } = await fixture(t);
    const attempts = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      reserve(repository, sharing && index % 2 ? second : first, { ...limits, ...overrides })));
    assert.equal(attempts.filter((result) => result.kind === 'reserved').length, 1);
    assert.equal(attempts.filter((result) => result.kind === code).length, 11);
    const { rows } = await pool.query('SELECT input_tokens, output_tokens, estimated_cost_nano_usd FROM ai_turn_usage WHERE conversation_id = ANY($1)', [[first, second]]);
    assert.deepEqual(rows, [{ input_tokens: 8, output_tokens: 2, estimated_cost_nano_usd: '20' }]);
  });
}

test('una operación repetida usa el resultado durable y un 502 medido ocupa el consumo informado', { timeout: 12000 }, async (t) => {
  const { repository, first, pool } = await fixture(t);
  const policy = { ...parseAiLimits({}), messagesPerLead: 1 };
  const turnRepository = createPostgresConversationTurnRepository(pool);
  let calls = 0;
  let enterProvider;
  let releaseProvider;
  const entered = new Promise((resolve) => { enterProvider = resolve; });
  const gate = new Promise((resolve) => { releaseProvider = resolve; });
  const gateway = {
    async structuredCompletion(_, { onUsage, idempotencyKey }) {
      calls += 1;
      assert.notEqual(idempotencyKey, 'operation');
      enterProvider();
      await gate;
      onUsage({ inputTokens: 8, outputTokens: 2 });
      throw Object.assign(new Error('texto interno'), { code: 'HTTP_ERROR', status: 502 });
    },
  };
  const makeRun = () => makeRunConversationTurn({ validateCompletion: validateT4Completion,
    conversationTurnRepository: turnRepository, aiGateway: gateway,
    budget: { repository, limits: policy },
  });
  const run = makeRun();
  const input = { conversationId: first, content: 'Hola', idempotencyKey: 'operation' };
  const pending = run(input);
  try {
    await entered;
    await assert.rejects(run(input), { code: 'TURN_CONFLICT' });
    await assert.rejects(run({ ...input, idempotencyKey: 'other' }), { code: 'AI_MESSAGE_LIMIT' });
  } finally {
    releaseProvider();
  }
  const result = await pending;
  assert.equal(result.humanReviewRequired, true);
  const replay = await makeRun()(input);
  assert.deepEqual(replay, result);
  await assert.rejects(makeRun()({ ...input, content: 'Otro' }), { code: 'TURN_CONFLICT' });
  assert.equal(calls, 1);
  const { rows } = await pool.query(
    'SELECT measured, input_tokens, output_tokens, estimated_cost_nano_usd, assistant_message_id FROM ai_turn_usage WHERE conversation_id = $1',
    [first],
  );
  assert.equal(rows.length, 1);
  assert.ok(rows[0].assistant_message_id);
  assert.deepEqual({ ...rows[0], assistant_message_id: undefined }, {
    measured: true, input_tokens: 8, output_tokens: 2, estimated_cost_nano_usd: '5000', assistant_message_id: undefined,
  });
});

test('timeout sin telemetría conserva la reserva y el siguiente intento no supera el presupuesto', async (t) => {
  const { repository, first, pool } = await fixture(t);
  const run = makeRunConversationTurn({ validateCompletion: validateT4Completion,
    conversationTurnRepository: createPostgresConversationTurnRepository(pool),
    aiGateway: {
      async structuredCompletion() { throw Object.assign(new Error(), { code: 'TIMEOUT' }); },
    },
    budget: { repository, limits: { ...parseAiLimits({}), tokensPerConversation: 25000 } },
  });
  const input = { conversationId: first, content: 'Hola' };
  assert.equal((await run(input)).humanReviewRequired, true);
  await assert.rejects(run(input), { code: 'AI_TOKEN_LIMIT' });
  const { rows } = await pool.query(
    'SELECT measured, input_tokens, output_tokens, estimated_cost_nano_usd FROM ai_turn_usage WHERE conversation_id = $1',
    [first],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].measured, false);
  assert.equal(rows[0].output_tokens, 2048);
  assert.equal(Number(rows[0].estimated_cost_nano_usd), rows[0].input_tokens * 250 + 2048 * 1500);
});

test('la migración cuenta turnos históricos sin inventar consumo y excluye mensajes manuales', async (t) => {
  const pool = createPostgresPool();
  const client = await pool.connect();
  const schema = 'ai_usage_' + randomUUID().replaceAll('-', '');
  t.after(async () => {
    try { await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { client.release(); await pool.end(); }
  });
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET search_path TO ${schema}`);
  await client.query(`CREATE TABLE leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE conversations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lead_id uuid REFERENCES leads);
    CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid REFERENCES conversations,
      role text, turn_result jsonb)`);
  const { rows: [{ id: leadId }] } = await client.query('INSERT INTO leads DEFAULT VALUES RETURNING id');
  const { rows: [{ id }] } = await client.query('INSERT INTO conversations (lead_id) VALUES ($1) RETURNING id', [leadId]);
  await client.query(`INSERT INTO messages (conversation_id, role, turn_result)
    VALUES ($1, 'lead', NULL), ($1, 'assistant', NULL), ($1, 'assistant', '{}')`, [id]);
  const migration = await readFile(new URL('../../database/migrations/012_create_ai_turn_usage.sql', import.meta.url), 'utf8');
  await client.query(migration.split('-- Down Migration')[0]);
  const { rows: [lead] } = await client.query('SELECT ai_previous_messages FROM leads WHERE id = $1', [leadId]);
  assert.equal(lead.ai_previous_messages, 1);
  assert.equal((await client.query('SELECT * FROM ai_turn_usage')).rowCount, 0);
});


test('el historial conserva la propuesta redactada y los datos aceptados incluso en un reintento', async (t) => {
  const { repository, first, pool } = await fixture(t);
  const presupuesto = { monto: 80000, moneda: null };
  const proposal = { contacto: 'redacted', necesidades: 'matched', presupuesto: 'omitted', urgencia: 'omitted' };
  const reviewable = { contacto: 'redacted', necesidades: 'Compra', presupuesto: null, urgencia: null };
  let calls = 0;
  const run = makeRunConversationTurn({ validateCompletion: validateT4Completion,
    conversationTurnRepository: createPostgresConversationTurnRepository(pool),
    aiGateway: {
      async structuredCompletion(_, { onUsage, onProposal }) {
        calls++;
        onUsage({ inputTokens: 7, outputTokens: 2 });
        onProposal(proposal, reviewable);
        return {
          data: {
            assistant_message: '¿Tu presupuesto está en pesos argentinos o en dólares?',
            extracted_data: { contacto: null, necesidades: 'Compra', presupuesto, urgencia: null },
            summary: 'Datos declarados', next_question_key: 'presupuesto', missing_fields: ['presupuesto'],
          },
          usage: { input_tokens: 7, output_tokens: 2 }, model: 'test', latency_ms: 1,
        };
      },
    },
    budget: { repository, limits: parseAiLimits({}) },
  });
  const input = { conversationId: first, content: 'Quiero comprar. Mi presupuesto es de 80 mil.', idempotencyKey: 'audit-turn' };
  const result = await run(input);
  assert.deepEqual(result.aiAudit, {
    proposal: { ...proposal, freeText: 'redacted' },
    reviewableProposal: reviewable,
    acceptedData: { necesidades: 'Compra', presupuesto, urgencia: null },
  });
  assert.deepEqual(result.context.presupuesto, presupuesto);
  assert.deepEqual(await run(input), result);
  assert.equal(calls, 1);
  const { rows } = await pool.query('SELECT turn_result FROM messages WHERE conversation_id = $1 AND role = $2', [first, 'assistant']);
  assert.deepEqual(rows, [{ turn_result: result }]);
});
