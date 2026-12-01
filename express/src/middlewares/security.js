import helmet from 'helmet';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';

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

export function createSecurityLimits({ windowMs, loginLimit, aiLimit, publicLimit }) {
  const create = (limit) => rateLimit({
    windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Demasiadas solicitudes. Intente nuevamente más tarde.' },
    // Keep the library's IP normalization and proxy validation enabled.
  });
  return { login: create(loginLimit), ai: create(aiLimit), public: create(publicLimit) };
}
