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

### Preparar e iniciar

Si todavía no existe `.env`, copiar [.env.example](.env.example) a `.env` en la
raíz (en PowerShell: `Copy-Item .env.example .env`). **No sobrescribir un `.env`
existente** ni reutilizar credenciales de otros entornos.

Las tres variables son obligatorias y no pueden quedar vacías:

| Variable | Propósito |
| --- | --- |
| `POSTGRES_DB` | Nombre de la base inicial. |
| `POSTGRES_USER` | Usuario de inicialización de PostgreSQL; solo para desarrollo. |
| `POSTGRES_PASSWORD` | Contraseña local: reemplazar el marcador del ejemplo antes de iniciar. |

El archivo de ejemplo contiene únicamente valores ficticios. Mantener `.env`
y cualquier credencial fuera de Git. Las variables del entorno de la terminal
tienen prioridad sobre `.env`. Mailpit no requiere variables en este Compose.

```bash
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
docker compose exec db sh -c 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
docker compose exec core-api npm run migrate
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:8080/api/health
docker compose exec ai-gateway python -c "from urllib.request import urlopen; print(urlopen('http://127.0.0.1:3100/health').status, urlopen('http://127.0.0.1:3100/ready').status)"
```

La primera ejecución puede descargar las imágenes. `db` y `ai-gateway` deben
figurar como `healthy`. Ejecutar las migraciones antes de probar las rutas que
usan datos. Express expone `/health` y `/ready`; este último comprueba PostgreSQL y las migraciones requeridas.
La interfaz de Mailpit debe abrir en el puerto 8025. Si un puerto publicado ya
está ocupado, usar otro puerto de host con un archivo Compose local de
sobrescritura. Mantener `--quiet` al compartir la validación de la configuración
para evitar exponer contraseñas.

El frontend reenvía las solicitudes con prefijo `/api/` a Express; por
ejemplo, `/api/health` en el frontend llama a `/health` en Express. Para
editarlo con recarga automática, mantener Express en Docker y ejecutar
`npm ci` y `npm run dev` desde `frontend/`.

### Habilitar el turno conversacional T4

El Compose base arranca sin claves de servicio y no habilita el turno. Para
probar la integración real entre Express y el gateway, generar las claves una
sola vez y usar el lanzador del archivo Compose opcional:

```bash
node scripts/generate-service-jwt-keys.mjs
node scripts/compose-t4.mjs config --quiet
node scripts/compose-t4.mjs up -d --build --wait
node scripts/compose-t4.mjs exec core-api npm run migrate
```

