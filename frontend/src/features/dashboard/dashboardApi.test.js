import assert from 'node:assert/strict';
import test from 'node:test';
import { dashboardApi, leadLabel, loadLeadOverview } from './dashboardApi.js';

test('lead label works for leads without a name', () => {
  assert.equal(leadLabel({ name: 'Camila', email: 'camila@example.com' }), 'Camila');
  assert.equal(leadLabel({ name: null, email: 'camila@example.com', phone: '555123' }), 'camila@example.com');
  assert.equal(leadLabel({ name: null, email: null, phone: '555123' }), '555123');
  assert.equal(leadLabel({ name: null, email: null, phone: null }), 'Interesado sin nombre');
});

test('uses latest persisted decision and leaves missing history pending', async () => {
  const leads = Array.from({ length: 2000 }, (_, index) => ({ id: String(index), latestQualification: null }));
  leads[0].latestQualification = { decision: 'qualified', score: 35, ruleSetVersion: 2 };
  leads[2].latestQualification = { decision: 'not_qualified' };
  leads[3].latestQualification = { decision: 'pending' };
  const paths = [];
  const api = dashboardApi('test-token', () => {}, async (path) => {
    paths.push(path);
    return Response.json(leads);
  });
  const overview = await loadLeadOverview(api);
  assert.deepEqual(paths, ['/api/leads?include=latestQualification']);
  assert.deepEqual(overview.counts, { total: 2000, qualified: 1, pending: 1998 });
  assert.equal(overview.leads[0].score, 35);
  assert.equal(overview.leads[0].ruleSetVersion, 2);
});

test('keeps total but does not invent counts when history cannot be read', async () => {
  const overview = await loadLeadOverview({
    listLeads: async () => [{ id: 'a' }],
    listLeadsWithQualification: async () => { throw new Error('unavailable'); },
  });
  assert.equal(overview.leads[0].decision, null);
  assert.deepEqual(overview.counts, { total: 1, qualified: null, pending: null });
});

test('registers leads and returns the original chat turn response', async () => {
  const requests = [];
  const turn = { context: { presupuesto: { monto: 0, moneda: null } }, missingFields: ['presupuesto'] };
  const registrationId = 'bc500505-4c5c-4ec4-8678-654e9e29afd6';
  const api = dashboardApi('demo-token', () => {}, async (path, options) => {
    requests.push([path, options.method, options.headers.Authorization, JSON.parse(options.body), options.headers['Idempotency-Key']]);
    if (requests.length === 1) return new Response(null, { status: 500 });
    return Response.json(path.endsWith('/turn') ? turn : {});
  });
  const lead = { name: 'Ana', budgetAmount: 0, budgetCurrency: null, channel: 'form', formId: 'form-id' };
  await api.createLead(lead, registrationId);
  assert.deepEqual(await api.sendMessage('conversation-id', 'Hola'), turn);
  const turnKey = requests[2][4];
  assert.match(turnKey, /^[0-9a-f-]{36}$/);
  assert.notEqual(turnKey, registrationId);
  assert.deepEqual(requests, [
    ['/api/leads', 'POST', 'Bearer demo-token', lead, registrationId],
    ['/api/leads', 'POST', 'Bearer demo-token', lead, registrationId],
    ['/api/conversations/conversation-id/turn', 'POST', 'Bearer demo-token', { content: 'Hola' }, turnKey],
  ]);
});

test('401 ends the session, while a 503 in chat explains the assistant dependency', async () => {
  let expired = 0;
  const api = dashboardApi('demo-token', () => { expired += 1; },
    async () => new Response(null, { status: 401 }));
  await assert.rejects(() => api.listLeads(), { status: 401 });
  assert.equal(expired, 1);
  const offline = dashboardApi('demo-token', () => {}, async () => new Response(null, { status: 503 }));
  await assert.rejects(() => offline.sendMessage('conversation-id', 'Hola'), /asistente.*no está disponible/i);
});

test('reintenta un fallo de transporte del turno con la misma clave de idempotencia', async () => {
  const keys = [];
  const api = dashboardApi('test-token', () => {}, async (_url, options) => {
    keys.push(options.headers['Idempotency-Key']);
    if (keys.length === 1) throw new TypeError('sin respuesta');
    return Response.json({ assistantMessage: 'ok' });
  });
  assert.deepEqual(await api.sendMessage('conversation', 'Hola'), { assistantMessage: 'ok' });
  assert.equal(keys.length, 2);
  assert.match(keys[0], /^[0-9a-f-]{36}$/);
  assert.equal(keys[1], keys[0]);
});
