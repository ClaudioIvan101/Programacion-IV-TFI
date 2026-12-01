import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID, scryptSync } from 'node:crypto';
import { createApp } from '../../src/app.js';
import { createJwtAuthenticator, createJwtIssuer } from '../../src/infra/jwtAuthenticator.js';
import { makeQualificationUseCases } from '../../src/domain/leads/qualifyLead.js';
import { makeApplyQualificationData } from '../../src/domain/leads/applyQualificationData.js';
import { hashPassword, verifyPassword } from '../../src/infra/passwordHasher.js';
import { createPostgresLeadRepository } from '../../src/infra/leadRepository.js';
import { createPostgresQualificationRepository } from '../../src/infra/qualificationRepository.js';
import { parseSecurityConfig } from '../../src/config/security.js';

const adminId = randomUUID();
const sellerId = randomUUID();
const ownLead = randomUUID();
const foreignLead = randomUUID();
const ownConversation = randomUUID();
const foreignConversation = randomUUID();
const secretHex = 'ab'.repeat(32);

async function start(t, options = {}) {
  const users = new Map([
    [adminId, { id: adminId, role: 'administrador', status: 'active' }],
    [sellerId, { id: sellerId, role: 'vendedor', status: 'active' }],
  ]);
  const authenticate = createJwtAuthenticator({ secretHex, findUserById: async (id) => users.get(id) });
  const app = createApp({ authenticate, ...options });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  const token = createJwtIssuer({ secretHex });
  const tokens = { admin: (await token(adminId)).accessToken, seller: (await token(sellerId)).accessToken };
  return { users, request: (path, { actor = 'admin', body, ...options } = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    ...options, headers: { ...(actor && { Authorization: `Bearer ${tokens[actor] ?? actor}` }), ...(body !== undefined && { 'Content-Type': 'application/json' }), ...options.headers },
    ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  }) };
}

test('JWT protects internal resources, rejects invalid tokens, and rechecks active role', async (t) => {
  let calls = 0;
  const app = await start(t, { campaigns: { list: async () => { calls++; return []; } } });
  for (const actor of [null, 'invalid-token']) assert.equal((await app.request('/campaigns', { actor })).status, 401);
  assert.equal(calls, 0);
  assert.equal((await app.request('/campaigns')).status, 200);
  app.users.get(adminId).status = 'inactive';
  assert.equal((await app.request('/campaigns')).status, 403);
});

test('seller cannot read another assigned lead or its conversation/messages', async (t) => {
  const reads = [];
  const app = await start(t, { leads: {
    listLeads: async (actor) => { assert.equal(actor.id, sellerId); return [{ id: ownLead }]; },
    canAccessLead: async (id, actor) => actor.id === sellerId && id === ownLead,
    canAccessConversation: async (id, actor) => actor.id === sellerId && id === ownConversation,
    getLead: async (id) => { reads.push(id); return { id }; },
    getConversation: async (id) => { reads.push(id); return { id, leadId: ownLead }; },
    listConversations: async () => [], listMessages: async () => [], getMessage: async () => ({}),
  } });
  assert.equal((await app.request(`/leads/${ownLead}`, { actor: 'seller' })).status, 200);
  assert.equal((await app.request(`/leads/${foreignLead}`, { actor: 'seller' })).status, 404);
  assert.equal((await app.request(`/conversations/${ownConversation}/messages`, { actor: 'seller' })).status, 200);
  for (const suffix of ['', '/messages', `/messages/${randomUUID()}`]) {
    assert.equal((await app.request(`/conversations/${foreignConversation}${suffix}`, { actor: 'seller' })).status, 404);
  }
  assert.equal((await app.request('/leads', { actor: 'seller' })).status, 200);
  assert.deepEqual(reads, [ownLead]);
  assert.equal((await app.request('/leads', { actor: 'seller', method: 'POST', body: {} })).status, 403);
});

