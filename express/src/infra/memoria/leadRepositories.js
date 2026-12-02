import { randomUUID } from 'node:crypto';
import { LeadRegistrationConflictError } from '../../domain/leads/createLead.js';
import { createMemoryRequalificationQueueRepository } from './requalificationQueueRepository.js';

const clone = (value) => value == null ? null : structuredClone(value);
const uuid = (value) => typeof value === 'string' ? value.toLowerCase() : value;
const sameId = (a, b) => uuid(a) === uuid(b);
const ascending = (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);
const descending = (a, b) => -ascending(a, b);
const checkError = (message) => Object.assign(new Error(message), { code: '23514' });
const validText = (value, max) => value == null || (typeof value === 'string' && [...value].length <= max && /\S/u.test(value));
function validateLead(lead) {
  if (!validText(lead.name, 120) || !validText(lead.email, 254) || !validText(lead.phone, 40) ||
      !validText(lead.needs, 2000) || !validText(lead.urgency, 300) || !validText(lead.zone, 120) || !validText(lead.financing, 120) ||
      (lead.channel != null && !['form', 'simulated_messaging'].includes(lead.channel)) ||
      (lead.formId != null && lead.channel !== 'form') ||
      (lead.budgetCurrency != null && !['ARS', 'USD'].includes(lead.budgetCurrency)) ||
      (lead.budgetCurrency != null && lead.budgetAmount == null) ||
      (lead.budgetAmount != null && (typeof lead.budgetAmount !== 'number' || !Number.isFinite(lead.budgetAmount) || lead.budgetAmount < 0 || lead.budgetAmount > 1_000_000_000_000)) ||
      (lead.customChecks != null && (typeof lead.customChecks !== 'object' || Array.isArray(lead.customChecks)))) {
    throw checkError('Datos de lead inválidos.');
  }
}
function validateMessage(role, content) {
  if (!['lead', 'assistant'].includes(role) || typeof content !== 'string' || !content.trim() || [...content].length > 4000) {
    throw checkError('Mensaje inválido.');
  }
}

