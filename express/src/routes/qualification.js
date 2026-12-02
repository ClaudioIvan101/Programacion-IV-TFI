import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../http/HttpError.js';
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
  authenticate, applyQualificationData, publishRuleSet, listRuleSets, activateRuleSet, qualifyLead, requalifyLeads,
  enqueueRequalificationJob, getRequalificationJob, listQualifications,
  canAccessLead,
  idempotency = noop,
  externalIdempotency = idempotency,
  bulkLimit = noop,
}) {
  const router = Router();

  // Solo un administrador activo puede acceder a las operaciones nuevas.
  const protect = requireUserRole(authenticate ?? (async () => null), 'administrador');
  const readHistory = requireUserRole(authenticate ?? (async () => null), 'administrador', 'supervisor', 'vendedor');
  const validateRuleSetBody = (req, res, next) => {
    if (Object.keys(req.query).length) throw new HttpError(400, 'Datos inválidos.');
    if (!req.is('application/json')) throw new HttpError(415, 'El cuerpo debe enviarse como application/json.');
    try {
      res.locals.ruleSet = validateRuleSet(req.body);
      return next();
    } catch (error) {
      if (error instanceof InvalidRuleSetError) throw new HttpError(400, error.message);
      throw error;
    }
  };

  // Se valida la solicitud antes de delegar reglas de negocio y persistencia.
  const validate = (schema, handle) => async (req, res, next) => {
    if (Object.keys(req.query).length || Object.values(req.params).some((value) => !id.safeParse(value).success)) {
      throw new HttpError(400, 'Datos inválidos.');
    }
    if (!schema) return handle(req, res);
    if (req.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new HttpError(415, 'El cuerpo debe enviarse como application/json.');
    }
    const body = schema.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'Datos inválidos.');
    return handle(req, res, body.data, next);
  };

  async function saveFacts(req, res, data) {
    try {
      const result = await applyQualificationData({ ...req.params, data });
      if (!result) throw new HttpError(404, 'Lead o conversación no encontrados.');
      return res.json(result);
    } catch (error) {
      if (error instanceof InvalidQualificationDataError) throw new HttpError(400, error.message);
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
      if (error instanceof InvalidRuleSetError) throw new HttpError(400, error.message);
      throw error;
    }
  });

  router.post('/lead-scoring-rule-sets/:version/activate', protect, idempotency, async (req, res) => {
    if (Object.keys(req.query).length || !/^\d+$/.test(req.params.version)) {
      throw new HttpError(400, 'Datos inválidos.');
    }
    if (req.body !== undefined && !z.strictObject({}).safeParse(req.body).success) throw new HttpError(400, 'Datos inválidos.');
    const version = Number(req.params.version);
    if (!Number.isInteger(version) || version < 1 || version > 2_147_483_647) {
      throw new HttpError(400, 'Datos inválidos.');
    }
    const activated = await activateRuleSet?.(version);
    if (!activated) throw new HttpError(404, 'Versión de reglas no encontrada.');
    return res.json(activated);
  });

  const qualificationRequest = z.strictObject({ ruleSetVersion: z.number().int().min(1).max(2_147_483_647) });
  const validateBulk = validate(qualificationRequest, (_req, res, body, next) => {
    res.locals.requalification = body;
    return next();
  });
  let recalculating = false;
  router.post('/leads/requalifications', protect, validateBulk, bulkLimit, externalIdempotency, async (req, res) => {
    const body = res.locals.requalification;
    if (recalculating) throw new HttpError(409, 'Ya hay una recalificación en curso.');
    const key = req.get('Idempotency-Key');
    const getOperationId = key ? (leadId => createHash('sha256')
      .update(JSON.stringify(['naive', res.locals.actor.id, key, body.ruleSetVersion, leadId]))
      .digest('hex').slice(0, 32)) : undefined;
    recalculating = true;
    try {
      const result = await requalifyLeads(body.ruleSetVersion, getOperationId);
      if (!result) throw new HttpError(404, 'Versión de reglas no encontrada.');
      return res.json(result);
    } finally {
      recalculating = false;
    }
  });

  router.post('/leads/requalification-jobs', protect, validateBulk, bulkLimit, idempotency, async (req, res) => {
    const body = res.locals.requalification;
    const job = await enqueueRequalificationJob({
      ruleSetVersion: body.ruleSetVersion,
      requestedBy: res.locals.actor?.id ?? null,
      operationKey: req.get('Idempotency-Key') ?? null,
    });
    if (!job) throw new HttpError(404, 'Versión de reglas no encontrada.');
    return res.status(202).json(job);
  });

  router.get('/leads/requalification-jobs/:jobId', protect, validate(null, async (req, res) => {
    const job = await getRequalificationJob(req.params.jobId);
    if (!job) throw new HttpError(404, 'Trabajo de recalificación no encontrado.');
    return res.json(job);
  }));

  router.post('/leads/:leadId/qualifications', protect, idempotency, validate(qualificationRequest, async (req, res, body) => {
    const result = await qualifyLead(req.params.leadId, body.ruleSetVersion);
    if (!result) throw new HttpError(404, 'Lead o versión de reglas no encontrados.');
    return res.status(201).json(result);
  }));

  router.get('/leads/:leadId/qualifications', readHistory, validate(null, async (req, res) => {
    const actor = res.locals.actor;
    if (actor.role === 'vendedor' && !await canAccessLead?.(req.params.leadId, actor)) throw new HttpError(404, 'Lead no encontrado.');
    const history = await listQualifications(req.params.leadId, actor);
    if (!history) throw new HttpError(404, 'Lead no encontrado.');
    return res.json(history);
  }));

  return router;
}
