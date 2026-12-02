import { validateT4Completion } from '../../src/validators/t4Completion.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryConversationTurnRepository } from '../../src/infra/memoria/conversationTurnRepository.js';
import { makeRunConversationTurn } from '../../src/domain/ai/runConversationTurn.js';

test('repositorio de turnos en memoria conserva versión, mensajes y contexto', async () => {
  const repo = createMemoryConversationTurnRepository([{ id: 'conversation', leadId: 'lead' }]);
  const snapshot = await repo.loadTurn('conversation');
  const input = { conversationId: 'conversation', version: snapshot.version, leadContent: 'Hola', assistantContent: 'Buen día', context: { needs: 'casa' }, turnAt: new Date(), turnResult: {} };
  const results = await Promise.all(Array.from({ length: 50 }, () => repo.saveTurn(input)));
  assert.equal(results.filter(Boolean).length, 1);
  const saved = await repo.loadTurn('conversation');
  assert.deepEqual(saved.messages.map((message) => message.role), ['lead', 'assistant']);
  assert.deepEqual(saved.context, { needs: 'casa' });
  assert.equal(await repo.loadTurn('missing'), null);
});

test('caso de uso de turno utiliza el adaptador de memoria y gateway simulado', async () => {
  const repository = createMemoryConversationTurnRepository([{ id: 'c1', leadId: 'l1' }]);
  const run = makeRunConversationTurn({ validateCompletion: validateT4Completion,
    conversationTurnRepository: repository,
    aiGateway: { structuredCompletion: async () => ({
      data: { assistant_message: '¿Qué buscás?', extracted_data: { contacto: null, necesidades: null, presupuesto: null, urgencia: null }, summary: 'Resumen', next_question_key: null, missing_fields: [] },
      usage: { input_tokens: 1, output_tokens: 1 }, model: 'fake', latency_ms: 0,
    }) },
  });
  const result = await run({ conversationId: 'c1', content: 'Hola' });
  assert.equal(result.assistantMessage, '¿Qué buscás?');
  assert.equal((await repository.loadTurn('c1')).messages.length, 2);
});
