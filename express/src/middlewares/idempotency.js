import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { HttpError } from '../http/HttpError.js';
import { logRequestError } from '../http/requestContext.js';

// Mismo formato de clave segura que el contrato T4 (1 a 128 caracteres URL-safe).
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const sorted = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

function hashRequest({ method, path, body }) {
  const canonical = JSON.stringify({
    method,
    path,
    body: canonicalize(body ?? null),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Middleware HTTP de idempotencia basado en el encabezado `Idempotency-Key` (§3.2).
 *
 * - Si el encabezado no se envía, deja continuar la solicitud sin cambios.
 * - Si se repite la misma clave con el mismo cuerpo, devuelve la respuesta
 *   guardada sin volver a ejecutar el controlador ni los efectos externos.
 * - Si se reutiliza la clave con un cuerpo distinto, responde `409`.
 */
export function createIdempotencyMiddleware(store) {
  return async function idempotency(req, res, next) {
    if (!store) return next();

    const key = req.get('Idempotency-Key');
    if (key === undefined) return next();

    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new HttpError(400, 'Clave de idempotencia inválida.');
    }

    const scope = `${req.method}:${req.originalUrl.split('?')[0]}`;
    const actorScope = res.locals.actor?.id ? `user:${res.locals.actor.id}` : 'public';
    const requestHash = hashRequest({
      method: req.method,
      path: scope,
      body: req.body,
    });

    const lock = await store.begin({ scope, actorScope, key, requestHash });

    if (lock.kind === 'conflict') {
      throw new HttpError(409, 'La clave de idempotencia ya fue utilizada con otra solicitud.');
    }

    if (lock.kind === 'in_progress') {
      throw new HttpError(409, 'La solicitud con esta clave de idempotencia todavía está en proceso.');
    }

    if (lock.kind === 'replay') {
      return res.status(lock.status).json(lock.body);
    }

    // Interceptamos `res.json` para persistir la respuesta exitosa ANTES de
    // enviarla por red, evitando ventanas de carrera ante reintentos inmediatos.
    const origJson = res.json.bind(res);
    let settled = false;

    async function releaseAfterFailure() {
      try {
        await store.release({ scope, actorScope, key });
      } catch {
        logRequestError(500, 'IDEMPOTENCY_RELEASE_FAILED');
      }
    }

    async function send(body, status) {
      try {
        if (status >= 200 && status < 300) {
          await store.complete({ scope, actorScope, key, requestHash, status, body });
        } else {
          await store.release({ scope, actorScope, key });
        }
        origJson(body);
      } catch (error) {
        await releaseAfterFailure();
        next(error);
      }
    }

    res.json = (body) => {
      if (settled) return origJson(body);
      settled = true;
      void send(body, res.statusCode);
      return res;
    };

    // Si el cliente cierra la conexión antes de completar la respuesta, liberamos la clave.
    res.once('close', AsyncLocalStorage.bind(() => {
      if (!settled && !res.writableFinished) {
        settled = true;
        void releaseAfterFailure();
      }
    }));

    return next();
  };
}
