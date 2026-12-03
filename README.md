# LeadQual · Programación IV

LeadQual capta consultas inmobiliarias, conversa con los interesados, calcula el puntaje con reglas configurables y permite derivarlos a vendedores. Express mantiene el estado comercial en PostgreSQL. Django encapsula la IA. React y Nginx ofrecen el acceso web.

## Evaluar desde cero

Requisitos: Git, Node.js 22 LTS actualizado con npm y Docker Desktop o Docker Engine con Compose v2. Docker debe estar en ejecución con contenedores Linux. Para la demo y la suite no se requiere una instalación local de PostgreSQL, Python o k6.

```bash
git clone https://github.com/ClaudioIvan101/Programacion-IV-TFI.git LeadQual
cd LeadQual
```

Mientras el PR esté abierto, cambiá a su rama con `git switch ft/correcciones-finales`. Una vez integrada en `main`, el clon ya queda en la rama de entrega. Ejecutá desde la raíz:

```bash
node --version
docker compose version
npm run setup
npm test
```

`setup` genera la configuración y las claves locales ignoradas por Git, aplica migraciones 001–016, carga datos ficticios completos en una base descartable (4 cuentas de prueba, 3 campañas con canales `form` y `simulated_messaging` habilitados, formularios, reglas de puntaje con versión v2 activa, 8 leads en todos los estados del embudo, derivaciones y una revisión humana pendiente) y levanta el worker. Si ya existe `.env`, conserva los valores configurados y el seed no sobrescribe registros existentes. La base de demo debe empezar por `test_` o terminar en `_test`.

