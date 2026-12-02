# Security controls and operations

## Identity and permissions

Internal calls use `Authorization: Bearer <user-token>`. Express verifies the
existing short-lived HS256 JWT and current database role/status. Python retains
its distinct RS256 service JWT; user tokens are not substitutes. Missing identity
returns 401 with Bearer challenge, inactive/disallowed roles 403, foreign seller
resources 404. Public capture, health/readiness and login remain public.
The [README](../../README.md#seguridad-y-permisos) contains the role matrix.

## Configuration

The existing same-origin frontend `/api` proxy needs no CORS exception.

- `CORS_ALLOWED_ORIGINS`: comma-separated exact HTTP(S) origins without paths,
  credentials or wildcards. Empty disables cross-origin browser access.
- `RATE_LIMIT_WINDOW_MS`: positive integer, default 60000.
- `LOGIN_RATE_LIMIT`: default 10 requests/IP/window.
- `AI_RATE_LIMIT`: default 60 AI-turn requests/IP/window.
- `PUBLIC_RATE_LIMIT`: default 60 public requests/IP/window.

Each numeric setting must be 1..3600000. Invalid configuration fails composition.
Rejections return 429, Retry-After, RateLimit and RateLimit-Policy. Windows are
separate; health is not throttled. JSON remains bounded at 100 KiB.
Counters are in memory, per process, and reset on restart. Multiple replicas need
a shared store. Do not enable blanket trust proxy or rely on attacker-supplied
forwarded headers. Verify actual ingress topology before trusting proxy IPs.

## Validation and password compatibility

Scoring transport reuses strict domain validation before idempotency/persistence.
Nested undeclared fields are rejected. Custom-check keys retain the published textual criterion ID or name fallback,
including spaces and Unicode, up to 120 characters (matching the maximum name).
Every own entry is validated before safe data-property construction; values must
be booleans, never nested objects or arrays. A flat boolean key such as `__proto__`
is data, not an instruction to change a prototype. Scoring reads own boolean
properties only, so inherited constructor/prototype names never earn points.
This structural validation is not a dangerous-name blacklist. SQL values stay bound.

New hashes use Argon2id v19: memory 19456 KiB, time 2, parallelism 1, 32-byte hash,
random salts. Existing scrypt hashes remain verification-only; no automatic
rehash/reset occurs. The 1024-character/Unicode password contract is preserved.
Malformed hashes return false with bounded Argon2 parameters. Unknown accounts
perform the same primary KDF verification against a non-secret dummy hash.

Helmet supplies CSP/frame/content-type protection, without HSTS or HTTP-to-HTTPS
upgrading in local development. Nginx protects static frontend responses; its
policy permits UI-library inline styles, not inline scripts. Run deployed
`nginx -t`; frontend build success does not validate Nginx configuration.

## Repeatable checks

From express/:

```powershell
node --test tests/integration/securityBoundary.test.js
node --test tests/seguridad/seguridad.test.js
node --test tests/concurrencia/concurrencia.test.js tests/concurrencia/idempotencia.test.js tests/unit/idempotencyStore.test.js
$tracked = git ls-files -- 'tests/*.test.js' 'tests/**/*.test.js'
node --test --test-concurrency=4 @tracked tests/integration/securityBoundary.test.js
npm audit --omit=dev --audit-level=high
npm audit --audit-level=high
```

The supplied security/requirements directories are user-owned local tests and
were not added to Git. On checkouts lacking the local security suite, use the
versioned regression file. PostgreSQL checks need an explicitly isolated test DB;
do not point tests at application data.

If npm fails certificate-chain validation, trust the actual organizational CA.
On supported Node installations (`node --help`), use the existing system trust
store for an individual PowerShell command:

```powershell
$previous = $env:NODE_OPTIONS
try {
  $env:NODE_OPTIONS = ($previous + ' --use-system-ca').Trim()
  npm audit --audit-level=high
} finally {
  $env:NODE_OPTIONS = $previous
}
```

Never disable strict-ssl or set NODE_TLS_REJECT_UNAUTHORIZED=0.
Production audit: 0 findings. Full audit: 2 moderate development-tool findings in
glob/minimatch, 0 high/critical. These are not claimed resolved; review compatible
migration-tool updates normally. No runtime exposure exemption is asserted.
See repository [docs/security-review.md](../../docs/security-review.md) for initial findings and evidence.
