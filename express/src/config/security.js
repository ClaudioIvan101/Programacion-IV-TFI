import { z } from 'zod';

const origin = z.string().transform((value, ctx) => {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value || url.username || url.password) throw new Error();
    return value;
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Expected an exact HTTP(S) origin without path or wildcard' });
    return z.NEVER;
  }
});
const positiveInteger = z.coerce.number().int().min(1).max(3_600_000);
const schema = z.strictObject({
  allowedOrigins: z.array(origin).default([]),
  windowMs: positiveInteger.default(60_000),
  loginLimit: positiveInteger.default(10),
  aiLimit: positiveInteger.default(60),
  publicLimit: positiveInteger.default(60),
  bulkLimit: positiveInteger.default(4),
  trustedProxy: z.union([z.literal(''), z.ipv4(), z.ipv6()]).default(''),
});

export function parseSecurityConfig(input = {}) {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error(`Invalid security configuration: ${result.error.issues.map((issue) => issue.path.join('.')).join(', ')}`);
  return result.data;
}

export function securityConfigFromEnv(values = process.env) {
  const mapping = { windowMs: 'RATE_LIMIT_WINDOW_MS', loginLimit: 'LOGIN_RATE_LIMIT', aiLimit: 'AI_RATE_LIMIT', publicLimit: 'PUBLIC_RATE_LIMIT', bulkLimit: 'REQUALIFICATION_RATE_LIMIT', trustedProxy: 'TRUSTED_PROXY_IP' };
  const input = { allowedOrigins: values.CORS_ALLOWED_ORIGINS?.split(',').map((value) => value.trim()).filter(Boolean) ?? [] };
  for (const [key, variable] of Object.entries(mapping)) {
    if (values[variable] !== undefined) input[key] = values[variable];
  }
  const result = schema.safeParse(input);
  if (!result.success) {
    const names = result.error.issues.map(issue => mapping[issue.path[0]] ?? 'CORS_ALLOWED_ORIGINS');
    throw new Error('Invalid security configuration: ' + [...new Set(names)].join(', '));
  }
  return result.data;
}
