import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequalificationExtraction } from '../../src/services/requalificationExtraction.js';

test('batch usa T4, conserva los hechos vigentes y no incorpora decisiones del proveedor', async () => {
  const lead = { version: '17', needs: null, urgency: 'Pronto', budgetAmount: null, budgetCurrency: null, lastMessage: 'Quiero alquilar.' };
  const requests = [];
  const extractor = createRequalificationExtraction({
    async structuredCompletion(body, options) {
      requests.push({ body, options });
      return {
        data: {
          assistant_message: 'Gracias', summary: 'Consulta',
          extracted_data: { contacto: null, necesidades: 'Alquiler', urgencia: 'Hoy', presupuesto: { monto: 1000, moneda: 'USD' } },
          next_question_key: null, missing_fields: [],
        },
        usage: { input_tokens: 5, output_tokens: 5 }, model: 'falso', latency_ms: 1,
      };
    },
  }, { loadHistoricalLead: async () => lead });
  const extract = await extractor('fixture-lead', 'same-operation');
  await extractor('fixture-lead', 'same-operation');
  assert.equal(requests[0].body.lane, 'batch');
  assert.deepEqual(requests[0].body.messages, [{ role: 'lead', content: 'Quiero alquilar.' }]);
  assert.equal(requests[0].options.idempotencyKey, requests[1].options.idempotencyKey);
  assert.ok(Date.parse(requests[0].options.deadline) > Date.now());
  assert.deepEqual(extract(lead), { ...lead, needs: 'Alquiler', budgetAmount: 1000, budgetCurrency: 'USD' });
  const changed = { ...lead, version: '25' };
  assert.equal(extract(changed), changed);
});

test('una respuesta inválida en batch llega como error recuperable sin crear una evaluación', async () => {
  const extractor = createRequalificationExtraction({ structuredCompletion: async () => ({ score: 100 }) },
    { loadHistoricalLead: async () => ({ version: '1' }) });
  await assert.rejects(extractor('id'), { code: 'INVALID_RESPONSE' });
});
