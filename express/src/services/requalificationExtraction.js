import { createHash, randomUUID } from 'node:crypto';
import { contextFromLead } from '../domain/ai/runConversationTurn.js';
import { validateT4Completion } from '../validators/t4Completion.js';

export function createRequalificationExtraction(aiGateway, qualificationRepository) {
  if (!aiGateway) return null;
  return async function extract(leadId, idempotencyKey) {
    const lead = await qualificationRepository.loadHistoricalLead(leadId);
    if (!lead) throw Object.assign(new Error('Lead no encontrado.'), { code: 'LEAD_NOT_FOUND' });
    const context = contextFromLead(lead);
    const input = {
      task: 'real_estate_assistance', lane: 'batch', context,
      messages: [{ role: 'lead', content: lead.lastMessage || lead.needs || 'Consulta inmobiliaria histórica.' }],
      json_schema: { $ref: 'urn:leadqual:ai:result:v1' }, max_tokens: 1024,
    };
    const requestKey = createHash('sha256').update(JSON.stringify([idempotencyKey ?? randomUUID(), input])).digest('hex');
    const body = await aiGateway.structuredCompletion(input, {
      idempotencyKey: requestKey, deadline: new Date(Date.now() + 10_000).toISOString(),
    });
    const validated = validateT4Completion(body, context);
    if (!validated) throw Object.assign(new Error('Extracción histórica inválida.'), { code: 'INVALID_RESPONSE' });
    const extracted = validated.response.data.extracted_data;
    return facts => {
      if (facts.version !== lead.version) return facts;
      const budget = extracted.presupuesto;
      const useBudget = facts.budgetAmount === null && budget?.moneda;
      return {
        ...facts,
        needs: facts.needs ?? extracted.necesidades,
        urgency: facts.urgency ?? extracted.urgencia,
        budgetAmount: useBudget ? budget.monto : facts.budgetAmount,
        budgetCurrency: useBudget ? budget.moneda : facts.budgetCurrency,
      };
    };
  };
}