El generador no sobrescribe claves. Los archivos en `secrets/` no se versionan.
El lanzador pasa los PEM solo a Compose, que los monta como archivos de solo
lectura: la clave privada en Express y la pública en Django, con el usuario
de cada contenedor. Se requiere soporte de [secretos de origen `environment`](https://docs.docker.com/reference/compose-file/container-spec/#secrets)
en Docker Compose. Para
llamar al turno desde Express se necesita además un JWT de usuario emitido por
`POST /auth/login` para un administrador activo; configurar `JWT_SECRET_HEX`
localmente y crear el primer administrador mediante el procedimiento de
[arranque de autenticación](express/docs/capture-auth.md).

### Probar una conversación

Para usar Gemini, definí estas dos variables en el archivo local `.env` de
la raíz. Reemplazá el marcador por la clave que copiaste de Google AI Studio.

```dotenv
AI_GATEWAY_PROVIDER=gemini
GEMINI_API_KEY=TU_CLAVE
```

Compose entrega la variable al gateway de Django. Para una prueba local sin
llamadas externas, seleccioná `AI_GATEWAY_PROVIDER=fake` en el mismo archivo.
Abrí **Chat** en la interfaz o usá la [colección HTTP de demo](docs/leadqual-demo.http)
con datos ficticios.

### Detener y conservar los datos

```bash
docker compose down
```

Si se habilitó el turno T4, usar `node scripts/compose-t4.mjs down`.

Detiene y elimina los contenedores y la red, pero conserva el volumen de
PostgreSQL. **No agregar `-v`/`--volumes`** salvo que se quiera borrar la base.
Cambiar `POSTGRES_*` en `.env` no reconfigura una base ya inicializada: conservar
los valores existentes o planificar una migración explícita, sin eliminar datos
para resolver diferencias de credenciales.

Referencia: [inicio con Compose](https://docs.docker.com/reference/cli/docker/compose/up/),
[detención y volúmenes](https://docs.docker.com/reference/cli/docker/compose/down/) e
[interpolación de variables](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/).

## Backend Express

### Comandos de evaluación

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
npm run seed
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

`test:all` ejecuta suites de Express, frontend, Python y contratos; requiere las
dependencias Python de `python/requirements.txt` y `contracts/requirements-test.txt`,
y PostgreSQL de pruebas configurado para los tests de integración. Definir
`PYTHON` con la ruta del intérprete del entorno virtual si no es `python`.
`RUN_DB_TESTS=1` habilita las tres suites PostgreSQL opcionales y exige que
`PGDATABASE` comience con `test_` o termine en `_test`; el nombre no garantiza
aislamiento, por lo que debe comprobarse el destino antes de ejecutar pruebas.
Los tests adicionales Node del profesor pueden ubicarse en
`express/tests/evaluation/`; el ejecutor los incluye si existe esa carpeta.
Estos comandos no preparan Docker automáticamente.

Documentación: [modelo](docs/modelo.md), [ADR](docs/adr/README.md),
[API](docs/api.md), [mediciones](docs/mediciones.md) y [ataque](docs/ataque.md).

Requiere Node.js 22.9 o superior. Para ejecutar Express fuera de Docker,
definir `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` y `PGPASSWORD` para una
instancia PostgreSQL accesible. Desde la raíz del repositorio:

```bash
cd express
npm ci
npm run migrate
npm start
```

La API estará disponible en `http://localhost:3000`; el estado se consulta en
`GET /health`. `HOST`, `PORT` y `NODE_ENV` se pueden configurar en `express/.env`.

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
un entorno temporal con PostgreSQL real, aplica migraciones y ejecuta las
suites de Express, Django, contratos, frontend, factory y el smoke T4. Usa
el proveedor simulado y elimina sus contenedores al terminar. Los datos
del entorno normal de LeadQual quedan en su propio proyecto Compose.

GitHub Actions ejecuta tres jobs independientes en cada push y pull request.
Los resultados aparecen en la pestaña **Actions** del repositorio.

- **Express y PostgreSQL.** Con el Compose anterior en marcha, ejecutar
  `docker compose exec -T -e RUN_CAPTURE_DB_TESTS=1 -e RUN_USERS_DB_TESTS=1 core-api npm test`
  (o `RUN_DB_TESTS=1 npm run test:all` contra una base aislada cuyo nombre termine en `_test`).
- **Worker de recalificación masiva.** La API acepta el trabajo (`POST /leads/requalification-jobs` → `202`) y un proceso separado procesa `requalification_tasks`: ejecutar `npm run worker` desde `express/` (o `docker compose exec -T core-api npm run worker` sobre el entorno Compose).
- **Django.** Desde `python/`, ejecutar `python -m pip install -r requirements.txt`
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
| Asignaciones: consultar | Todas | Todas | Solo propias | No |
| Asignar y reintentar avisos | Sí | Sí | No | No |
| Registrar primer contacto | No | No | Solo asignación propia | No |
| Usuarios: gestionar | Sí | No | No | No |
| Consultar/enviar formulario público | Sí | Sí | Sí | Sí |
| Login, salud y disponibilidad | Sí | Sí | Sí | Sí |

Las contraseñas nuevas utilizan Argon2id (19456KiB,2iteraciones,1vía,32bytes y
salt aleatorio). Las cuentas scrypt existentes conservan la verificación; no se
fuerza un cambio ni se realiza migración automática en este bloque.
Los límites de login, IA y captación pública devuelven 429 y datos de reintento.
Son contadores locales por proceso: varias réplicas requieren un almacén compartido
y topología de proxies verificada. CORS permite solo orígenes explícitos y no
sustituye autenticación. El frontend conserva su proxy de mismo origen `/api`.

Auditoría de producción: 0 vulnerabilidades. Auditoría completa: 2 moderadas de
desarrollo (glob/minimatch de migraciones), 0 altas/0 críticas. No se presentan las
moderadas como resueltas. Consulte [la guía de seguridad](express/docs/security.md)
y [el informe del bloque5](docs/security-review.md) para configuración y límites.
