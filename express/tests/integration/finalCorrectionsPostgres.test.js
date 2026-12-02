import assert from 'node:assert/strict';
import { createHash, randomUUID, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../../src/app.js';
import { parseAiLimits } from '../../src/config/aiLimits.js';
import { makeRunConversationTurn } from '../../src/domain/ai/runConversationTurn.js';
import { makeCreateCampaign } from '../../src/domain/campaigns/createCampaign.js';
import { makeListCampaigns } from '../../src/domain/campaigns/listCampaign.js';
import { createPostgresAiTurnUsageRepository } from '../../src/infra/aiTurnUsageRepository.js';
import { createPostgresCampaignRepository } from '../../src/infra/campaignRepository.js';
import { createPostgresConversationTurnRepository } from '../../src/infra/conversationTurnRepository.js';
import { createPostgresReadiness } from '../../src/infra/postgresReadiness.js';
import { createPostgresIdempotencyStore } from '../../src/infra/idempotencyStore.js';
import { transactionalDatabase, withDatabaseTransaction } from '../../src/infra/transaction.js';
import { validateT4Completion } from '../../src/validators/t4Completion.js';

async function fixture(t) {
  process.env.JWT_SECRET_HEX ??= 'ab'.repeat(32);
  const { pool, useCases } = await import(new URL('../../src/composition.js?fixture=' + randomUUID(), import.meta.url));
  t.after(() => pool.end());
  const email = randomUUID() + '@example.invalid';
  const password = 'Clave sintetica del test';
  const salt = Buffer.alloc(16, 5);
  const legacy = `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
  const { rows: [admin] } = await pool.query(
    "INSERT INTO users (name, email, password_hash, role) VALUES ('Evaluación', $1, $2, 'administrador') RETURNING id",
    [email, legacy],
  );
  const token = (await useCases.auth.login({ email, password })).accessToken;
  const { rows: [current] } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [admin.id]);
  assert.match(current.password_hash, /^\$argon2id\$/);
  assert.equal(await useCases.auth.login({ email, password: 'incorrecta' }), null);
  return { pool, admin, token, useCases };
}

async function listen(t, router, token, wrap = app => app) {
  const server = createServer(wrap(router)).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  return (path, { method = 'GET', body, key } = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(key && { 'Idempotency-Key': key }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

test('etapa 1: búsqueda literal y rollback de una escritura antes de confirmar su clave', { timeout: 30000 }, async t => {
  const { pool, token, useCases } = await fixture(t);
  const db = transactionalDatabase(pool);
  const campaignRepository = createPostgresCampaignRepository(db);
  const store = createPostgresIdempotencyStore(db);
  let fail = true;
  const request = await listen(t, createApp({
    ...useCases,
    security: { bulkLimit: 1 },
    campaigns: { ...useCases.campaigns, create: makeCreateCampaign({ campaignRepository }),
      list: makeListCampaigns({ campaignRepository }) },
    idempotencyTransaction: run => withDatabaseTransaction(db, run),
    idempotencyStore: { ...store, async complete(params) {
      if (fail) { fail = false; throw Error('interrupción sintética antes de confirmar'); }
      return store.complete(params);
    } },
  }), token);
  const label = `Evaluación ${randomUUID()} O'Connor 100%_`;
  const key = randomUUID();
  const requestBody = { method: 'POST', body: { name: label, objective: 'Prueba de búsqueda' }, key };
  await (await request('/campaigns', requestBody)).json().then(body => assert.equal(body.error.code, 'INTERNAL_ERROR'));
  const count = async () => (await pool.query('SELECT count(*)::int AS n FROM campaigns WHERE name = $1', [label])).rows[0].n;
  assert.equal(await count(), 0);
  const created = await request('/campaigns', requestBody);
  assert.equal(created.status, 201);
  const saved = await created.json();
  const again = await request('/campaigns', requestBody);
  assert.equal(again.status, 201);
  assert.deepEqual(await again.json(), saved);
  const matching = await request('/campaigns?q=' + encodeURIComponent(label));
  assert.equal(matching.status, 200);
  assert.deepEqual((await matching.json()).data.map(row => row.id), [saved.id]);
  const other = await request('/campaigns?q=' + encodeURIComponent(label + ' SELECT notas'));
  assert.deepEqual((await other.json()).data, []);
  assert.equal(await count(), 1);
  const missingRule = { method: 'POST', body: { ruleSetVersion: 2_147_483_647 } };
  assert.equal((await request('/leads/requalifications', missingRule)).status, 404);
  const limited = await request('/leads/requalification-jobs', missingRule);
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get('Retry-After'));

  const rollback = Error('restaurar registro de migración');
  await assert.rejects(withDatabaseTransaction(db, async () => {
    await db.query('DELETE FROM pgmigrations WHERE name = $1', ['013_create_requalification_queue']);
    assert.equal(await createPostgresReadiness(db)(), false);
    throw rollback;
  }), error => error === rollback);
  assert.equal(await createPostgresReadiness(db)(), true);
  assert.equal((await request('/assignments/' + randomUUID() + '/retry', { method: 'POST', body: { extra: true } })).status, 400);
});

