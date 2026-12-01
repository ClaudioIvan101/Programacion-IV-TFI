# LeadQual — Etapa 2 de observabilidad

**1 de diciembre de 2026 · Rama `ft/observabilidad-limites-ia` · Base `81b2f94`**

La implementación cubre la sección 4.4 de la consigna. Se verificó con el entorno Compose de prueba `leadqual-etapa2-observabilidad`, Docker Compose 5.7.0, Node 22.23.5, Python 3.13.18 y PostgreSQL 16.13. Se aplicaron las migraciones 001–011 a un volumen nuevo.

## Cambios y requisitos cumplidos

| Requisito | Implementación y evidencia |
| --- | --- |
| Contexto asíncrono y correlación | El primer middleware de Express crea el contexto con `AsyncLocalStorage`. Valida el UUID entrante de `X-Request-Id` o genera uno nuevo. El cliente del gateway lo obtiene del contexto y Django lo usa en su respuesta y sus logs. Una prueba superpone dos solicitudes en el mismo proceso y comprueba el ID de cada una antes y después de esperar. |
| Manejo único de errores | Express 5 entrega las excepciones de rutas y middlewares al manejador final. Este serializa el mismo sobre para validación, permisos, 404, rate limit, readiness y fallos inesperados. Django usa el mismo sobre y conserva los códigos y encabezados propios de T4. Los estados y las reglas de acceso se preservan. |
| Protección de información | Los logs HTTP de Express y Django tienen campos permitidos. Registran `http.request` y `http.error` con `correlationId`, estado y metadatos. El proxy registra el ID de la respuesta, el estado y la duración. Las pruebas revisaron que los logs y las respuestas omitieran credenciales, cuerpos, URLs, datos personales, errores SQL y stacks. |
| Promesas y frontend | Se probó que si fallan el guardado y la liberación de una respuesta idempotente, el cliente recibe un 500 seguro y correlacionado, sin rechazo de promesa sin gestionar. Los clientes del frontend leen `error.message`, `error.code` y `error.request_id`, conservan mensajes contextuales y manejan respuestas sin JSON. |
| Contrato documentado | El sobre HTTP es `{ "error": { "code": "...", "message": "...", "request_id": "UUID" } }`. El campo `request_id` mantiene la convención de T4. El nombre `correlationId` se usa en el contexto de Express, en sus logs, en los de Django y en el error del frontend. [API](docs/api.md) · [OpenAPI de T4](contracts/ai-gateway.openapi.yaml) |

## Resultados de las suites completas

Las suites se ejecutaron dentro de Docker. Los casos de Express que usan la base se ejecutaron con PostgreSQL real y los indicadores de captación, usuarios y asignaciones activados.

| Suite | Comando dentro del contenedor | Resultado |
| --- | --- | --- |
| Express y PostgreSQL | `npm test`, con `RUN_CAPTURE_DB_TESTS=1`, `RUN_USERS_DB_TESTS=1` y `RUN_ASSIGNMENT_DB_TESTS=1` | **162/162**, 0 fallos, 0 omitidas |
| Django | `python -B -m unittest discover -s tests -v` | **49/49**. `django check --settings=backend.settings` sin observaciones |
| Contratos | `python -B -m unittest discover -s contracts/tests -v` | **16/16** |
| Frontend | `node --test` desde `frontend/` | **48/48**, 0 omitidas. La imagen compiló |
| Factory | `python -B -m unittest discover -s factory/tests -v` y `node --test factory/tests/dashboard.test.mjs` | **4/4** y **7/7**, respectivamente. La primera suite ya invoca el arnés JS |
| Smoke T4 | `node scripts/smoke-t4.mjs` desde `express/` | Aprobado. El mismo ID permitió localizar el turno exitoso y los errores del turno fallido en los dos servicios |

En el Compose completo se probó un turno con datos sintéticos por Nginx → Express → Django, con persistencia en PostgreSQL. El 200 quedó registrado bajo el ID `a872e003-6943-4b8a-9f6d-0d6125531fdd` en los tres servicios. Un 401 mostró el ID `4be74ad6-a825-4646-a353-59d03514f9b4` en la respuesta y en los logs de solicitud y error de Express. Los logs HTTP inspeccionados omitieron los marcadores usados en datos de login, conversación y consulta.

La primera corrida de Django en Docker registró **19 errores** porque el contenedor de prueba carecía de los ejemplos de solicitud. Se montó el directorio completo de contratos y se repitieron los 49 casos. El primer smoke ampliado falló al leer las líneas JSON por una expresión regular mal escapada. Se corrigió el lector y pasó tanto en local como en Docker. Las salidas de Docker se conservaron en `%TEMP%/leadqual-etapa2-observabilidad-6f14`.

## Pendientes y alcance

La sección 4.4 quedó implementada y verificada. Si una respuesta ya empezó a transmitirse cuando falla, Express registra el error correlacionado y cierra la conexión. Las pruebas de IA usaron el proveedor simulado. El comando único del bloque 8 y los límites de consumo del bloque 9 siguen en el diagnóstico de la etapa 1.

El trabajo quedó en el árbol de `ft/observabilidad-limites-ia`, sin commit ni merge a `develop`.
