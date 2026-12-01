import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryConversationTurnRepository } from '../../src/infra/memoria/conversationTurnRepository.js';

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