export function createMemoryLeadRepositories(state) {
  const { campaigns, users, channels, forms, leads, conversations, messages, assignments, ruleSets, qualifications } = state;
  const fields = ['name', 'email', 'phone', 'campaignId', 'channel', 'formId', 'needs', 'zone', 'financing', 'budgetAmount', 'budgetCurrency', 'urgency'];
  const factKeys = ['email', 'phone', 'needs', 'urgency', 'zone', 'financing', 'customChecks', 'budgetAmount', 'budgetCurrency'];
  const facts = (lead) => Object.fromEntries(factKeys.map((key) => [key, clone(lead[key])]));
  const canRead = (id, actor) => actor?.role !== 'vendedor' || [...assignments.values()].some((a) => sameId(a.leadId, id) && sameId(a.sellerId, actor.id));
  const conversationView = ({ id, leadId, createdAt }) => clone({ id, leadId, createdAt });
  const messageView = ({ id, conversationId, role, content, createdAt }) => clone({ id, conversationId, role, content, createdAt });
  const byLead = (id) => [...qualifications.values()].filter((item) => sameId(item.leadId, id)).sort(descending);

  const leadRepository = {
    async canAccessLead(id, actor) { return Boolean(actor?.id && [...assignments.values()].some((item) => sameId(item.leadId, id) && sameId(item.sellerId, actor.id))); },
    async canAccessConversation(id, actor) { const item = conversations.get(id); return !!item && this.canAccessLead(item.leadId, actor); },
    async createLeadFromForm(formId, input) {
      formId = uuid(formId);
      const form = forms.get(formId);
      if (!form || (form.campaignId && !channels.get(form.campaignId)?.has('form'))) return false;
      await this.createLead({ ...input, campaignId: form.campaignId, channel: 'form', formId });
      return true;
    },
    async createLead(input, registrationId) {
      registrationId = uuid(registrationId);
      const values = Object.fromEntries(fields.map((key) => [key, input[key] ?? null]));
      validateLead(values);
      if (values.campaignId) values.campaignId = values.campaignId.toLowerCase();
      if (values.formId) values.formId = values.formId.toLowerCase();
      const form = values.formId && forms.get(values.formId);
      if ((values.campaignId && !campaigns.has(values.campaignId)) || (values.formId && !form) ||
        (form && values.campaignId && form.campaignId !== values.campaignId) ||
        (values.campaignId && values.channel && !channels.get(values.campaignId)?.has(values.channel))) return null;
      const previous = registrationId && leads.get(registrationId);
      if (previous) {
        if (fields.some((key) => previous[key] !== values[key])) throw new LeadRegistrationConflictError('La clave de registro ya fue usada con otros datos.');
        return clone(previous);
      }
      const row = { id: registrationId ?? randomUUID(), ...values, customChecks: {}, status: 'nuevo', createdAt: new Date() };
      leads.set(row.id, row); return clone(row);
    },
    async listLeads(actor, { includeLatestQualification = false } = {}) {
      const visible = [...leads.values()].filter((item) => canRead(item.id, actor)).sort(ascending);
      if (!includeLatestQualification) return clone(visible);
      return clone(visible.map((lead) => {
        const latest = byLead(lead.id)[0];
        const latestQualification = latest ? { decision: latest.decision, score: latest.score, ruleSetVersion: latest.ruleSetVersion } : null;
        return { ...lead, latestQualification };
      }));
    },
    async getLead(id, actor) { return canRead(id, actor) ? clone(leads.get(id)) : null; },
    async createConversation(leadId) {
      leadId = uuid(leadId);
      if (!leads.has(leadId)) return null;
      const item = { id: randomUUID(), leadId, createdAt: new Date(), context: null, version: '0' };
      conversations.set(item.id, item); return conversationView(item);
    },
    async listConversations(id, actor) { return leads.has(id) && canRead(id, actor) ? [...conversations.values()].filter((c) => sameId(c.leadId, id)).sort(ascending).map(conversationView) : null; },
    async getConversation(id, actor) { const item = conversations.get(id); return item && canRead(item.leadId, actor) ? conversationView(item) : null; },
    async getConversationContext(id) { const item = conversations.get(id); return item ? { context: clone(item.context) } : null; },
    async createMessage(conversationId, { role, content }) {
      conversationId = uuid(conversationId);
      if (!conversations.has(conversationId)) return null;
      validateMessage(role, content);
      const item = { id: randomUUID(), conversationId, role, content, createdAt: new Date(), turnResult: null };
      messages.set(item.id, item); return messageView(item);
    },
    async listMessages(id, { includeTurnResult = false, actor } = {}) {
      const conversation = conversations.get(id);
      if (!conversation || !canRead(conversation.leadId, actor)) return null;
      return [...messages.values()].filter((m) => sameId(m.conversationId, id)).sort(ascending).map((m) => ({ ...messageView(m), ...(includeTurnResult ? { turnResult: clone(m.turnResult) } : {}) }));
    },
    async getMessage(conversationId, messageId, actor) {
      const conversation = conversations.get(conversationId); const message = messages.get(messageId);
      return conversation && canRead(conversation.leadId, actor) && sameId(message?.conversationId, conversationId) ? messageView(message) : null;
    },
  };
  const conversationTurnRepository = {
    async loadTurn(id, { maxMessages = 40 } = {}) {
      const item = conversations.get(id); if (!item) return null;
      const lead = leads.get(item.leadId);
      return clone({ id: item.id, leadId: item.leadId, context: item.context, version: item.version,
        name: lead.name, email: lead.email, phone: lead.phone, needs: lead.needs, budgetAmount: lead.budgetAmount, budgetCurrency: lead.budgetCurrency, urgency: lead.urgency,
        messages: [...messages.values()].filter((m) => sameId(m.conversationId, id)).sort(ascending).slice(-maxMessages).map(({ role, content }) => ({ role, content })) });
    },
    async saveTurn({ conversationId, version, leadContent, assistantContent, context, turnAt, turnResult }) {
      conversationId = uuid(conversationId);
      const item = conversations.get(conversationId); if (!item || item.version !== version) return null;
      validateMessage('lead', leadContent);
      validateMessage('assistant', assistantContent);
      const leadMessage = { id: randomUUID(), conversationId, role: 'lead', content: leadContent, createdAt: new Date(turnAt), turnResult: null };
      const assistantMessage = { id: randomUUID(), conversationId, role: 'assistant', content: assistantContent, createdAt: new Date(turnAt.getTime() + 1), turnResult: clone(turnResult) };
      // Los clones se calculan antes de modificar el estado para evitar escrituras parciales.
      const nextContext = clone(context);
      messages.set(leadMessage.id, leadMessage); messages.set(assistantMessage.id, assistantMessage);
      item.context = nextContext; item.version = String(Number(item.version) + 1);
      return { leadMessage: messageView(leadMessage), assistantMessage: messageView(assistantMessage), context: clone(nextContext) };
    },
  };
  const requalificationQueueRepository = createMemoryRequalificationQueueRepository(state);
  const qualificationRepository = {
    async updateLead(id, merge) {
      id = uuid(id);
      const lead = leads.get(id); if (!lead) return null;
      const next = merge(facts(lead));
      const update = { needs: next.needs, urgency: next.urgency, zone: next.zone ?? null, financing: next.financing ?? null, customChecks: clone(next.customChecks ?? {}), budgetAmount: next.budgetAmount ?? lead.budgetAmount, budgetCurrency: next.budgetCurrency };
      validateLead({ ...lead, ...update });
      Object.assign(lead, update); return { id, ...facts(lead) };
    },
    async updateLeadFromConversation(id, conversationId, merge) { return conversations.has(conversationId) && sameId(conversations.get(conversationId).leadId, id) ? this.updateLead(id, merge) : null; },
    async createRuleSet({ threshold, discardThreshold = null, name = null, status = 'active', rules }) {
      const copiedRules = clone(rules);
      if (status === 'active') for (const row of ruleSets.values()) if (row.status === 'active') row.status = 'archived';
      const row = { version: ruleSets.size + 1, name: name ?? 'Regla personalizada', status, threshold, discardThreshold, rules: copiedRules, createdAt: new Date() };
      ruleSets.set(row.version, row); return clone(row);
    },
    async listRuleSets() { return clone([...ruleSets.values()].sort((a, b) => b.version - a.version)); },
    async getRuleSet(version) { const row = ruleSets.get(version); return row ? clone(row) : null; },
    async listLeadIdsForRequalification() { return [...leads.values()].sort(ascending).map((lead) => lead.id); },
    async activateRuleSet(version) {
      const row = ruleSets.get(version); if (!row) return null;
      for (const other of ruleSets.values()) if (other.status === 'active' && other !== row) other.status = 'archived';
      row.status = 'active'; return clone(row);
    },
    async recordQualification(id, version, evaluate, operationId) {
      if (operationId && qualifications.has(operationId)) return clone(qualifications.get(operationId));
      const lead = leads.get(id); const ruleSet = ruleSets.get(version); if (!lead || !ruleSet) return null;
      const { decision, score, breakdown } = evaluate(facts(lead), clone({ threshold: ruleSet.threshold, discardThreshold: ruleSet.discardThreshold, rules: ruleSet.rules }));
      if (!['pending', 'qualified', 'review', 'not_qualified'].includes(decision) || (decision === 'pending') !== (score == null) || !Array.isArray(breakdown)) throw checkError('Calificación inválida.');
      const row = { id: randomUUID(), leadId: uuid(id), ruleSetVersion: version, decision, score, breakdown: clone(breakdown), createdAt: new Date() };
      qualifications.set(operationId ?? row.id, row); return clone(row);
    },
    async listQualifications(id, actor) { return leads.has(id) && canRead(id, actor) ? clone(byLead(id)) : null; },
    enqueueRequalificationJob: (input) => requalificationQueueRepository.enqueueJob(input),
    getRequalificationJob: (jobId) => requalificationQueueRepository.getJob(jobId),
  };
  const assignmentRepository = {
    async get(id) { const row = assignments.get(id); return row ? assignmentView(row) : null; },
    async list(sellerId) { return [...assignments.values()].filter((a) => sellerId == null || sameId(a.sellerId, sellerId)).sort((a, b) => b.assignedAt - a.assignedAt || a.id.localeCompare(b.id)).map(assignmentView); },
    async eligible() {
      const eligibleLeads = [...leads.values()].filter((l) => l.status !== 'cerrado' && byLead(l.id)[0]?.decision === 'qualified' && ![...assignments.values()].some((a) => a.leadId === l.id)).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .map((l) => ({ id: l.id, name: l.name, email: l.email, phone: l.phone, score: byLead(l.id)[0].score }));
      const sellers = [...users.values()].filter((u) => u.role === 'vendedor' && u.status === 'active').sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map(({ id, name }) => ({ id, name }));
      return clone({ leads: eligibleLeads, sellers });
    },
    async assign({ leadId, sellerId, assignedBy }) {
      leadId = uuid(leadId); sellerId = uuid(sellerId); assignedBy = uuid(assignedBy);
      const lead = leads.get(leadId); if (!lead) return { kind: 'not_found' };
      const previous = [...assignments.values()].find((a) => a.leadId === leadId); if (previous) return { kind: 'existing', row: assignmentView(previous) };
      const q = byLead(leadId)[0]; if (lead.status === 'cerrado' || q?.decision !== 'qualified') return { kind: 'not_qualified' };
      const seller = users.get(sellerId); if (!seller || seller.role !== 'vendedor' || seller.status !== 'active') return { kind: 'invalid_seller' };
      if (!users.has(assignedBy)) { const error = new Error('Foreign key violation'); error.code = '23503'; throw error; }
      const row = { id: randomUUID(), leadId, sellerId, assignedBy, qualificationId: q.id, assignedAt: new Date(), firstContactAt: null, notificationStatus: 'pending', attempts: 0, notificationSentAt: null };
      assignments.set(row.id, row); lead.status = 'asignado'; return { kind: 'created', row: { id: row.id } };
    },
    async claim(id) {
      const row = assignments.get(id); const user = row && users.get(row.sellerId);
      if (!row || !['pending', 'failed'].includes(row.notificationStatus) || row.attempts >= 3 || user?.role !== 'vendedor' || user.status !== 'active') return null;
      row.notificationStatus = 'sending'; row.attempts++; return { ...assignmentView(row), sellerEmail: user.email };
    },
    async settle(id, status) { const row = assignments.get(id); if (row?.notificationStatus === 'sending') { row.notificationStatus = status; row.notificationSentAt = status === 'sent' ? new Date() : null; } },
    async recordFirstContact(id, sellerId) { const row = assignments.get(id); if (!row || !sameId(row.sellerId, sellerId)) return null; row.firstContactAt ??= new Date(Math.max(Date.now(), row.assignedAt.getTime())); return assignmentView(row); },
  };
  function assignmentView(row) {
    const lead = leads.get(row.leadId); const seller = users.get(row.sellerId); const q = qualifications.get(row.qualificationId);
    return clone({ id: row.id, leadId: row.leadId, leadName: lead.name, leadEmail: lead.email, leadPhone: lead.phone, needs: lead.needs,
      campaignName: campaigns.get(lead.campaignId)?.name ?? null, sellerId: row.sellerId, sellerName: seller.name,
      score: q.score, ruleSetVersion: q.ruleSetVersion, qualificationId: q.id, assignedAt: row.assignedAt,
      firstContactAt: row.firstContactAt, responseSeconds: row.firstContactAt ? Math.floor((row.firstContactAt - row.assignedAt) / 1000) : null,
      notificationStatus: row.notificationStatus, attempts: row.attempts, notificationSentAt: row.notificationSentAt });
  }
  return { leadRepository, conversationTurnRepository, qualificationRepository, assignmentRepository, requalificationQueueRepository };
}
