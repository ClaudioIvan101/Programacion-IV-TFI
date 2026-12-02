import { Router } from 'express';
import { z } from 'zod';
import { ConversationTurnError } from '../domain/ai/runConversationTurn.js';
import { HttpError } from '../http/HttpError.js';
import { publicContact } from './capture.js';

const id = z.uuid();
const token = z.string().regex(/^[\w-]{43}$/);
const content = z.string().max(4000).refine(value => value.trim() && value.isWellFormed() && !value.includes('\0'));
const register = z.strictObject({ type: z.literal('contact'), campaignId: id, contact: publicContact });
const message = z.strictObject({ type: z.literal('message'), conversationId: id, token, content });
const event = z.discriminatedUnion('type', [register, message]);
const key = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'Datos inválidos.');
  return result.data;
}

export function createPublicConversationRouter({ repository, runConversationTurn, messaging, idempotency }) {
  const router = Router();
  router.use('/public/conversations', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  async function authorize(conversationId, credential) {
    if (!token.safeParse(credential).success || !await repository.permits(conversationId, credential)) {
      throw new HttpError(404, 'Conversación no disponible.');
    }
  }

  async function postTurn(conversationId, body, idempotencyKey) {
    if (!runConversationTurn) throw new HttpError(503, 'Asistente no disponible.');
    try {
      const turn = await runConversationTurn({ conversationId, content: body, idempotencyKey });
      if (!turn) throw new HttpError(404, 'Conversación no disponible.');
      return { assistantMessage: turn.assistantMessage, humanReviewRequired: turn.humanReviewRequired === true };
    } catch (error) {
      if (!(error instanceof ConversationTurnError)) throw error;
      if (error.code === 'TURN_CONFLICT') throw new HttpError(409, 'Hay un mensaje en curso. Reintentá en unos segundos.');
      if (['AI_TOKEN_LIMIT', 'AI_MESSAGE_LIMIT', 'AI_COST_LIMIT'].includes(error.code)) {
        throw new HttpError(429, 'Se alcanzó el límite del asistente. Un operador puede continuar la consulta.');
      }
      throw error;
    }
  }

  function checkedId(req) {
    if (Object.keys(req.query).length) throw new HttpError(400, 'Datos inválidos.');
    return parse(id, req.params.id);
  }

  function requireJson(req) {
    if (!req.is('application/json')) throw new HttpError(415, 'Enviá datos como JSON.');
  }

  router.get('/public/conversations/:id/messages', async (req, res) => {
    const conversationId = checkedId(req);
    await authorize(conversationId, req.get('Authorization')?.match(/^Bearer ([\w-]+)$/i)?.[1]);
    return res.json(await repository.messages(conversationId));
  });

  router.post('/public/conversations/:id/turn', async (req, res) => {
    const conversationId = checkedId(req);
    await authorize(conversationId, req.get('Authorization')?.match(/^Bearer ([\w-]+)$/i)?.[1]);
    requireJson(req);
    const body = parse(z.strictObject({ content }), req.body);
    return res.json(await postTurn(conversationId, body.content, parse(key, req.get('Idempotency-Key'))));
  });

  router.post('/public/webhooks/messaging', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!messaging.authenticates(req.get('X-Messaging-Secret'))) throw new HttpError(401, 'Origen no autorizado.');
    if (Object.keys(req.query).length) throw new HttpError(400, 'Datos inválidos.');
    requireJson(req);
    res.locals.messagingEvent = parse(event, req.body);
    res.locals.messagingKey = parse(key, req.get('Idempotency-Key'));
    return res.locals.messagingEvent.type === 'contact' ? idempotency(req, res, next) : next();
  }, async (_req, res) => {
    const body = res.locals.messagingEvent;
    if (body.type === 'contact') {
      const conversation = await messaging.register({ ...body.contact, campaignId: body.campaignId });
      if (!conversation) throw new HttpError(404, 'Canal no habilitado.');
      return res.status(201).json({ conversation });
    }
    await authorize(body.conversationId, body.token);
    return res.json(await postTurn(body.conversationId, body.content, res.locals.messagingKey));
  });

  return router;
}
