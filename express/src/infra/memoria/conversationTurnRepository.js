import { randomUUID } from 'node:crypto';

// El historial y el contexto se mantienen privados al adaptador.
export function createMemoryConversationTurnRepository(initialConversations = []) {
  const conversations = new Map(initialConversations.map((item) => [item.id, structuredClone({
    context: null, messages: [], ...item, version: '0',
  })]));
  return {
    async loadTurn(id, { maxMessages = 40 } = {}) {
      const item = conversations.get(id);
      if (!item) return null;
      return structuredClone({ ...item, messages: item.messages.slice(-maxMessages).map(({ role, content }) => ({ role, content })) });
    },
    async saveTurn({ conversationId, version, leadContent, assistantContent, context, turnAt, turnResult }) {
      const item = conversations.get(conversationId);
      if (!item || item.version !== version) return null;
      const leadMessage = { id: randomUUID(), conversationId, role: 'lead', content: leadContent, createdAt: new Date(turnAt) };
      const assistantMessage = { id: randomUUID(), conversationId, role: 'assistant', content: assistantContent, createdAt: new Date(turnAt.getTime() + 1), turnResult: structuredClone(turnResult) };
      item.context = structuredClone(context);
      item.messages.push(leadMessage, assistantMessage);
      item.version = String(Number(item.version) + 1);
      const { turnResult: ignored, ...publicAssistant } = assistantMessage;
      return structuredClone({ leadMessage, assistantMessage: publicAssistant, context: item.context });
    },
  };
}
