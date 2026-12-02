# Block 5 security review and correction

Date: 2026-12-01. Scope: Express authentication, authorization, validation,
abuse controls, password storage, dependency audit and browser response headers.
This is evidence, not a penetration-test certificate or completion of other blocks.

## Findings before implementation

1. **High - unauthenticated internal resources.** Campaign handlers in
   `express/src/routes/campaigns.js` and most lead/conversation/message handlers
   in `express/src/routes/leads.js` did not require identity. Personal data and
   mutations were publicly reachable. Existing JWT verification already checked
   signature, algorithm, issuer, audience, expiration and current role/status;
   its missing route integration was corrected rather than replaced.
2. **High - resource authorization missing on these reads.** Checking a seller's
   role is insufficient: changing a URL ID must not reveal another seller's
   lead, conversation or messages. Existing seller-scoped assignment access
   remains intact. New lead/history queries bind ownership as well as IDs.
3. **Medium - permissive scoring transport.** The HTTP route used `z.unknown()`.
   Production domain validation already rejected unknown top-level keys. The
   supplied test replaced the publisher with a permissive stub, so its 201 did
   not establish actual global prototype pollution. The transport now reuses
   strict structural validation before idempotency/persistence, including nested
   rules/tiers. The defense is not a forbidden-property-name blacklist.
4. **Medium - missing abuse limits.** Login and expensive AI turns lacked rate
   limits. Separate per-IP windows now return 429 and informative headers; public
   capture receives its own window without globally throttling concurrency tests.
5. **Medium - incomplete headers.** Only identification suppression and nosniff
   existed. CORS was absent, not wildcard-enabled. Helmet and exact-origin CORS
   now protect API responses; Nginx static responses receive browser headers.
6. **Requirements gap - password algorithm.** Salted scrypt was implemented, not
   plaintext storage. New hashes now use the specifically required Argon2id;
   existing scrypt accounts remain verifiable.

## Design and behavior

- Active internal JWT identity is required. Administration manages campaigns,
  leads/messages, AI turns/context, scoring and accounts. Supervisors can read
  the commercial dashboard/history and retain assignment-management permissions.
  Sellers read only assigned lead/conversation/message resources; missing access
  adapters fail closed. Nested message reads are included.
- SQL values remain parameterized and seller ownership is included in repository
  reads. Cross-resource requests return 404; unauthorized mutations return 403.
- Strict scoring validation is shared with the domain. Custom-check keys preserve
  published textual IDs/name fallbacks (spaces/Unicode, maximum 120 characters)
  with boolean-only values and safe own data-property construction. Idempotency hashing
  constructs a null-prototype accumulator rather than activating a prototype setter.
- Helmet supplies CSP and frame/content-type protection. Local HTTP does not
  impose HSTS or upgrade-insecure-requests. The frontend policy allows Mantine's
  inline styles, not arbitrary inline scripts.
- CORS accepts configured exact origins only, with no wildcard/reflection or
  cookie credentials. Bearer/idempotency preflight headers are supported. Proxy
  trust remains disabled; limiter IPv6 normalization/validation remains enabled.
- New hashes: Argon2id v19, memory 19456 KiB, time 2, parallelism 1, hash 32 bytes,
  random salts. Existing 1024-character/Unicode passwords avoid bcrypt truncation.
  Unknown-account verification uses a precomputed non-secret Argon2id dummy PHC,
  avoiding import-time KDF work. No automatic rehash/reset is implemented.

## Verification

- Supplied untracked security suite before correction: 1 passed, 5 failed.
- New initial regressions before implementation: 6 failed; afterward the supplied
  and initial new suites passed 12/12. Added coverage also checks query ownership
  bindings and rejected security configuration.
- Existing targeted auth/users/capture/scoring/AI/assignment/concurrency checks:
  48 passed after explicit authenticated fixture updates. Original concurrency
  and idempotency assertions remain unchanged.
- Frontend: 46 passed; production build passed with an unrelated bundle-size warning.
- Python: 47 passed. Contracts: 16 passed using the existing project virtualenv.
  Initial system-Python contracts failed missing jsonschema; no install was needed.
- Production npm audit: 0 findings. Complete audit: 0 high, 0 critical, 2 moderate,
  development-only glob/minimatch migration tooling. This is not zero total findings.
- Initial full Express checks exposed a startup-fixture event race and a 5s
  child-process budget. It now handles already-emitted listening and keeps its
  actual-port/error assertions with a bounded 15s allowance. Final full checks
  use bounded test-process concurrency, not disabled application protections.
