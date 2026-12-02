# Backend Express (`core-api`)

API principal y worker comercial de LeadQual sobre Node.js `>= 22.9` (ESM nativo), Express 5 y PostgreSQL 16. Gestiona campañas, captación pública e interna, leads, conversaciones con contexto T4, cuotas de IA, calificación determinística, recalificación masiva (ingenua y en cola), derivación comercial y usuarios.

## Estructura real

```text
express/
|-- index.js                  # Punto de entrada: importa src/server.js
|-- package.json              # Scripts, motores y dependencias (type: "module")
|-- .env.example              # Plantilla mínima local (HOST, PORT, NODE_ENV)
|-- database/
|   `-- migrations/           # Migraciones SQL ordenadas 001..013 (node-pg-migrate)
|-- scripts/
|   |-- create-first-admin.js # Alta interactiva de primer administrador (Argon2id)
|   |-- setup.js              # Migraciones + seed de demo (requiere NODE_ENV=test y ALLOW_DEMO_SEED=yes)
|   |-- seed.js               # Cuentas y campaña ficticias para bases descartables
|   |-- run-suites.js         # Ejecutor unificado npm run test:all
|   |-- smoke-t4.mjs          # Prueba HTTP real Express JWT RS256 -> Django T4
|   `-- performance/          # Harness reproducible k6 + PostgreSQL aislado (Etapas 1-5)
|-- src/
|   |-- app.js                # Configura Helmet, CORS, límites, correlación y rutas (sin listen)
|   |-- composition.js        # Cableado de repositorios PostgreSQL, casos de uso, IA y métricas
|   |-- server.js             # Escucha HTTP y enlaza SIGINT/SIGTERM con shutdown.js
|   |-- shutdown.js           # Apagado ordenado con límite timeoutMs (10 s)
|   |-- worker.js             # Proceso worker separado para la cola de recalificación (SKIP LOCKED)
|   |-- cli/                  # CLI auxiliar (previewLeadQualification.js)
|   |-- config/               # Validación de entorno (env.js, database-env.js, security.js, aiLimits.js)
|   |-- domain/               # Reglas de negocio puras (campaigns, capture, leads, users, assignments, ai)
|   |-- infra/                # Adaptadores PostgreSQL, Argon2id, JWT, SMTP, AI Gateway (Ajv2020) y memoria/
|   |-- routes/               # Enrutadores HTTP + validación Zod e idempotencia
|   |-- controllers/          # Salud (/health) y disponibilidad (/ready)
|   |-- middlewares/          # JWT/RBAC, AsyncLocalStorage/errorHandler, idempotency, rate-limit/CORS
|   |-- http/                 # HttpError y contexto de correlación (X-Request-Id)
|   `-- validators/           # Validadores puros (puerto)
|-- tests/
|   |-- unit/                 # Pruebas unitarias aisladas del dominio y componentes
|   |-- integration/          # Rutas HTTP, seguridad, observabilidad y suites PostgreSQL opcionales
|   |-- concurrencia/         # Concurrencia OCC (xmin), asignaciones, idempotencia y cierre de cola
|   |-- performance/          # Contratos del experimento, worker/reintentos, k6 inspect y comparador
|   `-- helpers/              # Auxiliares compartidos de pruebas
`-- docs/                     # Guías de autenticación, captación, origen y seguridad
```

Las decisiones de diseño se encuentran documentadas en [docs/adr/README.md](../docs/adr/README.md) y los contratos HTTP completos en [docs/api.md](../docs/api.md).

## Configuración y ejecución local

1. Instalar dependencias desde `express/`: `npm ci`
2. Definir variables en el entorno (o `.env` de `express/` / raíz en Compose): `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` y `JWT_SECRET_HEX` (64 hexadecimales). Node carga `--env-file-if-exists=.env` sin sobrescribir variables ya presentes en el proceso.
3. Aplicar migraciones y crear el primer usuario administrador:

```bash
npm run migrate
npm run admin:create-first
```

4. Iniciar la API y, si se van a procesar trabajos en cola (`POST /leads/requalification-jobs`), iniciar el worker en otro proceso:

```bash
npm start
npm run worker
```

| Script | Propósito |
| --- | --- |
| `npm start` / `npm run dev` | Inicia el servidor HTTP (`index.js` -> `src/server.js`), con recarga en `--watch` para `dev`. |
| `npm run worker` | Inicia el consumidor de `requalification_tasks` (`src/worker.js`, `REQUALIFICATION_WORKER_CONCURRENCY` por defecto `4`). |
| `npm run migrate` | Ejecuta las migraciones pendientes `001`–`013` en `database/migrations/`. |
| `npm run admin:create-first` | Crea interactivamente el primer administrador si no existe ninguno (`Argon2id`). |
| `npm run setup` / `npm run seed` | Migra y siembra datos ficticios de demostración; exige `NODE_ENV=test` y `ALLOW_DEMO_SEED=yes` en una base descartable. |
| `npm run lint` | Ejecuta ESLint sobre `src/`, `scripts/` y `tests/`. |
| `npm test` | Corre `node --test`; las pruebas de PostgreSQL opcionales requieren `PG*` de una base de prueba (`*_test`). |
| `npm run test:all` | Ejecuta las suites de Express, Frontend, Python, Contratos y evaluaciones externas en `tests/evaluation/` (`RUN_DB_TESTS=1` habilita todas las suites SQL). |

`NODE_ENV` acepta `development`, `test` o `production` (por defecto `development`); un valor inválido impide iniciar. `GET /health` reporta liveness del proceso y `GET /ready` verifica conectividad con PostgreSQL y presencia de las migraciones requeridas (`001`–`013`).

## Seguridad y controles

Consultar [controles y operación de seguridad](docs/security.md), [autenticación y alta inicial](docs/user-auth.md), [autenticación de captación](docs/capture-auth.md) y la [matriz de permisos](../README.md#seguridad-y-permisos).
