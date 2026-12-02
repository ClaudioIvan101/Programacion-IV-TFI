import test from 'node:test';
import assert from 'node:assert/strict';
import { publicCapture, publicConversation } from './publicCapture.js';

test('public browser sends only contact fields and never supplies an operator token', async () => {
  const requests = [];
  const api = publicCapture('form-id', async (path, options) => {
    requests.push({ path, ...options });
    return new Response(JSON.stringify(options.method === 'POST' ? { received: true } : { name: 'Alquileres' }));
  });
  assert.deepEqual(await api.load(), { name: 'Alquileres' });
  await api.submit({ name: ' Ana ', email: ' ana@example.invalid ', phone: '', needs: ' ', campaignId: 'other' });
  assert.equal(requests[1].path, '/api/public/forms/form-id');
  assert.deepEqual(JSON.parse(requests[1].body), { name: 'Ana', email: 'ana@example.invalid' });
  assert.deepEqual(requests[1].headers, { 'Content-Type': 'application/json' });
  await assert.rejects(api.submit({ name: 'Ana', email: '', phone: '' }), /correo o teléfono/i);
  assert.equal(requests.length, 2);
});

test('public chat sends the capability only in Authorization and a stable turn key', async () => {
  const requests = [];
  const conversation = publicConversation({ id: 'fixture', token: 'local-capability' }, async (path, options) => {
    requests.push({ path, ...options });
    return new Response(JSON.stringify(options.method === 'GET' ? [] : { assistantMessage: 'Hola', humanReviewRequired: false }));
  });
  assert.deepEqual(await conversation.messages(), []);
  assert.equal((await conversation.turn('Hola', 'same-key')).assistantMessage, 'Hola');
  assert.equal(requests[1].path, '/api/public/conversations/fixture/turn');
  assert.equal(requests[1].headers.Authorization, 'Bearer local-capability');
  assert.equal(requests[1].headers['Idempotency-Key'], 'same-key');
});