test('etapa 1: cincuenta turnos HTTP simultáneos llaman una vez al fake y guardan una pareja', { timeout: 30000 }, async t => {
  // This file runs as an independent test process.
  const { pool, token, useCases } = await fixture(t);
  const lead = (await pool.query("INSERT INTO leads (name) VALUES ('Lead ficticio') RETURNING id")).rows[0].id;
  const conversation = (await pool.query('INSERT INTO conversations (lead_id) VALUES ($1) RETURNING id', [lead])).rows[0].id;
  const fake = JSON.parse(await readFile(new URL('../../../contracts/examples/valid/response-follow-up.json', import.meta.url), 'utf8'));
  const repository = createPostgresAiTurnUsageRepository(pool);
  const path = '/conversations/' + conversation + '/turn';
  const runConversationTurn = makeRunConversationTurn({
    conversationTurnRepository: createPostgresConversationTurnRepository(pool),
    validateCompletion: validateT4Completion,
    budget: { repository, limits: parseAiLimits({}) },
    aiGateway: { async structuredCompletion() { calls++; await gate; return fake; } },
  });
  let calls = 0;
  const { promise: gate, resolve: finish } = Promise.withResolvers();
  t.after(finish);
  const pending = [];
  let waveStarted = false;
  const request = await listen(t, createApp({ ...useCases, leads: { ...useCases.leads, runConversationTurn } }), token, app => (req, res) => {
    if (waveStarted) return app(req, res);
    pending.push([req, res]);
    if (pending.length === 50) {
      waveStarted = true;
      for (const args of pending) app(...args);
    }
  });
  let rejected = 0;
  const responses = await Promise.all(Array.from({ length: 50 }, async (_, index) => {
    const key = randomUUID();
    const content = 'Mensaje local ' + index;
    const response = await request(path, { method: 'POST', body: { content }, key });
    if (response.status === 409 && ++rejected === 49) finish();
    return { status: response.status, key, content, body: await response.json() };
  }));
  assert.equal(pending.length, 50);
  assert.equal(rejected, 49);
  const winner = responses.find(row => row.status === 200);
  assert.ok(winner);
  const { rows: messages } = await pool.query('SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at', [conversation]);
  assert.deepEqual(messages, [{ role: 'lead', content: winner.content }, { role: 'assistant', content: winner.body.assistantMessage }]);
  const replay = await request(path, { method: 'POST', body: { content: winner.content }, key: winner.key });
  assert.deepEqual(await replay.json(), winner.body);
  assert.equal(calls, 1);
  const { rows: [counts] } = await pool.query(`SELECT
    (SELECT count(*)::int FROM ai_turn_usage WHERE conversation_id = $1) AS usage,
    (SELECT count(*)::int FROM lead_qualifications WHERE lead_id = $2) AS scores`, [conversation, lead]);
  assert.deepEqual(counts, { usage: 1, scores: 0 });

  const key = randomUUID();
  const content = 'Turno interrumpido de prueba';
  const admission = await repository.reserve({ conversationId: conversation, operationKey: key,
    requestHash: createHash('sha256').update(content).digest('hex'),
    usage: { inputTokens: 1, outputTokens: 1, cost: 0 }, limits: parseAiLimits({}) });
  assert.equal(admission.kind, 'reserved');
  await pool.query("UPDATE ai_turn_usage SET dispatch_expires_at = now() - interval '1 second' WHERE id = $1", [admission.id]);
  const result = await request(path, { method: 'POST', body: { content }, key });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).humanReviewRequired, true);
  assert.equal(calls, 1);
});
