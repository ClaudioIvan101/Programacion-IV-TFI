# Proyecto inmobiliario — Programación IV

Express gestiona la persistencia comercial en PostgreSQL. El gateway Python
usa Django y responde con el adaptador falso en las pruebas.

## Entorno local con Docker

Requiere **Docker Desktop instalado y en ejecución**, con contenedores Linux y
Docker Compose disponible (`docker compose version`). Ejecutar los comandos de
esta sección desde la raíz del repositorio.

[compose.yaml](compose.yaml) inicia la interfaz, los backends y la infraestructura local.

| Servicio | Uso y acceso |
| --- | --- |
| PostgreSQL 16 (`db`) | Base de datos, accesible como `db:5432` dentro de la red Docker `backend`. Sus datos persisten en el volumen nombrado `postgres_data`. |
| Mailpit (`mailpit`) | Captura correos de prueba, sin enviarlos a destinatarios externos. SMTP interno en `mailpit:1025`; interfaz web en [http://localhost:8025](http://localhost:8025), publicada solo en `127.0.0.1`. |
| Express (`core-api`) | API principal, publicada en `127.0.0.1:3000`. |
| Django (`ai-gateway`) | Gateway con adaptador falso, accesible en `ai-gateway:3100` dentro de la red `backend`. |
| React (`frontend`) | Interfaz inicial en [http://127.0.0.1:8080](http://127.0.0.1:8080). Docker instala sus dependencias y compila Vite; no requiere Node.js en la máquina anfitriona para abrirla. |

PostgreSQL, SMTP y el gateway usan puertos internos de Docker.

### Preparar y evaluar desde un clon limpio

Requiere Node.js 22 LTS y Docker Desktop con contenedores Linux. En la raíz:

```bash
npm run setup
npm test
```

`setup` copia `.env.example` si falta `.env`, genera valores locales donde
hay marcadores y prepara las claves de servicio ignoradas por Git. Inicia
PostgreSQL, Express, Django, React y Mailpit, aplica todas las migraciones,
carga cuentas de demo y deja en ejecución el worker. La base debe empezar
con `test_` o terminar en `_test`. El script conserva valores existentes
y el seed conserva cuentas y campañas ya registradas. La demo usa IA
falsa de forma predeterminada.

Comprobaciones en el host:

```bash
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/ready
curl -fsS http://127.0.0.1:8080/api/health
```

Express tiene healthcheck de proceso para que el arranque de los servicios
pueda preceder a las migraciones. `/ready` verifica PostgreSQL y el registro
de todas las migraciones, hasta 014. Los contenedores Express y worker
tienen un tiempo de apagado acotado. Django deja de aceptar conexiones
ante SIGTERM y espera los pedidos activos hasta su propio plazo.

Para la demo, abrí `http://127.0.0.1:8080` o usá
[docs/leadqual-demo.http](docs/leadqual-demo.http). La colección lee
`LEADQUAL_DEMO_EMAIL` y `LEADQUAL_DEMO_PASSWORD`. Las tres cuentas
ficticias (`admin@example.invalid`, `supervisor@example.invalid`,
`vendedor@example.invalid`) usan `Demo-Inmobiliaria-2026!` en bases
descartables. Mailpit captura el correo localmente. Si el puerto 8025
está ocupado, configurá `LEADQUAL_MAILPIT_PORT` en `.env`. Si el
segmento Docker reservado para el proxy está ocupado, configurá juntos
`LEADQUAL_PROXY_SUBNET`, `LEADQUAL_PROXY_IP` y `LEADQUAL_CORE_PROXY_IP`.

Para un entorno sin datos de demo, completá `.env`, arrancá con
`docker compose up -d --build --wait`, aplicá `docker compose exec core-api npm run migrate`
y creá el primer administrador con `docker compose exec core-api npm run admin:create-first`
desde una terminal interactiva. En ese entorno la integración T4 se
habilita con `node scripts/generate-service-jwt-keys.mjs` y
`node scripts/compose-t4.mjs up -d --build --wait`. Para iniciar el
worker separado, usá `node scripts/compose-t4.mjs --profile worker up -d core-worker`.
El proveedor real requiere configurar `AI_GATEWAY_PROVIDER=gemini` y
una `GEMINI_API_KEY` local.

Para detener la demo y conservar los datos:

```bash
node scripts/compose-t4.mjs --profile worker down
```

## Backend Express

Requiere Node.js 22.9 o superior y una instancia PostgreSQL accesible configurada con `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` y `JWT_SECRET_HEX` (ver `express/.env.example` o el entorno de proceso). Para desarrollo local fuera de Docker desde `express/`:

```bash
npm ci
npm run migrate
npm run admin:create-first
npm start
```

Para procesar trabajos en cola (`POST /leads/requalification-jobs`), ejecutar en una terminal separada desde `express/`:

```bash
npm run worker
```

La API escucha en `http://localhost:3000`; `GET /health` reporta disponibilidad del proceso y `GET /ready` valida PostgreSQL y las migraciones `001`–`014`.

### Comandos de evaluación (copia limpia en base aislada)

Para una copia limpia en Windows PowerShell, con Docker Desktop activo,
Node 22.9+ y Python 3.13, desde la raíz del repositorio:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r python/requirements.txt -r contracts/requirements-test.txt
npm ci --prefix frontend
docker run -d --name leadqual-evaluation-db -e POSTGRES_DB=leadqual_eval_test -e POSTGRES_USER=eval_user -e POSTGRES_PASSWORD=eval_local_password -p 127.0.0.1::5432 postgres:16
$port = (docker port leadqual-evaluation-db 5432).Split(':')[-1]
$env:PGHOST = '127.0.0.1'
$env:PGPORT = $port
$env:PGDATABASE = 'leadqual_eval_test'
$env:PGUSER = 'eval_user'
$env:PGPASSWORD = 'eval_local_password'
$env:PYTHON = (Resolve-Path '.venv/Scripts/python.exe').Path
$env:JWT_SECRET_HEX = node -p "require('node:crypto').randomBytes(32).toString('hex')"
```

Esperar a que `docker exec leadqual-evaluation-db pg_isready -U eval_user -d leadqual_eval_test`
responda `accepting connections`. Si el nombre del contenedor ya existe, elegir
otro: no eliminar recursos existentes. La contraseña mostrada es exclusivamente
para esta base aislada y no debe reutilizarse en otros entornos.

Después, con esa base PostgreSQL **aislada y descartable**:

```powershell
cd express
npm ci
$env:NODE_ENV = 'test'
$env:ALLOW_DEMO_SEED = 'yes'
$env:RUN_DB_TESTS = '1'
npm run setup
npm run lint
npm run test:all
```

Para iniciar la API con esa configuración ejecutar `npm start` desde `express/`.
`POST http://127.0.0.1:3000/auth/login` recibe `email` y `password` JSON. La
interfaz requiere arrancar el frontend aparte; estos comandos preparan la API
y la base, no levantan automáticamente la interfaz ni el gateway.

`setup` aplica migraciones y ejecuta el seed; `seed` no sobrescribe usuarios ni
campañas existentes. Usar exclusivamente en una base de evaluación: crea cuentas
ficticias `admin@example.invalid`, `supervisor@example.invalid` y
`vendedor@example.invalid` con la contraseña **`Demo-Inmobiliaria-2026!`** y
hash Argon2id. Si el correo ya existe, no cambia su contraseña. Para habilitar
login se necesita `JWT_SECRET_HEX` válido; nunca usar esas cuentas en producción.

`test:all` ejecuta Express, frontend, Python, contratos, factory y smoke T4; requiere las
dependencias Python de `python/requirements.txt` y `contracts/requirements-test.txt`,
y PostgreSQL de pruebas configurado para los tests de integración. Definir
`PYTHON` con la ruta del intérprete del entorno virtual si no es `python`.
`RUN_DB_TESTS=1` habilita las tres suites PostgreSQL opcionales y exige que
`PGDATABASE` comience con `test_` o termine en `_test`; el nombre no garantiza
aislamiento, por lo que debe comprobarse el destino antes de ejecutar pruebas.
Los tests adicionales Node del profesor pueden ubicarse en
`express/tests/evaluation/`; el ejecutor los incluye si existe esa carpeta.
Estos comandos no preparan Docker automáticamente.

Documentación principal del sistema: [modelo](docs/modelo.md), [API](docs/api.md), [ADR](docs/adr/README.md),
[mediciones](docs/mediciones.md), [bloque 7](docs/block-7-checklist.md) y [ataque](docs/ataque.md).

## Backend Python

Gateway Django verificado con Python 3.13. Desde la raíz:

```bash
cd python
python -m pip install -r requirements.txt
python -m backend
```

El proceso responde en `http://127.0.0.1:8000/health`. La ruta `/ready`
comprueba la disponibilidad del adaptador falso.
Pruebas: ejecutar `python -m unittest discover -s tests -v` desde `python/`.
Este backend toma `HOST` y `PORT` del entorno del proceso; no carga `.env`.

Detener cualquiera de los servidores con Ctrl+C.

## Pruebas automáticas

Desde la raíz, con Node.js 22 y Docker, ejecutá `npm test`. El comando crea
un entorno temporal aislado (`compose.test.yaml`, base `leadqual_test` en `tmpfs`) con PostgreSQL 16 real, ejecuta setup y lint, y luego ejecuta las suites de Express (incluyendo DB y concurrencia), Django, contratos, frontend, factory y el smoke T4 con el proveedor simulado. Incluye k6 para la comprobación de parseo del arnés y elimina contenedores y volúmenes temporales al finalizar. GitHub Actions usa el mismo comando de evaluación.

Las suites por componente también pueden correrse por separado:

- **Express y PostgreSQL (sin Compose).** Apuntando a una instancia PostgreSQL **aislada** cuyo nombre comience con `test_` o termine en `_test`, ejecutar desde `express/` con `RUN_DB_TESTS=1`: `npm run test:all` (o `node --test`). No apuntar pruebas de esquema a la base de desarrollo de Compose.
- **Conversación pública y mensajería.** Compartí un formulario con el canal habilitado desde Captación. Al enviarlo, el lead puede continuar en la misma pestaña con una credencial propia de siete días. El simulador usa el webhook de la [colección](docs/leadqual-demo.http) y lee el secreto local `MESSAGING_WEBHOOK_SECRET_HEX` generado en `.env` por setup. El simulador envía una clave idempotente por evento y reutiliza la credencial devuelta al captar.
- **Seguimiento comercial.** En Resumen se muestran las conversiones por cohorte de captación y las revisiones pendientes. En Derivación se consulta el resumen, se reasigna y se conserva el historial.
- **Worker de recalificación masiva.** La API acepta el trabajo (`POST /leads/requalification-jobs` → `202`) y un proceso separado procesa `requalification_tasks`: `npm run setup` arranca el worker separado con el gateway T4 configurado. El gateway deja un cupo reservado para turnos en vivo y la cola reintenta los fallos transitorios hasta tres intentos. Desde `express/`, `npm run worker` requiere la misma URL y clave de servicio del gateway para procesar lote con IA.
- **Evaluación comparativa de rendimiento (Bloque 7).** Con PostgreSQL local reservado en `block7_benchmark_test` (`BLOCK7_PGHOST`, `BLOCK7_PGPORT`, `BLOCK7_PGUSER`, `BLOCK7_PGPASSWORD`, `BLOCK7_ALLOW_SCHEMA_RESET='block7-stage1-v1'`), `k6` y `python/.venv`: `node scripts/performance/stage5-compare.js --run` desde `express/`.
- **Django.** Desde `python/`, ejecutar `python -m pip install -r requirements.txt` y `python -m unittest discover -s tests -v` con Python 3.13.
  y `python -m unittest discover -s tests -v` con Python 3.13.
- **Contratos T4.** Desde la raíz, ejecutar
  `python -m pip install -r contracts/requirements-test.txt` y
  `python -m unittest discover -s contracts/tests -v` con Python 3.13. Valida
  OpenAPI, esquemas, ejemplos y el adaptador falso en proceso.

## Documentación

- [Estructura y configuración de Express](express/README.md)
- [Uso y límites del backend Python](python/README.md)
- [Controles y verificación de seguridad](express/docs/security.md)

### Derivación comercial

Un administrador o supervisor puede abrir **Derivación**, seleccionar a un
interesado con su última calificación aprobada y asignarle un vendedor activo.
Express guarda la asignación y la versión de la calificación antes de solicitar
el aviso por SMTP. Cada interesado admite una asignación; repetir la solicitud
para el mismo vendedor no vuelve a enviar el aviso.

En Compose el SMTP se queda en Mailpit: los correos se capturan en
[http://127.0.0.1:8025](http://127.0.0.1:8025), no se envían a buzones reales.
La aceptación SMTP no confirma la lectura. Los avisos pendientes o con fallo
confirmado admiten hasta tres intentos totales; un envío incierto requiere
verificación manual, no un reenvío automático.

Al iniciar sesión como el vendedor asignado, el tablero **Derivación** muestra
sus interesados y permite registrar el primer contacto una sola vez. El tiempo
se mide desde la asignación hasta ese registro, no desde la apertura del correo.

Si la imagen anterior responde «Not found» en Captación o Derivación, vuelva
a compilar ambos servicios y aplique las migraciones de la base:

```bash
docker compose up -d --build --wait core-api frontend
docker compose exec -T core-api npm run migrate
```

Si una red administrada intercepta HTTPS, un PEM de la CA **ya confiable**
puede pasarse solo a la compilación sin desactivar TLS ni agregarlo al repositorio:

```powershell
$env:LEADQUAL_NPM_CA_FILE = 'C:/ruta/ca-confiable.pem'
docker compose -f compose.yaml -f compose.local-ca.yaml up -d --build --wait core-api frontend
docker compose exec -T core-api npm run migrate
```


## Seguridad y permisos

Las rutas internas exigen un JWT válido y el estado/rol actual de la cuenta en
el servidor. Cambiar un ID no concede acceso a recursos ajenos.

| Operación | Administrador | Supervisor | Vendedor | Público |
| --- | --- | --- | --- | --- |
| Campañas: consultar | Sí | Sí | No | No |
| Campañas, canales y formularios: gestionar | Sí | No | No | No |
| Leads y conversaciones: consultar | Todos | Todos | Solo asignados | No |
| Leads, conversaciones y mensajes: crear internamente | Sí | No | No | No |
| Turno IA, contexto y salida estructurada completa | Sí | No | No | No |
| Historial de calificación | Todos | Todos | Solo leads asignados | No |
| Reglas y calificación: modificar | Sí | No | No | No |
| Recalificación masiva (ingenua y trabajos en cola) | Sí | No | No | No |
| Asignaciones: consultar | Todas | Todas | Solo propias | No |
| Asignar, reasignar y reintentar avisos | Sí | Sí | No | No |
| Registrar primer contacto | No | No | Solo asignación propia | No |
| Usuarios: gestionar | Sí | No | No | No |
| Consultar/enviar formulario público | Sí | Sí | Sí | Sí |
| Métricas de conversión y revisión humana | Sí | Sí | No | No |
| Conversar con credencial pública | Una conversación con credencial propia | Una conversación con credencial propia | Una conversación con credencial propia | Una conversación con credencial propia |
| Login, salud y disponibilidad | Sí | Sí | Sí | Sí |

Las contraseñas nuevas utilizan Argon2id (19456KiB,2iteraciones,1vía,32bytes y
salt aleatorio). Las cuentas activas con scrypt migran a Argon2id al iniciar sesión con la contraseña correcta. La actualización condicional conserva cualquier cambio simultáneo de contraseña.
Los límites de login, IA, captación pública y recalificación devuelven 429 y datos de reintento. La recalificación se limita por cuenta, y la variante ingenua acepta un lote en curso por proceso. Los demás límites usan la IP vista por Express. En Compose se confía únicamente en el Nginx de la red dedicada, que reemplaza los encabezados reenviados. Los contadores son locales a cada proceso. CORS permite solo orígenes explícitos y no
sustituye autenticación. El frontend conserva su proxy de mismo origen `/api`.

La evaluación de etapa 1 actualizó las dependencias transitivas de migración. La lista de avisos vigente se consulta con `npm audit --prefix express` y `npm audit --prefix frontend`. Consulte [la guía de seguridad](express/docs/security.md)
y [el informe del bloque5](docs/security-review.md) para configuración y límites.
