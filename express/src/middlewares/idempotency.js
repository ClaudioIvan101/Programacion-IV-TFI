import { createHash } from 'node:crypto';
import { HttpError } from '../http/HttpError.js';
import { logRequestError } from '../http/requestContext.js';

const keyPattern = /^[A-Za-z0-9_-]{1,128}$/;

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== 'object') return value;
  const sorted = Object.create(null);
  for (const key of Object.keys(value).sort()) sorted[key] = canonicalize(value[key]);
  return sorted;
}

export function createIdempotencyMiddleware(store, { transaction, recoverable = false } = {}) {
  return async function idempotency(req, res, next) {
    const key = req.get('Idempotency-Key');
    if (!store || key === undefined) return next();
    if (!keyPattern.test(key)) throw new HttpError(400, 'Clave de idempotencia inválida.');

    const [path, ...query] = req.originalUrl.split('?');
    const scope = `${req.method}:${path}`;
    const actorScope = res.locals.actor?.id ? `user:${res.locals.actor.id}` : 'public';
    const requestHash = createHash('sha256').update(JSON.stringify({
      method: req.method, path: scope, body: canonicalize(req.body ?? null),
      ...(query.length && { query: query.join('?') }),
    })).digest('hex');
    const params = { scope, actorScope, key, requestHash, recoverable };
    const original = res.json;

    async function execute() {
      const lock = await store.begin(params);
      if (lock.kind === 'conflict') throw new HttpError(409, 'La clave de idempotencia ya fue utilizada con otra solicitud.');
      if (lock.kind === 'indeterminate') throw new HttpError(409, 'Se requiere verificar la operación anterior antes de reintentar.');
      if (lock.kind === 'in_progress') throw new HttpError(409, 'La solicitud con esta clave de idempotencia todavía está en proceso.');
      if (lock.kind === 'replay') return { status: lock.status, body: lock.body };
      if (lock.claimToken) params.claimToken = lock.claimToken;

      // All participating handlers use res.json, including the final error middleware.
      // Finish the outcome even if the client disconnects before it can read the response.
      const response = await new Promise(resolve => {
        res.json = body => {
          resolve({ status: res.statusCode, body });
          return res;
        };
        next();
      });
      try {
        if (response.status >= 200 && response.status < 300) {
          await store.complete({ ...params, ...response });
        } else if (!transaction) {
          await store.release(params);
        }
      } catch (error) {
        if (!transaction) {
          await store.release(params).catch(() => logRequestError(500, 'IDEMPOTENCY_RELEASE_FAILED'));
        }
        throw error;
      }
      return response;
    }

    let response;
    try {
      if (transaction) {
        await transaction(async () => {
          response = await execute();
          if (response.status >= 400) throw response;
        });
      } else response = await execute();
    } catch (error) {
      if (!response || error !== response) throw error;
    } finally {
      res.json = original;
    }
    if (!res.destroyed) return res.status(response.status).json(response.body);
  };
}
