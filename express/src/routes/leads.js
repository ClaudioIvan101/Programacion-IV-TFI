import { Router } from 'express';
import { z } from 'zod'; // Libreria para validar los datos
import { HttpError } from '../http/HttpError.js';
import { InvalidLeadError, LeadRegistrationConflictError } from '../domain/leads/createLead.js';
import { ConversationTurnError } from '../domain/ai/runConversationTurn.js';
import { requireUserRole } from '../middlewares/requireUserRole.js';

const id = z.string().uuid();
const listQuery = z.strictObject({ include: z.literal('latestQualification').optional() });
// Evitamos que la codificación UTF-8 reemplace caracteres inválidos o envíe un carácter nulo a PostgreSQL.
const validPostgresText = (value) => value.isWellFormed() && !value.includes('\0');
const text = (max) => z.string().trim().min(1).max(max).refine(validPostgresText);
const phone = z.string().trim().max(40).refine((value) => {
  if (!validPostgresText(value) || !/^\+?[\d\s().-]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, '').length;
  return digits >= 7 && digits <= 15;
});
//Define la regla de los campos del LEAD
const leadBody = z.strictObject({
  name: text(120).nullish(),
  email: z.string().trim().max(254).email().nullish(),
  phone: phone.nullish(),
  campaignId: id.nullish(),
  channel: z.enum(['form', 'simulated_messaging']).nullish(),
  formId: id.nullish(),
  needs: text(2000).nullish(),
  zone: text(120).nullish(),
  financing: text(120).nullish(),
  budgetAmount: z.number().min(0).max(1_000_000_000_000).nullish(),
  budgetCurrency: z.enum(['ARS', 'USD']).nullish(),
  urgency: text(300).nullish(),
});
const messageBody = z.strictObject({
  //el campo role define si lo escribio un lead o el assitant
  role: z.enum(['lead', 'assistant']),
  content: z.string().max(4000).refine((value) => value.trim().length > 0 && validPostgresText(value)),
});
// Un turno recibe solo el texto nuevo del lead: el historial y el contexto ya
// están persistidos y los arma el caso de uso.
const turnBody = z.strictObject({
  content: z.string().max(4000).refine((value) => value.trim().length > 0 && validPostgresText(value)),
});

// El caso de uso clasifica el fallo con un código; el adaptador HTTP decide el
// estado. Un código desconocido cae en 500 para no disfrazar un defecto nuestro.
const turnErrorStatus = new Map([
  ['TIMEOUT', 504],
  ['DEADLINE_EXCEEDED', 504],
  ['CONFIG', 503],
  ['CREDENTIALS', 503],
  ['TRANSPORT', 503],
  ['SERVICE_UNAVAILABLE', 503],
  ['INVALID_PROVIDER_RESPONSE', 502],
  ['INVALID_RESPONSE', 502],
  ['HTTP_ERROR', 502],
  ['TURN_CONFLICT', 409],
]);

const quotaMessages = {
  AI_MESSAGE_LIMIT: 'Se alcanzó el límite de mensajes de IA del interesado. Continuá con revisión humana.',
  AI_TOKEN_LIMIT: 'Se alcanzó el límite de tokens de la conversación. Continuá con revisión humana.',
  AI_COST_LIMIT: 'Se alcanzó el presupuesto de IA del interesado. Continuá con revisión humana.',
};

// Validamos los parámetros antes de pasar datos a PostgreSQL y usamos el mismo contrato de errores de la API.
function validate(handler, schema) {
  return async (req, res) => {
    // Rechaza parámetros como ?page=1 e IDs de la URL que no sean UUID válidos.
    if (Object.keys(req.query).length || Object.values(req.params).some((value) => !id.safeParse(value).success)) {
      throw new HttpError(400, 'Datos inválidos.');
    }
    // Si la ruta no tiene un esquema para el cuerpo, ya puede atender el pedido.
    if (!schema) return handler(req, res);

    // Si hay un esquema para el cuerpo, el cliente debe enviarlo como JSON.
    if (req.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new HttpError(415, 'El cuerpo debe enviarse como application/json.');
    }
    // Comprueba los datos del cuerpo y frena el pedido si no cumplen el esquema.
    const body = schema.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'Datos inválidos.');
    // Ejecuta la función de la ruta con los datos que procesó el esquema.
    return handler(req, res, body.data);
  };
}

const noop = (_req, _res, next) => next();

