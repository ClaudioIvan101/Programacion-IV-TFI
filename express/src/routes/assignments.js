import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../http/HttpError.js';

const id = z.uuid();
const body = z.strictObject({ leadId: id, sellerId: id });
const moveBody = z.strictObject({ sellerId: id, leadId: id });
const emptyBody = z.strictObject({});
const managers = ['administrador', 'supervisor'];

const noop = (_req, _res, next) => next();

export function createAssignmentRouter({ authenticate, list, eligible, assign, retry, recordFirstContact, idempotency = noop, externalIdempotency = idempotency }) {
  const router = Router();

  function allow(roles) {
    return async (req, res, next) => {
      const actor = await authenticate(req.get('Authorization'));
      if (!actor) {
        res.set('WWW-Authenticate', 'Bearer');
        throw new HttpError(401);
      }
      if (actor.status !== 'active' || !roles.includes(actor.role)) {
        throw new HttpError(403, 'Acceso denegado.');
      }
      if (Object.keys(req.query).length || (req.params.id !== undefined && !id.safeParse(req.params.id).success)) {
        throw new HttpError(400, 'Datos inválidos.');
      }
      res.locals.actor = actor;
      return next();
    };
  }

  const validateEmptyBody = (req, _res, next) => {
    if (req.body !== undefined && !emptyBody.safeParse(req.body).success) throw new HttpError(400, 'Datos inválidos.');
    if (req.body === undefined && (req.get('Transfer-Encoding') || Number(req.get('Content-Length')) > 0)) {
      throw new HttpError(415, 'El cuerpo debe enviarse como application/json.');
    }
    next();
  };

  router.get('/', allow([...managers, 'vendedor']), async (_req, res) => res.json(await list(res.locals.actor)));
  router.get('/options', allow(managers), async (_req, res) => res.json(await eligible()));

  router.post('/', allow(managers), externalIdempotency, async (req, res) => {
    const actor = res.locals.actor;
    if (!req.is('application/json')) throw new HttpError(415, 'El cuerpo debe enviarse como application/json.');
    const input = body.safeParse(req.body);
    if (!input.success) throw new HttpError(400, 'Seleccione un interesado y un vendedor.');
    const result = await assign(actor.id, input.data);
    if (result.kind === 'created') return res.status(201).json(result.row);
    if (result.kind === 'existing' && result.row.sellerId === input.data.sellerId) return res.json(result.row);
    if (result.kind === 'not_found') throw new HttpError(404, 'No se encontró el interesado.');
    const conflicts = {
      invalid_seller: 'El usuario seleccionado no es un vendedor activo.',
      not_qualified: 'Solo se pueden derivar interesados con una calificación vigente aprobada.',
      existing: 'El interesado ya se derivó a otro vendedor.',
    };
    throw new HttpError(409, conflicts[result.kind]);
  });

  router.post('/:id/reassign', allow(managers), externalIdempotency, async (req, res) => {
    if (!req.is('application/json')) throw new HttpError(415, 'El cuerpo debe enviarse como application/json.');
    const input = moveBody.safeParse(req.body);
    if (!input.success) throw new HttpError(400, 'Seleccione un interesado y un vendedor.');
    const result = await assign(res.locals.actor.id, { ...input.data, previousAssignmentId: req.params.id });
    if (result.kind === 'created') return res.status(201).json(result.row);
    if (result.kind === 'existing') return res.json(result.row);
    if (result.kind === 'not_found') throw new HttpError(404, 'No se encontró la derivación.');
    throw new HttpError(409, 'La derivación cambió, se cerró o el vendedor no está activo.');
  });

  router.post('/:id/retry', allow(managers), validateEmptyBody, externalIdempotency, async (req, res) => {
    const result = await retry(req.params.id);
    if (result.kind === 'updated') return res.json(result.row);
    if (result.kind === 'not_found') throw new HttpError(404, 'No se encontró la derivación.');
    throw new HttpError(409, 'No se puede reintentar este aviso.');
  });

  router.post('/:id/first-contact', allow(['vendedor']), validateEmptyBody, idempotency, async (req, res) => {
    const row = await recordFirstContact(req.params.id, res.locals.actor.id);
    if (!row) throw new HttpError(404, 'No se encontró la derivación.');
    return res.json(row);
  });
  return router;
}