test('strict scoring boundary rejects undeclared fields in nested positions before persistence', async (t) => {
  let writes = 0;
  const qualification = makeQualificationUseCases({ qualificationRepository: { createRuleSet: async (data) => { writes++; return { version: 1, ...data }; } } });
  const app = await start(t, { qualification });
  const payloads = [
    '{"threshold":10,"rules":[{"type":"hasNeeds","points":10}],"__proto__":{"polluted":true}}',
    '{"threshold":10,"rules":[{"type":"hasNeeds","points":10,"constructor":{"prototype":{"polluted":true}}}]}',
    '{"threshold":10,"rules":[{"type":"urgencyTiers","tiers":[{"key":"now","points":10,"__proto__":{"polluted":true}}]}]}',
  ];
  for (const body of payloads) assert.equal((await app.request('/lead-scoring-rule-sets', { method: 'POST', body, headers: { 'Idempotency-Key': randomUUID() } })).status, 400);
  assert.equal(writes, 0);
  assert.equal(({}).polluted, undefined);
  assert.equal((await app.request('/lead-scoring-rule-sets', { method: 'POST', body: { threshold: 10, rules: [{ type: 'hasNeeds', points: 10 }] } })).status, 201);
});

test('login and AI limits are separate and return retry/rate headers', async (t) => {
  const app = await start(t, { security: { loginLimit: 2, aiLimit: 2 }, auth: { login: async () => null }, leads: { runConversationTurn: async () => ({ assistantMessage: 'ok' }) } });
  for (let i = 0; i < 2; i++) assert.equal((await app.request('/auth/login', { method: 'POST', body: { email: 'a@example.com', password: 'wrong' } })).status, 401);
  const blocked = await app.request('/auth/login', { method: 'POST', body: { email: 'a@example.com', password: 'wrong' } });
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get('retry-after'));
  assert.ok(blocked.headers.get('ratelimit'));
  for (let i = 0; i < 2; i++) assert.equal((await app.request(`/conversations/${ownConversation}/turn`, { method: 'POST', body: { content: 'hello' } })).status, 200);
  assert.equal((await app.request(`/conversations/${ownConversation}/turn`, { method: 'POST', body: { content: 'hello' } })).status, 429);
  assert.equal((await app.request('/health', { actor: null })).status, 200);
});

