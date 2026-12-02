import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAiLimits } from '../../src/config/aiLimits.js';
import { fitsReservation, reserveFor } from '../../src/domain/ai/turnUsage.js';

test('las variables de cuota se validan sin incluir sus valores en el mensaje', () => {
  const defaults = parseAiLimits({});
  assert.equal(defaults.messagesPerLead, 40);
  assert.equal(defaults.costPerLead, 250000000);
  assert.equal(parseAiLimits({ AI_MAX_TOKENS_PER_CONVERSATION: '20000' }).tokensPerConversation, 20000);
  assert.throws(() => parseAiLimits({ AI_MAX_MESSAGES_PER_LEAD: 'bad-secret' }),
    (error) => error.message.includes('AI_MAX_MESSAGES_PER_LEAD') && !error.message.includes('bad-secret'));
  assert.throws(() => parseAiLimits({ AI_MAX_COST_NANO_USD_PER_LEAD: '0' }), /AI_MAX_COST_NANO_USD_PER_LEAD/);
});

test('reserva dos intentos con bytes UTF-8 y solo permite ajustar hacia abajo', () => {
  const request = { messages: [{ content: 'Ó 🌎' }], max_tokens: 1024 };
  const { inputTokenLimit, usage } = reserveFor(request, parseAiLimits({}));
  assert.equal(inputTokenLimit, Buffer.byteLength(JSON.stringify(request)) * 2 + 8192);
  assert.equal(usage.inputTokens, inputTokenLimit * 2);
  assert.equal(usage.outputTokens, 2048);
  assert.equal(usage.cost, usage.inputTokens * 250 + usage.outputTokens * 1500);
  assert.equal(fitsReservation(usage, usage), true);
  assert.equal(fitsReservation({ ...usage, outputTokens: 2049 }, usage), false);
});