- Five known PostgreSQL tests require explicit isolated test-database settings.
  No application database was configured or mutated for a green result.
- Pre-compatibility-correction full tracked Express plus regression snapshot: **152 total, 140 passed,
  5 failed, 7 skipped**. All five failures are the known missing PostgreSQL
  settings in `campaingSchema.test.js`, `dbConnection.test.js`,
  `leadsPostgres.test.js`, `leadsSchema.test.js`, `readinessPostgres.test.js`.
  No remaining startup failure occurred in that bounded run.
- Pre-compatibility-correction supplied-security plus versioned-security snapshot: **14 passed, 0 failed**.
- Nginx headers were structurally reviewed; local executable nginx validation
  was unavailable. A frontend build does not replace deployed `nginx -t`.

## Operational limits

Rate counters are per process and reset on restart. Multiple API replicas need
a shared store and verified proxy topology; no distributed quota claim is made.
Public capture/health/readiness and Python's distinct RS256 service auth remain
unchanged. New public chat, reassignment workflows, bulk jobs and observability
are not invented by this security correction.

Registry certificate-chain failures were resolved using supported Node
`--use-system-ca` for individual commands only. Strict TLS verification stayed
enabled; no global npm setting or certificate installation was changed.

See `express/docs/security.md` and the README role matrix for operation details.

## Source evidence after correction

- `express/src/routes/campaigns.js:35-36`: read and mutation role guards.
- `express/src/routes/leads.js:85-97`: active identity and fail-closed ownership.
- `express/src/infra/leadRepository.js:15-23`: parameterized access predicates;
  subsequent read methods also bind ownership in their data queries.
- `express/src/routes/qualification.js:40-51,84`: strict shared boundary before
  idempotency, without a forbidden-name filter.
- `express/src/routes/qualification.js:112-116`: scoped qualification history.
- `express/src/middlewares/security.js:5,13,25`: headers, origins and limits.
- `express/src/config/security.js:22`: validated factory/environment settings.
- `express/src/infra/passwordHasher.js:8-10,17-38`: declared Argon2id parameters,
  unknown-account equal-work verification and legacy compatibility.


## Bounded compatibility correction

Independent verification reproduced an over-restrictive custom-check key rule:
a published custom criterion ID such as `custom 1` returned 201, but updating its
boolean check returned 400. Textual name fallbacks and Unicode were similarly
rejected. The correction preserves the domain's existing publication contract,
rather than rejecting existing configurations to satisfy a new ASCII policy.

Three real HTTP/domain regression cases were RED before correction: textual IDs,
name fallbacks, and rejection of malicious nested check values. Investigation
also reproduced a parser behavior: the installed Zod record parser omitted an
own `__proto__` key before validating its value, accepting an object-valued entry.
This was boundary mis-validation, not evidence of deployed global pollution.

The boundary now validates every own entry (bounded nonempty text, boolean value)
then constructs safe data properties using Object.fromEntries. Domain merging
already uses object spread; JSON persistence preserves own data keys and the
idempotency canonicalizer uses a null-prototype accumulator. An explicitly
configured `__proto__` boolean remains ordinary data; object-valued pollution
payloads return 400. Scoring checks own boolean properties only: a configured
`constructor` key cannot earn points through Object.prototype inheritance.


Post-correction supplied plus versioned security checks: **17 passed, 0 failed**.
Combined supplied security, versioned security,
compatibility, qualification integration, concurrency/idempotency and affected
domain unit tests: **37 passed, 0 failed**. Final full tracked Express plus
versioned regressions: **155 total, 143 passed, 5 failed, 7 skipped**. The five
failures remain exactly the missing-PostgreSQL-setting tests named above; no new
candidate-caused failure occurred. Unrelated local acceptance files were unchanged.
Correction source: `express/src/routes/qualification.js:10-17` and
`express/src/domain/leads/qualifyLead.js` customCriteria own-boolean lookup.

## PostgreSQL fixture correction after branch CI

The first security-branch CI run (46584908056) reached PostgreSQL and exposed an
isolated lead-test schema gap: administrator history selected `m.turn_result`,
but that fixture had never applied migration 008. The administrator projection
already existed before security hardening; older anonymous test requests simply
did not exercise it. Production authorization and SQL projection were not relaxed.

The fixture now applies `008_add_message_turn_result.sql` and asserts the exact
administrator response, including `turnResult: null` on legacy messages. A
database-free regression checks that the fixture's actual migration list supplies
the column required by the repository projection: RED before correction, GREEN
afterward. Local security/history regressions were rerun; PostgreSQL-backed CI
must confirm the updated isolated schema, not a locally mutated application DB.