| Servicio | Acceso |
| --- | --- |
| Frontend | [http://127.0.0.1:8080](http://127.0.0.1:8080) |
| API por Nginx (prefijo `/api`) | `http://127.0.0.1:8080/api` · salud en [http://127.0.0.1:8080/api/health](http://127.0.0.1:8080/api/health) |
| Express directo (sin prefijo `/api`) | `http://127.0.0.1:3000` · [http://127.0.0.1:3000/health](http://127.0.0.1:3000/health) y [http://127.0.0.1:3000/ready](http://127.0.0.1:3000/ready) |
| Mailpit | [http://127.0.0.1:8025](http://127.0.0.1:8025), SMTP interno en `mailpit:1025` |
| Django, PostgreSQL y worker | En la red interna de Compose. Django escucha en `ai-gateway:3100` y PostgreSQL en `db:5432`. |

### Probar la API directamente (sin usar la web)

Si evaluás el proyecto únicamente por HTTP (Postman, Insomnia, `curl` o REST Client):

- **URL base:** usá `http://127.0.0.1:3000` (Express directo, por ejemplo `POST http://127.0.0.1:3000/auth/login`) o `http://127.0.0.1:8080/api` (proxy Nginx, por ejemplo `POST http://127.0.0.1:8080/api/auth/login`).
- **Lista completa de endpoints, roles y errores:** consultá [la referencia de API](docs/api.md).
- **Ejemplos JSON listos para copiar en Postman:** consultá [ejemplos JSON para Postman](docs/api.md#ejemplos-json-para-postman) (incluye UUIDs reales del seed y headers requeridos).
- **Colección lista para ejecutar en orden:** abrí [la colección REST Client](docs/leadqual-demo.http) (VS Code REST Client) o usá este ejemplo inicial para obtener el token Bearer:

```bash
curl -sS -X POST http://127.0.0.1:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@example.invalid","password":"Demo-Inmobiliaria-2026!"}'
```

> **Flujo de negocio resumido:** Campañas y canales (`Campañas` / `Captación`) → Conversación IA (`Chat`) → Regla activa (`Reglas de puntaje`) → Evaluación (`Calificar interesado`) → Asignación (`Derivación`). **Para poder derivar un lead a un vendedor, debe alcanzar el estado `Calificado` (`qualified`) en su última evaluación.**

Comprobación portable de disponibilidad desde la raíz.

```bash
node -e "Promise.all([3000,8080].map(port=>fetch('http://127.0.0.1:'+port+(port===8080?'/api/ready':'/ready')))).then(responses=>{console.log(responses.map(r=>r.status));process.exitCode=responses.every(r=>r.ok)?0:1}).catch(()=>{process.exitCode=1})"
```

### Cuentas de demo y primer administrador

Las cuatro cuentas generadas por `npm run setup` usan la contraseña pública de prueba `Demo-Inmobiliaria-2026!`. Son datos ficticios para la base descartable local.

| Rol | Cuenta de demo | Qué probar |
| --- | --- | --- |
| Administrador | `admin@example.invalid` | Crear campañas, habilitar canales, configurar reglas y publicar una versión activa. |
| Supervisor | `supervisor@example.invalid` | Revisar conversiones, resolver contingencias y reasignar vendedores. |
| Vendedor (1) | `vendedor@example.invalid` | Ver solo sus derivaciones vigentes y registrar el primer contacto pendiente. |
| Vendedor (2) | `vendedor.norte@example.invalid` | Segundo vendedor activo para probar reasignaciones desde **Derivación**. |
| Lead | Sin cuenta | Abrir un formulario público, conversar y consultar sus respuestas. |

Para una base vacía sin cuentas de demo, copiá `.env.example` a `.env`, completá `POSTGRES_PASSWORD` y `JWT_SECRET_HEX` con valores locales distintos y usá un volumen nuevo de Compose. Para generar 32 bytes aleatorios en hexadecimal, ejecutá `node -p "require('node:crypto').randomBytes(32).toString('hex')"` una vez por valor. Creá el administrador en una terminal interactiva. El comando oculta la contraseña y valida un mínimo de 12 caracteres.

```bash
node scripts/generate-service-jwt-keys.mjs
node scripts/compose-t4.mjs up -d --build --wait --wait-timeout 240
node scripts/compose-t4.mjs exec -T core-api npm run migrate
node scripts/compose-t4.mjs exec core-api npm run admin:create-first
node scripts/compose-t4.mjs --profile worker up -d --wait core-worker
```

Después de iniciar sesión como administrador, creá las cuentas de prueba de supervisor y vendedor desde **Usuarios**. Para habilitar el webhook en este entorno, agregá `MESSAGING_WEBHOOK_SECRET_HEX` a `.env` antes de iniciar los servicios. Si Express ya está en ejecución, aplicá el cambio con `node scripts/compose-t4.mjs up -d --wait --force-recreate core-api`.

### Recorrido para la defensa

1. Como administrador, publicá una regla activa en **Reglas de puntaje**. Para la demo podés usar un presupuesto mínimo de USD 70.000, 2 puntos por ese criterio y un umbral de 2. Creá una campaña, habilitá **formulario** y **mensajería simulada**, y compartí el formulario desde **Captación**.
2. Abrí el enlace público en una ventana privada y enviá el formulario con datos ficticios. En el chat, indicá la operación, el presupuesto con su moneda y el plazo. Por ejemplo, `Operación: compra`, `Presupuesto: 80000 USD` y `Plazo: este mes`. Express guarda la calificación automática con la regla activa cuando el turno público queda completo, con monto y moneda resueltos.
3. En **Derivación**, asigná el lead calificado. Abrí Mailpit y verificá puntaje y resumen. Como supervisor podés reasignarlo a otro vendedor activo. Como vendedor, registrá el primer contacto.
4. En **Resumen**, elegí la campaña y el período de captación en UTC. Allí aparece también el circuito de revisión humana si falla la IA. Podés detener solo el gateway con `node scripts/compose-t4.mjs stop ai-gateway`, enviar un turno, resolver la revisión y luego arrancar de nuevo con `node scripts/compose-t4.mjs up -d --wait ai-gateway`.
5. En **Reglas de puntaje**, encolá una recalificación y observá el progreso. Para la demostración masiva, mantené el proveedor falso.
6. La [colección REST Client](docs/leadqual-demo.http) cubre las rutas HTTP en orden. Configurá las variables del editor `LEADQUAL_DEMO_EMAIL` y `LEADQUAL_DEMO_PASSWORD`. El webhook utiliza el valor local `MESSAGING_WEBHOOK_SECRET_HEX`. Para revisión humana, reasignación y métricas, la colección también indica los identificadores, vendedores y fechas que hay que configurar. Los casos defensivos se registran en [la bitácora](docs/ataque.md).

### Cambiar de proveedor

La instalación usa `AI_GATEWAY_PROVIDER=fake` por defecto. El proveedor es determinista y funciona con `GEMINI_API_KEY` vacía. Es el modo de las pruebas, la demo reproducible y las mediciones de 2.000 leads.

Para una prueba chica con Gemini, abrí [Google AI Studio · API keys](https://aistudio.google.com/apikey), iniciá sesión con Google y elegí **Create API key**. Seleccioná o creá un proyecto con acceso al nivel gratuito. Copiá la clave solo al `.env` ignorado por Git. La implementación usa `gemini-3.1-flash-lite`, modelo con acceso gratuito sujeto a cuenta, región, cuota y condiciones del proyecto. Confirmá el nivel activo antes de hacer llamadas si querés evitar cargos. [Guía oficial de claves](https://ai.google.dev/gemini-api/docs/api-key) · [Precios y nivel gratuito de Gemini](https://ai.google.dev/gemini-api/docs/pricing)

```dotenv
AI_GATEWAY_PROVIDER=gemini
GEMINI_API_KEY=
```

Completá el valor en tu archivo local y aplicá el cambio con el comando:

```bash
node scripts/compose-t4.mjs up -d --wait --force-recreate ai-gateway
```

Probá siempre con cuentas y leads ficticios. Para probar un lote real, usá una base descartable con uno o dos leads. Volvé a escribir `AI_GATEWAY_PROVIDER=fake` y vaciá `GEMINI_API_KEY`, luego repetí el comando de recreación. Una variable de entorno del proceso puede tener prioridad sobre `.env`.

### Tests y mediciones

```bash
npm test
npm audit --prefix express
npm audit --prefix frontend
```

`npm test` crea un entorno temporal con PostgreSQL 16 real. Ejecuta migraciones, seed, lint, suites de Express, Django, contratos, frontend y factory, además del smoke HTTP de T4. GitHub Actions usa la misma entrada. El [informe de mediciones](docs/mediciones.md#etapa-2--recalificación-con-t4) incluye el comando para generar los datos y ejecutar las dos variantes con el proveedor falso. Prepará Node 22, Python con las dependencias del gateway, k6 y la base aislada que indica el informe.

### Errores frecuentes

| Síntoma | Qué revisar |
| --- | --- |
| Docker no conecta | Abrí Docker Desktop y verificá `docker compose version` y `docker info`. |
| `/health` responde 200 y `/ready` responde 503 | Revisá que el setup haya aplicado las migraciones 001–016 y que PostgreSQL esté sano. |
| Puerto 8025 ocupado | Cambiá `LEADQUAL_MAILPIT_PORT` en `.env`. Para los puertos 3000 y 8080, detené el servicio local que ya los usa antes de iniciar otro proyecto. |
| Red de proxy superpuesta | Elegí un segmento Docker libre y cambiá juntos `LEADQUAL_PROXY_SUBNET`, `LEADQUAL_PROXY_IP` y `LEADQUAL_CORE_PROXY_IP`. |
| Servicio T4 no listo | Validá el overlay con `node scripts/compose-t4.mjs --profile worker config --quiet`. Revisá con `node scripts/compose-t4.mjs --profile worker ps`. |
| Gemini devuelve contingencia o agota cuota | Revisá proveedor y clave locales, acceso del proyecto a `gemini-3.1-flash-lite` y límites del nivel activo. Para continuar sin costo, volvé al proveedor falso. |
| El primer administrador ya existe | Usá la cuenta del entorno actual o creá una base vacía con el procedimiento anterior. El seed de demo ya crea un administrador. |

Para detener los servicios conservando el volumen de datos:

```bash
node scripts/compose-t4.mjs --profile worker down
```

## Documentación

- [Modelo y diagrama](docs/modelo.md)
- [API y OpenAPI de T4](docs/api.md)
- [Colección de peticiones](docs/leadqual-demo.http)
- [Decisiones de arquitectura](docs/adr/README.md)
- [Mediciones de la carrera y la recalificación](docs/mediciones.md)
- [Bitácora y regresión defensiva](docs/ataque.md)
- [Auditoría final](AUDITORIA_FINAL_DEFINITIVA.md)
- [Estructura y configuración de Express](express/README.md)
- [Uso y límites del backend Python](python/README.md)
- [Controles y verificación de seguridad](express/docs/security.md)

### Derivación comercial

Un administrador o supervisor puede abrir **Derivación**, seleccionar a un
interesado con su última calificación aprobada y asignarle un vendedor activo.
Express guarda la asignación, la versión de la calificación y el resumen antes de solicitar el aviso por SMTP. Cada interesado tiene como máximo una asignación vigente. Al reasignar, el sistema conserva la anterior en el historial y el nuevo vendedor recibe su propio aviso. Repetir la misma operación no genera otro correo.

En Compose el SMTP se queda en Mailpit: los correos se capturan en
[http://127.0.0.1:8025](http://127.0.0.1:8025), no se envían a buzones reales.
La aceptación SMTP no confirma la lectura. Los avisos pendientes o con fallo
confirmado admiten hasta tres intentos totales; un envío incierto requiere
verificación manual, no un reenvío automático.

Al iniciar sesión como el vendedor asignado, el tablero **Derivación** muestra
sus interesados y permite registrar el primer contacto una sola vez. El tiempo
se mide desde la asignación hasta ese registro, no desde la apertura del correo.

Si una imagen anterior responde «Not found» en Captación o Derivación, recompilá los servicios y aplicá las migraciones conservando la configuración T4.

```bash
node scripts/compose-t4.mjs up -d --build --wait core-api frontend
node scripts/compose-t4.mjs exec -T core-api npm run migrate
```

Si una red administrada intercepta HTTPS, un PEM de la CA **ya confiable**
puede pasarse solo a la compilación sin desactivar TLS ni agregarlo al repositorio:

```powershell
$env:LEADQUAL_NPM_CA_FILE = 'C:/ruta/ca-confiable.pem'
node scripts/compose-t4.mjs -f compose.local-ca.yaml up -d --build --wait core-api frontend
node scripts/compose-t4.mjs exec -T core-api npm run migrate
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
| Asignaciones: consultar | Vigentes e historial | Vigentes e historial | Solo propias vigentes | No |
| Asignar, reasignar y reintentar avisos | Sí | Sí | No | No |
| Registrar primer contacto | No | No | Solo asignación propia vigente | No |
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
