import helmet from 'helmet';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { HttpError } from '../http/HttpError.js';
import { logDiagnostic } from '../http/requestContext.js';

export function securityHeaders() {
  return helmet({
    strictTransportSecurity: false,
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
    frameguard: { action: 'deny' },
  });
}

export function originPolicy(allowedOrigins) {
  const origins = new Set(allowedOrigins);
  return cors({
    origin: (origin, callback) => callback(null, origins.has(origin)),
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Request-Id'],
    exposedHeaders: ['RateLimit', 'RateLimit-Policy', 'Retry-After', 'X-Request-Id'],
    credentials: false,
    maxAge: 600,
  });
}

export function createSecurityLimits({ windowMs, loginLimit, aiLimit, publicLimit, bulkLimit }) {
  const create = (limit, keyGenerator) => rateLimit({
    ...(keyGenerator && { keyGenerator }),
    windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, _res, next) => next(new HttpError(429)),
    // Los diagnósticos internos de la biblioteca pueden contener IPs o stacks.
    logger: {
      warn: () => logDiagnostic('rate_limit.diagnostic', 'warn', 'RATE_LIMIT_WARNING'),
      error: () => logDiagnostic('rate_limit.diagnostic', 'error', 'RATE_LIMIT_ERROR'),
    },
    // Keep the library's IP normalization and proxy validation enabled.
  });
  return { login: create(loginLimit), ai: create(aiLimit), public: create(publicLimit), bulk: create(bulkLimit, (_req, res) => res.locals.actor.id) };
}