test('CORS exact origin allowlist supports bearer preflight and Helmet headers even on errors', async (t) => {
  const app = await start(t, { security: { allowedOrigins: ['https://office.example.com'] } });
  const preflight = await app.request('/leads', { actor: null, method: 'OPTIONS', headers: { Origin: 'https://office.example.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,idempotency-key,content-type' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://office.example.com');
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/i);
  for (const origin of ['https://office.example.com.attacker.invalid', 'null', 'https://evil.invalid']) {
    const res = await app.request('/health', { actor: null, headers: { Origin: origin } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.ok(res.headers.get('content-security-policy'));
    assert.equal(res.headers.get('strict-transport-security'), null);
  }
});

test('Argon2id hashes new passwords, preserves long Unicode and legacy scrypt login', async () => {
  const password = '🔐'.repeat(150);
  const encoded = await hashPassword(password);
  assert.match(encoded, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.equal(await verifyPassword(password, encoded), true);
  assert.equal(await verifyPassword(password + 'x', encoded), false);
  const salt = Buffer.alloc(16, 3);
  const legacy = `scrypt$${salt.toString('hex')}$${scryptSync('old-password', salt, 64).toString('hex')}`;
  assert.equal(await verifyPassword('old-password', legacy), true);
  assert.equal(await verifyPassword('wrong', legacy), false);
  for (const malformed of ['invalid', '$argon2id$v=19$m=999999999,t=999999,p=1$bad$bad', '$argon2id$broken']) assert.equal(await verifyPassword(password, malformed), false);
});

test('seller read queries bind ownership and never interpolate actor or resource IDs', async () => {
  const calls = [];
  const db = { query: async (sql, values) => { calls.push({ sql, values }); return { rows: [] }; } };
  const leads = createPostgresLeadRepository(db);
  const actor = { id: sellerId, role: 'vendedor' };
  await leads.listLeads(actor);
  await leads.getLead(ownLead, actor);
  await leads.listConversations(ownLead, actor);
  await leads.getConversation(ownConversation, actor);
  await leads.listMessages(ownConversation, { actor });
  await leads.getMessage(ownConversation, randomUUID(), actor);
  await createPostgresQualificationRepository(db).listQualifications(ownLead, actor);
  for (const { sql, values } of calls) {
    assert.match(sql, /EXISTS .*lead_assignments/s);
    assert.match(sql, /seller_id = \$[123]/);
    assert.equal(values.at(-1), sellerId);
    assert.ok(!sql.includes(sellerId));
  }
});

test('security configuration rejects wildcard origins and nonpositive rate limits', () => {
  for (const allowedOrigins of [['*'], ['null'], ['https://office.example.com/path'], ['https://user:password@office.example.com']]) {
    assert.throws(() => parseSecurityConfig({ allowedOrigins }), /Invalid security configuration/);
  }
  assert.throws(() => parseSecurityConfig({ loginLimit: 0 }), /Invalid security configuration/);
});

async function criterionApp(t) {
  const configurations = new Map();
  let lead = { id: ownLead, customChecks: {}, needs: null, urgency: null, budgetAmount: null, budgetCurrency: null };
  const qualificationRepository = {
    createRuleSet: async (config) => {
      const version = configurations.size + 1;
      configurations.set(version, config);
      return { version, ...config };
    },
    updateLead: async (id, merge) => {
      if (id !== ownLead) return null;
      lead = { ...lead, ...merge(lead) };
      return lead;
    },
    recordQualification: async (id, version, evaluate) => id === ownLead && configurations.has(version)
      ? { leadId: id, ruleSetVersion: version, ...evaluate(lead, configurations.get(version)) } : null,
  };
  return start(t, { qualification: {
    ...makeQualificationUseCases({ qualificationRepository }),
    applyQualificationData: makeApplyQualificationData({ qualificationRepository }),
  } });
}

async function assertCriterionRoundTrip(app, rule) {
  const response = await app.request('/lead-scoring-rule-sets', {
    method: 'POST', body: { threshold: 10, rules: [{ type: 'customCriteria', points: 10, ...rule }] },
  });
  assert.equal(response.status, 201);
  const { version } = await response.json();
  const key = rule.id ?? rule.name;
  const score = async () => {
    const result = await app.request(`/leads/${ownLead}/qualifications`, { method: 'POST', body: { ruleSetVersion: version } });
    assert.equal(result.status, 201);
    return (await result.json()).score;
  };
  assert.equal(await score(), 0, 'Inherited object members must not satisfy an unchecked criterion');
  for (const checked of [true, false]) {
    const updated = await app.request(`/leads/${ownLead}/qualification-data`, {
      method: 'PATCH', body: { customChecks: Object.fromEntries([[key, checked]]) },
    });
    assert.equal(updated.status, 200, `Published criterion key must remain writable: ${key}`);
    const stored = (await updated.json()).customChecks;
    assert.equal(Object.hasOwn(stored, key), true);
    assert.equal(stored[key], checked);
    assert.equal(await score(), checked ? 10 : 0);
  }
}

test('published custom criterion IDs with spaces and Unicode retain writable checks', async (t) => {
  const app = await criterionApp(t);
  for (const id of ['custom 1', 'cliente ágil', 'constructor', '__proto__']) {
    await assertCriterionRoundTrip(app, { id, name: `Criterion for ${id}` });
  }
});

test('published criterion names without IDs retain their full textual fallback keys', async (t) => {
  const app = await criterionApp(t);
  for (const name of ['Visita confirmada: financiación propia', 'Á'.repeat(120)]) {
    await assertCriterionRoundTrip(app, { name });
  }
});

test('custom checks reject nested objects and arrays without global prototype mutation', async (t) => {
  const app = await criterionApp(t);
  for (const customChecks of [
    { 'custom 1': { checked: true } },
    JSON.parse('{"__proto__":{"polluted":true}}'),
    { constructor: { prototype: { polluted: true } } },
    ['custom 1'],
  ]) {
    assert.equal((await app.request(`/leads/${ownLead}/qualification-data`, { method: 'PATCH', body: { customChecks } })).status, 400);
    assert.equal(({}).polluted, undefined);
  }
});
