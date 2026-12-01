import { Router } from 'express';
import { z } from 'zod';
import { InvalidQualificationDataError } from '../domain/leads/applyQualificationData.js';
import { validateRuleSet, InvalidRuleSetError } from '../domain/leads/qualifyLead.js';
import { requireUserRole } from '../middlewares/requireUserRole.js';

const id = z.string().uuid();
const text = (max) => z.string().trim().min(1).max(max)
  .refine((value) => value.isWellFormed() && !value.includes('\0'));
const customCheckKey = z.string().min(1).max(120)
  .refine((value) => value.trim().length > 0 && value.isWellFormed() && !value.includes('\0'));
// Criterion IDs and name fallbacks are user-defined text, not ASCII identifiers.
// Validate every own entry before constructing data properties: record parsers
// may otherwise skip __proto__ and silently accept an invalid object value.
const customChecks = z.custom((value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.entries(value).every(([key, checked]) => customCheckKey.safeParse(key).success && typeof checked === 'boolean'))
  .transform((value) => Object.fromEntries(Object.entries(value)));
const qualificationData = z.strictObject({
  needs: text(2000).nullish(),
  urgency: text(300).nullish(),
  zone: text(120).nullish(),
  financing: text(120).nullish(),
  customChecks: customChecks.nullish(),
  budgetAmount: z.number().min(0).max(1_000_000_000_000).nullish(),
  budgetCurrency: z.enum(['ARS', 'USD']).nullish(),
});

const noop = (_req, _res, next) => next();

export function createQualificationRouter({
  authenticate, applyQualificationData, publishRuleSet, listRuleSets, activateRuleSet, qualifyLead, listQualifications,
  canAccessLead,
  idempotency = noop,
}) {
  const router = Router();

  // Solo un administrador activo puede acceder a las operaciones nuevas.
  const protect = requireUserRole(authenticate ?? (async () => null), 'administrador');
  const readHistory = requireUserRole(authenticate ?? (async () => null), 'administrador', 'supervisor', 'vendedor');
  const validateRuleSetBody = (req, res, next) => {
    if (Object.keys(req.query).length) return res.status(400).json({ error: 'Datos inválidos.' });
    if (!req.is('application/json')) return res.status(415).json({ error: 'El cuerpo debe enviarse como application/json.' });
    try {
      res.locals.ruleSet = validateRuleSet(req.body);
      return next();
    } catch (error) {
      if (error instanceof InvalidRuleSetError) return res.status(400).json({ error: error.message });
      throw error;
    }
  };

  // Se valida la solicitud antes de delegar reglas de negocio y persistencia.
  const validate = (schema, handle) => async (req, res) => {
    if (Object.keys(req.query).length || Object.values(req.params).some((value) => !id.safeParse(value).success)) {
      return res.status(400).json({ error: 'Datos inválidos.' });
    }
    if (!schema) return handle(req, res);
    if (req.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return res.status(415).json({ error: 'El cuerpo debe enviarse como application/json.' });
    }
    const body = schema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'Datos inválidos.' });
    return handle(req, res, body.data);
  };

  async function saveFacts(req, res, data) {
    try {
      const result = await applyQualificationData({ ...req.params, data });
      return result ? res.json(result) : res.status(404).json({ error: 'Lead o conversación no encontrados.' });
    } catch (error) {
      if (error instanceof InvalidQualificationDataError) return res.status(400).json({ error: error.message });
      throw error;
    }
  }

  router.patch('/leads/:leadId/conversations/:conversationId/qualification-data', protect, validate(qualificationData, saveFacts));
  router.patch('/leads/:leadId/qualification-data', protect, validate(qualificationData, saveFacts));

  // Se publica una versión nueva para que el historial conserve las reglas que se usaron.
  router.get('/lead-scoring-rule-sets', protect, validate(null, async (_req, res) => {
    return res.json(await listRuleSets());
  }));

  router.post('/lead-scoring-rule-sets', protect, validateRuleSetBody, idempotency, async (req, res) => {
    try {
      const ruleSet = await publishRuleSet(res.locals.ruleSet);
      return res.status(201).json(ruleSet);
    } catch (error) {
      if (error instanceof InvalidRuleSetError) return res.status(400).json({ error: error.message });
      throw error;
    }
  });

  router.post('/lead-scoring-rule-sets/:version/activate', protect, idempotency, async (req, res) => {
    if (Object.keys(req.query).length || !/^\d+$/.test(req.params.version)) {
      return res.status(400).json({ error: 'Datos inválidos.' });
    }
    const version = Number(req.params.version);
    if (!Number.isInteger(version) || version < 1 || version > 2_147_483_647) {
      return res.status(400).json({ error: 'Datos inválidos.' });
    }
    const activated = await activateRuleSet?.(version);
    return activated ? res.json(activated) : res.status(404).json({ error: 'Versión de reglas no encontrada.' });
  });

  const qualificationRequest = z.strictObject({ ruleSetVersion: z.number().int().min(1).max(2_147_483_647) });
  router.post('/leads/:leadId/qualifications', protect, idempotency, validate(qualificationRequest, async (req, res, body) => {
    const result = await qualifyLead(req.params.leadId, body.ruleSetVersion);
    return result ? res.status(201).json(result) : res.status(404).json({ error: 'Lead o versión de reglas no encontrados.' });
  }));

  router.get('/leads/:leadId/qualifications', readHistory, validate(null, async (req, res) => {
    const actor = res.locals.actor;
    if (actor.role === 'vendedor' && !await canAccessLead?.(req.params.leadId, actor)) return res.status(404).json({ error: 'Lead no encontrado.' });
    const history = await listQualifications(req.params.leadId, actor);
    return history ? res.json(history) : res.status(404).json({ error: 'Lead no encontrado.' });
  }));

  return router;
}
