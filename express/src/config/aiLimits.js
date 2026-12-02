import { z } from 'zod';

const integer = (max) => z.coerce.number().int().min(1).max(max);
const schema = z.object({
  AI_MAX_TOKENS_PER_CONVERSATION: integer(1_000_000_000).default(500_000),
  AI_MAX_MESSAGES_PER_LEAD: integer(1_000_000).default(40),
  AI_MAX_COST_NANO_USD_PER_LEAD: integer(1_000_000_000_000).default(250_000_000),
  AI_INPUT_NANO_USD_PER_TOKEN: integer(1_000_000).default(250),
  AI_OUTPUT_NANO_USD_PER_TOKEN: integer(1_000_000).default(1500),
});

export function parseAiLimits(env = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error('Configuración de IA inválida: ' + parsed.error.issues.map(({ path }) => path[0]).join(', '));
  }
  const values = parsed.data;
  return {
    tokensPerConversation: values.AI_MAX_TOKENS_PER_CONVERSATION,
    messagesPerLead: values.AI_MAX_MESSAGES_PER_LEAD,
    costPerLead: values.AI_MAX_COST_NANO_USD_PER_LEAD,
    inputPrice: values.AI_INPUT_NANO_USD_PER_TOKEN,
    outputPrice: values.AI_OUTPUT_NANO_USD_PER_TOKEN,
  };
}
