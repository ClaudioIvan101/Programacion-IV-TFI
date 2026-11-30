import { Router } from 'express';
import { z } from 'zod'; // Libreria para validar los datos
import { InvalidLeadError, LeadRegistrationConflictError } from '../domain/leads/createLead.js';
import { ConversationTurnError } from '../domain/ai/runConversationTurn.js';
import { requireUserRole } from '../middlewares/requireUserRole.js';

const id = z.string().uuid();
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

// Validamos los parámetros antes de pasar datos a PostgreSQL y usamos el mismo contrato de errores de la API.
function validate(handler, schema) {
  return async (req, res) => {
    // Rechaza parámetros como ?page=1 e IDs de la URL que no sean UUID válidos.
    if (Object.keys(req.query).length || Object.values(req.params).some((value) => !id.safeParse(value).success)) {
      return res.status(400).json({ error: 'Datos inválidos.' });
    }
    // Si la ruta no tiene un esquema para el cuerpo, ya puede atender el pedido.
    if (!schema) return handler(req, res);

    // Si hay un esquema para el cuerpo, el cliente debe enviarlo como JSON.
    if (req.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return res.status(415).json({ error: 'El cuerpo debe enviarse como application/json.' });
    }
    // Comprueba los datos del cuerpo y frena el pedido si no cumplen el esquema.
    const body = schema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'Datos inválidos.' });
    // Ejecuta la función de la ruta con los datos que procesó el esquema.
    return handler(req, res, body.data);
  };
}

const noop = (_req, _res, next) => next();

export function createLeadRouter(leads) {
  const router = Router();
  const idempotency = leads.idempotency ?? noop;

  // Crea un lead con los datos del cuerpo de la petición.
  router.post('/leads', validate(async (req, res, body) => {
    const registrationId = req.get('Idempotency-Key');
    if (registrationId !== undefined && !id.safeParse(registrationId).success) {
      return res.status(400).json({ error: 'Clave de registro inválida.' });
    }
    try {
      return res.status(201).json(await leads.createLead(body, registrationId));
    } catch (error) {
      if (error instanceof InvalidLeadError) return res.status(400).json({ error: error.message });
      if (error instanceof LeadRegistrationConflictError) return res.status(409).json({ error: error.message });
      throw error;
    }
  }, leadBody));

  // Lista todos los leads registrados.
  router.get('/leads', validate(async (req, res) => res.json(await leads.listLeads())));
  // Consultamos un lead especifico por su id.
  router.get('/leads/:leadId', validate(async (req, res) => {
    const lead = await leads.getLead(req.params.leadId);
    return lead ? res.json(lead) : res.status(404).json({ error: 'Lead no encontrado.' });
  }));

  // Crea una conversación para el lead indicado en la URL y recibe un objeto JSON vacío.
  router.post('/leads/:leadId/conversations', idempotency, validate(async (req, res) => {
    const conversation = await leads.createConversation(req.params.leadId);
    return conversation ? res.status(201).json(conversation) : res.status(404).json({ error: 'Lead no encontrado.' });
  }, z.strictObject({})));
  // Express guarda el ID de la URL en req.params.leadId para listar las conversaciones de ese lead.
  router.get('/leads/:leadId/conversations', validate(async (req, res) => {
    const conversations = await leads.listConversations(req.params.leadId);
    return conversations ? res.json(conversations) : res.status(404).json({ error: 'Lead no encontrado.' });
  }));

  // Consulta una conversación específica por el ID que viene en la URL.
  router.get('/conversations/:conversationId', validate(async (req, res) => {
    const conversation = await leads.getConversation(req.params.conversationId);
    return conversation ? res.json(conversation) : res.status(404).json({ error: 'Conversación no encontrada.' });
  }));

  // Agrega un mensaje a la conversación indicada en la URL.
  router.post('/conversations/:conversationId/messages', idempotency, validate(async (req, res, body) => {
    const message = await leads.createMessage(req.params.conversationId, body);
    return message ? res.status(201).json(message) : res.status(404).json({ error: 'Conversación no encontrada.' });
  }, messageBody));
  // Lista los mensajes de la conversación indicada en la URL.
  router.get('/conversations/:conversationId/messages', validate(async (req, res) => {
    const authorization = req.get('Authorization');
    const user = authorization ? await leads.authenticate?.(authorization) : null;
    // El JSON del turno contiene datos del interesado y requiere el mismo rol que el POST de turno.
    const includeTurnResult = user?.status === 'active' && user.role === 'administrador';
    res.set('Cache-Control', 'no-store');
    const messages = await leads.listMessages(req.params.conversationId, { includeTurnResult });
    return messages ? res.json(messages) : res.status(404).json({ error: 'Conversación no encontrada.' });
  }));
  //Busca un mensaje específico dentro de la conversación y lo devuelve como JSON si lo encuentra.
  router.get('/conversations/:conversationId/messages/:messageId', validate(async (req, res) => {
    const message = await leads.getMessage(req.params.conversationId, req.params.messageId);
    return message ? res.json(message) : res.status(404).json({ error: 'Mensaje no encontrado.' });
  }));

  // Ambas rutas requieren un administrador activo y autenticado.
  const protectTurn = requireUserRole(leads.authenticate ?? (async () => null), 'administrador');
  // Consulta los datos acumulados de la conversación.
  router.get('/conversations/:conversationId/context', protectTurn, validate(async (req, res) => {
    const result = await leads.getConversationContext(req.params.conversationId);
    return result ? res.json(result) : res.status(404).json({ error: 'Conversación no encontrada.' });
  }));
  // Pasa el mensaje al caso de uso y devuelve el resultado del turno.
  router.post('/conversations/:conversationId/turn', protectTurn, idempotency, validate(async (req, res, body) => {
    if (!leads.runConversationTurn) {
      return res.status(503).json({ error: 'Asistente no disponible.' });
    }
    try {
      const idempotencyKey = req.get('Idempotency-Key');
      const turn = await leads.runConversationTurn({
        conversationId: req.params.conversationId,
        content: body.content,
        ...(idempotencyKey && { idempotencyKey }),
      });
      return turn ? res.json(turn) : res.status(404).json({ error: 'Conversación no encontrada.' });
    } catch (error) {
      if (!(error instanceof ConversationTurnError)) throw error;
      const status = turnErrorStatus.get(error.code) ?? 500;
      return res.status(status).json({ error: 'No se pudo completar el turno.' });
    }
  }, turnBody));

  return router;
}
