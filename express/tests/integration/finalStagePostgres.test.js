import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../../src/app.js';
import { parseAiLimits } from '../../src/config/aiLimits.js';
import { createPostgresAiTurnUsageRepository } from '../../src/infra/aiTurnUsageRepository.js';
import { makeRunConversationTurn } from '../../src/domain/ai/runConversationTurn.js';
import { makeApplyQualificationData } from '../../src/domain/leads/applyQualificationData.js';
import { makeQualificationUseCases } from '../../src/domain/leads/qualifyLead.js';
import { createPostgresPool } from '../../src/infra/postgres.js';
import { createPostgresQualificationRepository } from '../../src/infra/qualificationRepository.js';
import { makeAssignmentUseCases } from '../../src/domain/assignments/assignmentUseCases.js';
import { createPostgresAssignmentRepository } from '../../src/infra/assignmentRepository.js';
import { createPostgresConversationTurnRepository } from '../../src/infra/conversationTurnRepository.js';
import { createSimulatedMessagingAdapter } from '../../src/infra/simulatedMessagingAdapter.js';
import { validateT4Completion } from '../../src/validators/t4Completion.js';

test('etapa 2: captación pública, aislamiento, revisión, reasignación y conversión en PostgreSQL', { timeout: 45_000 }, async t => {
  const { pool, useCases } = await import('../../src/composition.js');
  t.after(() => pool.end());
  const secret = randomBytes(32).toString('hex');
  const insert = async (sql, values) => (await pool.query(sql, values)).rows[0];
  const account = async (role) => insert(
    "INSERT INTO users (name, email, password_hash, role) VALUES ('Evaluación', $1, 'fixture', $2) RETURNING id",
    [randomUUID() + '@example.invalid', role],
  );
  const manager = await account('supervisor');
  const seller = await account('vendedor');
  const replacement = await account('vendedor');
  const campaign = await insert("INSERT INTO campaigns (name, objective) VALUES ($1, 'Prueba de captación') RETURNING id", [randomUUID()]);
  await pool.query("INSERT INTO campaign_channels (campaign_id, channel) VALUES ($1, 'form'), ($1, 'simulated_messaging')", [campaign.id]);
  const form = await insert("INSERT INTO forms (name, campaign_id) VALUES ('Demo', $1) RETURNING id", [campaign.id]);
  const calls = [];
  const repository = createPostgresConversationTurnRepository(pool);
  let liveCalls = 0;
  const run = makeRunConversationTurn({
    budget: { repository: createPostgresAiTurnUsageRepository(pool), limits: parseAiLimits({}) },
    conversationTurnRepository: repository, validateCompletion: validateT4Completion,
    aiGateway: { structuredCompletion() { liveCalls++; throw Object.assign(new Error('Servicio caído'), { code: 'TIMEOUT' }); } },
  });
  const authenticate = async (header) => {
    const id = header?.slice(7);
    if (id === manager.id) return { id, role: 'supervisor', status: 'active' };
    if ([seller.id, replacement.id].includes(id)) return { id, role: 'vendedor', status: 'active' };
    return null;
  };
  const app = createApp({
    ...useCases, authenticate, leads: { ...useCases.leads, authenticate },
    assignments: {
      ...makeAssignmentUseCases({ repository: createPostgresAssignmentRepository(pool), notify(message) {
        calls.push(message);
        return 'sent';
      } }), authenticate,
    },
    publicConversation: {
      ...useCases.publicConversation, runConversationTurn: run,
      messaging: createSimulatedMessagingAdapter({ secret, register: useCases.publicConversation.messaging.register }),
    },
    writeRequestLog() {},
  });
  const server = createServer(app).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const request = (path, { body, token, key, serviceSecret } = {}) => fetch('http://127.0.0.1:' + server.address().port + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(key && { 'Idempotency-Key': key }),
      ...(serviceSecret && { 'X-Messaging-Secret': serviceSecret }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contact = { name: 'Caso sintético', email: 'stage2@example.invalid', needs: 'Alquiler' };
  const formPath = '/public/forms/' + form.id;
  const submission = { body: contact, key: randomUUID() };
  const opened = await request(formPath, submission);
  assert.equal(opened.status, 201);
  assert.equal(opened.headers.get('cache-control'), 'no-store');
  const { conversation: first } = await opened.json();
  const formReplay = await request(formPath, submission);
  assert.deepEqual((await formReplay.json()).conversation, first);
  assert.equal(formReplay.headers.get('cache-control'), 'no-store');
  const webhook = '/public/webhooks/messaging';
  const inbound = { key: randomUUID(), body: { type: 'contact', campaignId: campaign.id, contact } };
  assert.equal((await request(webhook, inbound)).status, 401);
  const messaging = await request(webhook, { ...inbound, serviceSecret: secret });
  assert.equal(messaging.status, 201);
  const { conversation: second } = await messaging.json();
  const duplicate = await request(webhook, { ...inbound, serviceSecret: secret });
  assert.deepEqual((await duplicate.json()).conversation, second);
  assert.notEqual(first.id, second.id);
  const firstPath = '/public/conversations/' + first.id;
  assert.equal((await request(firstPath + '/messages', { token: second.token })).status, 404);
  assert.equal((await request(firstPath + '/messages', { token: manager.id })).status, 404);
  assert.equal((await request(firstPath + '/turn', { token: first.token, body: { content: 'Una consulta' } })).status, 400);
  const publicTurn = { token: first.token, key: randomUUID(), body: { content: 'Una consulta' } };
  const turn = await request(firstPath + '/turn', publicTurn);
  assert.equal(turn.status, 200);
  const human = await turn.json();
  assert.equal(human.humanReviewRequired, true);
  assert.deepEqual(await (await request(firstPath + '/turn', publicTurn)).json(), human);
  assert.equal(liveCalls, 1);
  const arrived = await request(webhook, {
    serviceSecret: secret, key: randomUUID(),
    body: { type: 'message', conversationId: second.id, token: second.token, content: 'Consulta del canal simulado' },
  });
  assert.equal(arrived.status, 200);
  const list = await (await request('/reviews', { token: manager.id })).json();
  const review = list.find(row => row.conversationId === first.id);
  assert.ok(review);
  assert.equal((await request('/reviews', { token: seller.id })).status, 403);
  const resolution = { token: manager.id, body: { response: 'Puedo coordinar una visita.' } };
  const resolvePath = '/reviews/' + review.id + '/resolve';
  assert.equal((await request(resolvePath, resolution)).status, 200);
  assert.equal((await request(resolvePath, resolution)).status, 409);
  const messages = await (await request(firstPath + '/messages', { token: first.token })).json();
  assert.deepEqual(messages.map(row => row.role), ['lead', 'assistant', 'assistant']);
  assert.deepEqual(messages.at(-1), { role: 'assistant', content: resolution.body.response });
  assert.ok(messages.every(row => !('turnResult' in row) && !('aiAudit' in row)));

  const { version } = await useCases.qualification.publishRuleSet({
    threshold: 1, status: 'draft', rules: [{ type: 'hasNeeds', points: 2 }],
  });
  await pool.query("INSERT INTO lead_qualifications (lead_id, rule_set_version, decision, breakdown, created_at) VALUES ($1, $2, 'pending', '[]', now() - interval '1 day')",
    [review.leadId, version]);
  await pool.query("INSERT INTO lead_qualifications (lead_id, rule_set_version, decision, score, breakdown) VALUES ($1, $2, 'qualified', 2, '[]')",
    [review.leadId, version]);
  const assigned = await request('/assignments', { token: manager.id, body: { leadId: review.leadId, sellerId: seller.id } });
  assert.equal(assigned.status, 201);
  const current = await assigned.json();
  assert.match(current.conversationSummary, /Alquiler/);
  const reassign = { token: manager.id, body: { leadId: review.leadId, sellerId: replacement.id } };
  const movePath = '/assignments/' + current.id + '/reassign';
  const moved = await Promise.all([request(movePath, reassign), request(movePath, reassign)]);
  assert.deepEqual(moved.map(result => result.status).sort(), [200, 201]);
  const next = await moved.find(result => result.status === 201).json();
  assert.equal(next.previousAssignmentId, current.id);
  assert.deepEqual(calls.map(message => message.sellerId), [seller.id, replacement.id]);
  assert.equal((await request('/leads/' + review.leadId, { token: seller.id })).status, 404);
  assert.equal((await request('/leads/' + review.leadId, { token: replacement.id })).status, 200);
  const overviewPath = '/leads?include=latestQualification';
  assert.deepEqual(await (await request(overviewPath, { token: seller.id })).json(), []);
  const [visibleLead] = await (await request(overviewPath, { token: replacement.id })).json();
  assert.equal(visibleLead.id, review.leadId);
  assert.deepEqual(visibleLead.latestQualification, { decision: 'qualified', score: 2, ruleSetVersion: version });
  const managerOverview = await (await request(overviewPath, { token: manager.id })).json();
  const { rows: [otherLead] } = await pool.query('SELECT lead_id FROM conversations WHERE id = $1', [second.id]);
  assert.equal(managerOverview.find(row => row.id === otherLead.lead_id).latestQualification, null);
  const [plainLead] = await (await request('/leads', { token: replacement.id })).json();
  assert.equal('latestQualification' in plainLead, false);
  assert.equal((await request(overviewPath + '&include=latestQualification', { token: manager.id })).status, 400);
  assert.equal((await request(overviewPath + '&page=1', { token: manager.id })).status, 400);
  assert.equal((await request('/assignments/' + next.id + '/first-contact', { token: replacement.id, body: {} })).status, 200);
  const history = (await (await request('/assignments', { token: manager.id })).json()).assignments.filter(row => row.leadId === review.leadId);
  assert.equal(history.length, 2);
  assert.equal(history.filter(row => row.supersededAt === null).length, 1);

  const date = new Date().toISOString().slice(0, 10);
  const result = await request('/metrics/conversions?from=' + date + '&to=' + date + '&campaignId=' + campaign.id, { token: manager.id });
  assert.equal(result.status, 200);
  const [row] = await result.json();
  assert.deepEqual([row.captured, row.conversed, row.qualified, row.assigned, row.contacted], [2, 2, 1, 1, 1]);
  assert.equal(row.conversion.assigned, 0.5);
  await pool.query("UPDATE conversations SET public_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [first.id]);
  assert.equal((await request(firstPath + '/messages', { token: first.token })).status, 404);
});

test('la calificación automática en PostgreSQL evita escrituras idénticas y conserva cambios de datos o reglas', async t => {
  const pool = createPostgresPool();
  t.after(() => pool.end());
  const qualificationRepository = createPostgresQualificationRepository(pool);
  const { publishRuleSet, qualifyLead } = makeQualificationUseCases({ qualificationRepository });
  const applyQualificationData = makeApplyQualificationData({ qualificationRepository });
  const rule = { threshold: 1, status: 'draft', rules: [{ type: 'hasNeeds', points: 2 }] };
  const ruleV1 = await publishRuleSet(rule);
  const ruleV2 = await publishRuleSet(rule);
  const { rows: [lead] } = await pool.query("INSERT INTO leads (name, email) VALUES ('Evaluación', 'cierre@example.invalid') RETURNING id");
  const leadVersion = async () => (await pool.query('SELECT xmin::text AS version FROM leads WHERE id = $1', [lead.id])).rows[0].version;
  const update = needs => applyQualificationData({ leadId: lead.id, data: { needs } });
  const automatic = version => qualifyLead(lead.id, version, { reuseUnchanged: true });

  await update('Alquiler');
  const before = await leadVersion();
  const [first, second] = await Promise.all([automatic(ruleV1.version), automatic(ruleV1.version)]);
  assert.deepEqual(second, first);
  assert.equal('automaticFactsHash' in first, false);
  await update('Alquiler');
  assert.equal(await leadVersion(), before);
  assert.deepEqual(await automatic(ruleV1.version), first);

  await update('Compra');
  assert.notEqual(await leadVersion(), before);
  const changed = await automatic(ruleV1.version);
  assert.notEqual(changed.id, first.id);
  assert.equal(changed.score, first.score);
  const newRule = await automatic(ruleV2.version);
  assert.notEqual(newRule.id, changed.id);
  assert.deepEqual(await automatic(ruleV2.version), newRule);

  const manual = await qualifyLead(lead.id, ruleV2.version);
  assert.notEqual(manual.id, newRule.id);
  const history = await qualificationRepository.listQualifications(lead.id);
  assert.equal(history.length, 4);
});