export function createLeadRouter(leads) {
  const router = Router();
  const idempotency = leads.idempotency ?? noop;
  const authenticate = leads.authenticate ?? (async () => null);
  const read = requireUserRole(authenticate, 'administrador', 'supervisor', 'vendedor');
  const manage = requireUserRole(authenticate, 'administrador');
  // Ownership checks fail closed when a seller-specific adapter is missing.
  const resource = (kind) => async (req, res, next) => {
    const actor = res.locals.actor;
    if (actor.role !== 'vendedor') return next();
    const value = kind === 'lead' ? req.params.leadId : req.params.conversationId;
    if (!id.safeParse(value).success) throw new HttpError(400, 'Datos inválidos.');
    const allowed = kind === 'lead'
      ? await leads.canAccessLead?.(value, actor)
      : await leads.canAccessConversation?.(value, actor);
    if (!allowed) throw new HttpError(404, 'Recurso no encontrado.');
    return next();
  };


  // Crea un lead con los datos del cuerpo de la petición.
  router.post('/leads', manage, validate(async (req, res, body) => {
    const registrationId = req.get('Idempotency-Key');
    if (registrationId !== undefined && !id.safeParse(registrationId).success) {
      throw new HttpError(400, 'Clave de registro inválida.');
    }
    try {
      return res.status(201).json(await leads.createLead(body, registrationId));
    } catch (error) {
      if (error instanceof InvalidLeadError) throw new HttpError(400, error.message);
      if (error instanceof LeadRegistrationConflictError) throw new HttpError(409, error.message);
      throw error;
    }
  }, leadBody));

  // Lista todos los leads registrados.
  router.get('/leads', read, async (req, res) => {
    const query = listQuery.safeParse(req.query);
    if (!query.success) throw new HttpError(400, 'Datos inválidos.');
    const actor = res.locals.actor;
    if (actor.role === 'vendedor' && !leads.canAccessLead) throw new HttpError(403, 'Acceso denegado.');
    return res.json(await leads.listLeads(actor, { includeLatestQualification: Boolean(query.data.include) }));
  });
  // Consultamos un lead especifico por su id.
  router.get('/leads/:leadId', read, resource('lead'), validate(async (req, res) => {
    const lead = await leads.getLead(req.params.leadId, res.locals.actor);
    if (!lead) throw new HttpError(404, 'Lead no encontrado.');
    return res.json(lead);
  }));

  // Crea una conversación para el lead indicado en la URL y recibe un objeto JSON vacío.
  router.post('/leads/:leadId/conversations', manage, idempotency, validate(async (req, res) => {
    const conversation = await leads.createConversation(req.params.leadId);
    if (!conversation) throw new HttpError(404, 'Lead no encontrado.');
    return res.status(201).json(conversation);
  }, z.strictObject({})));
  // Express guarda el ID de la URL en req.params.leadId para listar las conversaciones de ese lead.
  router.get('/leads/:leadId/conversations', read, resource('lead'), validate(async (req, res) => {
    const conversations = await leads.listConversations(req.params.leadId, res.locals.actor);
    if (!conversations) throw new HttpError(404, 'Lead no encontrado.');
    return res.json(conversations);
  }));

  // Consulta una conversación específica por el ID que viene en la URL.
  router.get('/conversations/:conversationId', read, resource('conversation'), validate(async (req, res) => {
    const conversation = await leads.getConversation(req.params.conversationId, res.locals.actor);
    if (!conversation) throw new HttpError(404, 'Conversación no encontrada.');
    return res.json(conversation);
  }));

  // Agrega un mensaje a la conversación indicada en la URL.
  router.post('/conversations/:conversationId/messages', manage, idempotency, validate(async (req, res, body) => {
    const message = await leads.createMessage(req.params.conversationId, body);
    if (!message) throw new HttpError(404, 'Conversación no encontrada.');
    return res.status(201).json(message);
  }, messageBody));
  // Lista los mensajes de la conversación indicada en la URL.
  router.get('/conversations/:conversationId/messages', read, resource('conversation'), validate(async (req, res) => {
    const user = res.locals.actor;
    // El JSON del turno contiene datos del interesado y requiere el mismo rol que el POST de turno.
    const includeTurnResult = user?.status === 'active' && user.role === 'administrador';
    res.set('Cache-Control', 'no-store');
    const messages = await leads.listMessages(req.params.conversationId, { includeTurnResult, actor: user });
    if (!messages) throw new HttpError(404, 'Conversación no encontrada.');
    return res.json(messages);
  }));
  //Busca un mensaje específico dentro de la conversación y lo devuelve como JSON si lo encuentra.
  router.get('/conversations/:conversationId/messages/:messageId', read, resource('conversation'), validate(async (req, res) => {
    const message = await leads.getMessage(req.params.conversationId, req.params.messageId, res.locals.actor);
    if (!message) throw new HttpError(404, 'Mensaje no encontrado.');
    return res.json(message);
  }));

  // Ambas rutas requieren un administrador activo y autenticado.
  const protectTurn = requireUserRole(leads.authenticate ?? (async () => null), 'administrador');
  // Consulta los datos acumulados de la conversación.
  router.get('/conversations/:conversationId/context', protectTurn, validate(async (req, res) => {
    const result = await leads.getConversationContext(req.params.conversationId);
    if (!result) throw new HttpError(404, 'Conversación no encontrada.');
    return res.json(result);
  }));
  // Pasa el mensaje al caso de uso y devuelve el resultado del turno.
  router.post('/conversations/:conversationId/turn', leads.turnLimit ?? noop, protectTurn, leads.durableTurn ? noop : (leads.turnIdempotency ?? idempotency), validate(async (req, res, body) => {
    if (!leads.runConversationTurn) {
      throw new HttpError(503, 'Asistente no disponible.');
    }
    try {
      const idempotencyKey = req.get('Idempotency-Key');
      if (idempotencyKey !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(idempotencyKey)) {
        throw new HttpError(400, 'Clave de idempotencia inválida.');
      }
      const turn = await leads.runConversationTurn({
        conversationId: req.params.conversationId,
        content: body.content,
        ...(idempotencyKey && { idempotencyKey }),
      });
      if (!turn) throw new HttpError(404, 'Conversación no encontrada.');
      return res.json(turn);
    } catch (error) {
      if (!(error instanceof ConversationTurnError)) throw error;
      if (Object.hasOwn(quotaMessages, error.code)) {
        throw new HttpError(429, quotaMessages[error.code]);
      }
      const status = turnErrorStatus.get(error.code) ?? 500;
      throw new HttpError(status, 'No se pudo completar el turno.');
    }
  }, turnBody));

  return router;
}
