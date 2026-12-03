# API de LeadQual

## Conversación pública y seguimiento comercial

- `POST /public/forms/:id` devuelve `conversation` con `id`, `token` y `expiresAt`. El token se envía como Bearer a `GET /public/conversations/:id/messages` y `POST /public/conversations/:id/turn`. El POST exige una clave idempotente por mensaje. Solo se devuelven los mensajes de esa conversación y los estados públicos del turno.
- `POST /public/webhooks/messaging` admite eventos `contact` y `message`, con `X-Messaging-Secret` e `Idempotency-Key`. Requiere el canal `simulated_messaging` habilitado para la captación. Cada mensaje acredita la misma credencial de conversación que se devuelve al captar.
- `POST /assignments/:id/reassign` recibe `leadId` y `sellerId`. Administrador y supervisor ven el historial completo. El vendedor ve solo sus asignaciones vigentes. La derivación conserva un resumen de hechos y la calificación usada.
- `GET /reviews` lista las revisiones pendientes. `POST /reviews/:id/resolve` recibe `{ "response": "..." }`; registra el operador, fecha y respuesta visible al lead. Ambas operaciones requieren supervisor o administrador.
- `GET /metrics/conversions?from=AAAA-MM-DD&to=AAAA-MM-DD&campaignId=UUID` agrupa por campaña, filtra por fecha de captación UTC inclusive y calcula tasas sobre los leads captados en ese período. La campaña es opcional. Las etapas son conversación, calificación aprobada, derivación y primer contacto.

Las rutas de este documento son las de Express. El frontend agrega `/api` en el proxy Nginx. Las rutas internas usan `Authorization: Bearer <JWT de usuario>`. Los identificadores de entidad son UUID salvo `:version`, que es un entero. Los cuerpos JSON tienen un tope de 100 KiB. [Matriz de roles y acceso por recurso](../README.md#seguridad-y-permisos) · [ADR de autenticación](adr/ADR-003-jwt-y-autorizacion.md)

## Endpoints

**A** es administrador, **S** supervisor y **V** vendedor. **V propio** indica que la ruta devuelve o modifica solo sus recursos asignados. La columna de errores recoge los casos propios de la ruta. En rutas internas también aplican `401` y `403`. Pueden ocurrir `413` ante un cuerpo demasiado grande y `500` ante un fallo inesperado.

| Método y ruta | Acceso | Entrada y respuesta | Errores propios |
| --- | --- | --- | --- |
| `GET /` | Público | `200`, identificación de la API | — |
| `GET /health` | Público | `200`, `status` y `uptime` en segundos | — |
| `GET /ready` | Público | `200` si PostgreSQL responde y registra el esquema requerido | `503` si falta disponibilidad o esquema |
| `POST /auth/login` | Público | `email`, `password`. `200` con `accessToken`, `tokenType` y `expiresIn` en segundos | `400`, `401` credenciales inválidas o cuenta inactiva, `415`, `429`, `503` login deshabilitado |
| `GET /users` | A | `200`, usuarios | `400` |
| `GET /users/:id` | A | `200`, usuario | `400`, `404` |
| `POST /users` | A | `name`, `email`, `password`, `role`. `201`, usuario creado | `400`, `409` correo o clave en conflicto, `415` |
| `GET /campaigns` | A, S | Query `page`, `limit` y `q` (subcadena literal del nombre, hasta 120 caracteres). `200`, `data` y `pagination` | `400` |
| `GET /campaigns/:id` | A, S | `200`, campaña | `400`, `404` |
| `POST /campaigns` | A | `name`, `objective` y estado o fechas opcionales. `201`, campaña | `400`, `409` clave, `415`, `422` regla de campaña |
| `GET /campaigns/:id/channels` | A | `200`, canales | `400`, `404` |
| `POST /campaigns/:id/channels` | A | `channel` es `form` o `simulated_messaging`. `201`, canal asociado | `400`, `404`, `409` duplicado o clave, `415` |
| `GET /campaigns/:id/forms` | A | `200`, formularios de la campaña | `400`, `404` |
| `GET /forms` | A | `200`, formularios internos | `400` |
| `GET /forms/:id` | A | `200`, formulario | `400`, `404` |
| `POST /forms` | A | `name` y `campaignId` opcional. `201`, formulario | `400`, `404`, `409` clave, `415` |
| `GET /public/forms/:id` | Público | `200`, nombre del formulario disponible | `400`, `404`, `409` formulario deshabilitado, `429` |
| `POST /public/forms/:id` | Público | `name`, email o teléfono y `needs` opcional. `201`, `{"received":true}` | `400`, `409` formulario no disponible o clave en conflicto, `415`, `429` |

| Método y ruta | Acceso | Entrada y respuesta | Errores propios |
| --- | --- | --- | --- |
| `GET /leads` | A, S, V propio | `200`, leads visibles. Con `?include=latestQualification` agrega la última decisión, puntaje y versión de reglas, o `null` si falta calificar. | `400` |
| `GET /leads/:leadId` | A, S, V propio | `200`, lead visible | `400`, `404` |
| `POST /leads` | A | Nombre, email o teléfono válido, origen y datos comerciales opcionales. `201`, lead | `400`, `409` clave de registro, `415` |
| `GET /leads/:leadId/conversations` | A, S, V propio | `200`, conversaciones del lead | `400`, `404` |
| `POST /leads/:leadId/conversations` | A | Cuerpo `{}`. `201`, conversación | `400`, `404`, `409` clave, `415` |
| `GET /conversations/:conversationId` | A, S, V propio | `200`, conversación | `400`, `404` |
| `GET /conversations/:conversationId/messages` | A, S, V propio | `200`, mensajes. Solo A recibe `turnResult` | `400`, `404` |
| `GET /conversations/:conversationId/messages/:messageId` | A, S, V propio | `200`, mensaje de esa conversación | `400`, `404` |
| `POST /conversations/:conversationId/messages` | A | `role` (`lead` o `assistant`) y `content`. `201`, mensaje | `400`, `404`, `409` clave, `415` |
| `GET /conversations/:conversationId/context` | A | `200`, contexto del turno | `400`, `404` |
| `POST /conversations/:conversationId/turn` | A | `content` con texto del lead, hasta 4.000 caracteres. `200`, turno guardado o revisión humana | `400`, `404`, `409`, `415`, `429`, `502`–`504` según el fallo |
| `PATCH /leads/:leadId/qualification-data` | A | Datos para calificar el lead. `200`, datos guardados | `400`, `404`, `415` |
| `PATCH /leads/:leadId/conversations/:conversationId/qualification-data` | A | Datos para calificar con la conversación indicada. `200`, datos guardados | `400`, `404`, `415` |
| `GET /lead-scoring-rule-sets` | A | `200`, versiones de reglas | `400` |
| `POST /lead-scoring-rule-sets` | A | `threshold`, `rules` y opciones de calificación. `201`, versión publicada | `400`, `409` clave, `415` |
| `POST /lead-scoring-rule-sets/:version/activate` | A | `200`, versión activada | `400`, `404`, `409` clave |
| `GET /leads/:leadId/qualifications` | A, S, V propio | `200`, historial de calificación | `400`, `404` |
| `POST /leads/:leadId/qualifications` | A | `ruleSetVersion`. `201`, calificación calculada | `400`, `404`, `409` clave, `415` |
| `POST /leads/requalifications` | A | `ruleSetVersion`. `200`, resumen y conteo de recalificación masiva ingenua | `400`, `404`, `409` clave, `415` |
| `POST /leads/requalification-jobs` | A | `ruleSetVersion`. `202`, trabajo encolado para el worker separado | `400`, `404`, `409` clave, `415` |
| `GET /leads/requalification-jobs/:jobId` | A | `200`, estado, progreso, decisiones y fallos explícitos del trabajo | `400`, `404` |
| `GET /assignments` | A, S, V propio | `200`, listado con `canManage` y `assignments` | `400` |
| `GET /assignments/options` | A, S | `200`, opciones elegibles | `400` |
| `POST /assignments` | A, S | `leadId`, `sellerId`. `201` nueva o `200` por asignación existente al mismo vendedor | `400`, `404`, `409` conflicto de asignación o clave, `415` |
| `POST /assignments/:id/retry` | A, S | `200`, registro de la derivación luego del reintento | `400`, `404`, `409` aviso no reintentable o clave |
| `POST /assignments/:id/first-contact` | V propio | `200`, registro del primer contacto | `400`, `404`, `409` clave |

## Errores y correlación

Express y Django devuelven un sobre JSON. El cliente puede decidir por estado y `error.code`. El mensaje público está separado del error interno.

```json
{
  "error": {
    "code": "INVALID_REQUEST",
    "message": "Invalid JSON body",
    "request_id": "8e76b390-b948-4a72-9db7-82af3325c910"
  }
}
```

| Estado | Código común en Express |
| --- | --- |
| 400, 401, 403, 404 | `INVALID_REQUEST`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND` |
| 409, 413, 415, 422, 429 | `CONFLICT`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `VALIDATION_FAILED`, `RATE_LIMITED` |
| 500, 502, 503, 504 | `INTERNAL_ERROR`, `BAD_GATEWAY`, `SERVICE_UNAVAILABLE`, `DEADLINE_EXCEEDED` |

Express conserva un UUID válido recibido en `X-Request-Id` o genera uno. Lo devuelve en respuestas de aplicación y lo propaga a Django en el turno. `error.request_id` coincide con ese encabezado. `HEAD` conserva los encabezados y omite el cuerpo. Las rutas protegidas conservan el desafío `WWW-Authenticate: Bearer` cuando corresponde.

Los logs JSON de Express y Django se buscan por `correlationId`. `http.request` contiene estado y duración, y `http.error` contiene estado y código. Se registran metadatos y se omiten cuerpos, encabezados con credenciales, consultas, datos sensibles y stacks. Nginx registra el mismo ID si alcanza a recibirlo de Express. Un error del propio proxy puede devolver un formato distinto.

## Idempotencia y límites HTTP

`Idempotency-Key` es opcional donde se aplica el middleware de escrituras. Acepta 1 a 128 caracteres ASCII de letras, dígitos, guion y guion bajo. La misma clave y contenido recuperan una respuesta exitosa guardada para el mismo método, ruta e identidad. Un cuerpo distinto o una operación pendiente pueden dar `409`. El alta interna `POST /leads` usa su propio mecanismo de registro y exige UUID si se proporciona la clave.

Login, captación pública y turno de IA tienen límites separados por IP vista por Express y por proceso. Compose confía solo en la IP asignada a Nginx en su red dedicada. Los dos POST de recalificación comparten un límite por cuenta autenticada. Los valores predeterminados son **10**, **60** y **60** solicitudes respectivamente en **60 segundos**. El límite de tasa devuelve `429` con `Retry-After`, `RateLimit` y `RateLimit-Policy`. [Configuración de seguridad](../express/docs/security.md#configuration)

## Turno de IA

- El éxito contiene `assistantMessage`, `nextQuestionKey`, `missingFields`, `context` y `needsBudgetCurrencyClarification`. Las preguntas salen de un catálogo. Los nuevos datos de operación, monto, moneda y plazo deben coincidir con declaraciones afirmativas reconocidas en el último mensaje. Se admiten frases como «Quiero comprar una vivienda», «Mi presupuesto es de 80 mil dólares» y «Lo necesito este mes», además de las etiquetas `Operación:`, `Presupuesto:`, `Moneda:` y `Plazo:`. Si el lead declara un monto sin moneda, queda pendiente aunque la salida válida de Gemini omita el campo. Una aclaración como «En dólares» completa el monto anterior. Si hay valores incompatibles, ese campo no se actualiza. El contacto se gestiona por formulario.
- El turno aprobado y su historial para administradores pueden incluir `aiAudit`. `proposal` registra por campo si la propuesta válida lo omitió (`omitted`), coincidió con el dato aceptado (`matched`) o se redactó (`redacted`). `acceptedData` registra los datos comerciales nuevos de ese turno y excluye el contacto. `reviewableProposal` conserva presupuesto y moneda propuestos y los valores permitidos por los catálogos de operación y plazo. Para contacto y valores ajenos al catálogo conserva solo una marca de redacción. El texto libre del modelo se descarta. La lectura de `aiAudit` está restringida a administradores activos. El historial anterior y los turnos derivados a revisión pueden carecer de este registro.
- Ante un fallo de proveedor cubierto, Express guarda el mensaje y devuelve `200` con `assistantMessage` y `humanReviewRequired: true`. La falta de configuración del turno devuelve `503`. Una escritura que perdió la versión de la conversación devuelve `409`.
- El presupuesto usa valores configurables. De forma predeterminada admite **500.000 tokens por conversación**, **40 mensajes de IA por lead** y **USD 0,25 de costo estimado por lead**. Express reserva en PostgreSQL antes de invocar el gateway. Si no queda capacidad, devuelve `429` con el mensaje de la cuota y no llama a Django. Ese rechazo es distinto del límite HTTP por IP.
- El turno de Express tiene **10 s** de plazo y solicita hasta **1.024 tokens de salida por intento**. La entrada T4 se acota a **40 mensajes y 100 KiB**. El gateway usa el último mensaje del lead para invocar al proveedor y permite un reintento de la salida inválida. Limita a **4** llamadas concurrentes por proceso de manera predeterminada.
- La misma clave y contenido recuperan el turno persistido. Una reserva sin telemetría conserva su costo estimado y evita un despacho doble con la misma clave. [Configuración y unidades](../.env.example) · [ADR del gateway](adr/ADR-006-ai-gateway.md)

Django expone `GET /health`, `GET /ready` y el `POST /v1/structured-completions` interno. Las dos sondas admiten `HEAD`. En desarrollo también se exponen `GET/HEAD /demo/complete` y `GET/HEAD /demo/partial`. T4 exige su JWT de servicio, `Idempotency-Key`, un `X-Request-Id` válido y `X-Deadline` con un plazo de hasta **15 s**. Si el gateway rechaza un ID ausente o inválido, genera el ID de la respuesta. La cabecera interna opcional `X-AI-Proposal` transporta solo cuatro estados separados por coma en orden contacto, necesidades, presupuesto y urgencia. `X-AI-Proposal-Record` lleva una proyección auditable acotada, codificada en Base64URL. Express valida ambas cabeceras con el mismo ID de correlación y un cuerpo T4 válido. El contrato propio enumera los códigos de error de T4. [OpenAPI interno](../contracts/ai-gateway.openapi.yaml)

## Ejemplos JSON para Postman

Para probar en Postman sin usar la interfaz web:

- **URL base:** `http://127.0.0.1:3000` (Express directo) o `http://127.0.0.1:8080/api` (proxy Nginx).
- **Headers en rutas con cuerpo JSON:** `Content-Type: application/json`.
- **Headers en rutas internas:** `Authorization: Bearer <accessToken>` (obtenido en `POST /auth/login`).
- **Header recomendado/obligatorio de idempotencia:** `Idempotency-Key: <uuid>` (en `POST /leads`, `/public/conversations/:id/turn` y `/public/webhooks/messaging` es obligatorio usar un UUID o clave alfanumérica única por operación).
- **IDs del entorno cargado por `npm run setup`:**
  - Campaña demo: `3bd11f3c-1dea-4f99-84b9-04826a6a1211` (canales `form` y `simulated_messaging` habilitados)
  - Campaña Lanzamiento Palermo: `3bd11f3c-1dea-4f99-84b9-04826a6a1212`
  - Formulario Consulta General: `a1000000-0000-4000-8000-000000000001`
  - Landing Palermo 2 Ambientes: `a1000000-0000-4000-8000-000000000002`
  - Lead listo para derivar (`Lucas Pereyra`, 100 pts, `Calificado`): `b1000000-0000-4000-8000-000000000002`
  - Lead pendiente de primer contacto (`Martín Acosta`, asignado a `Vendedora Demo`): asignación `d1000000-0000-4000-8000-000000000004`

### 1. Autenticación y usuarios

`POST /auth/login` (público — devuelve `accessToken`):

```json
{
  "email": "admin@example.invalid",
  "password": "Demo-Inmobiliaria-2026!"
}
```

*(Otras cuentas del seed con la misma contraseña: `supervisor@example.invalid`, `vendedor@example.invalid` y `vendedor.norte@example.invalid`.)*

`POST /users` (Administrador):

```json
{
  "name": "María López",
  "email": "maria.lopez@example.invalid",
  "password": "Clave-Prueba-Segura-2026!",
  "role": "vendedor"
}
```

### 2. Campañas, canales y formularios

`POST /campaigns` (Administrador):

```json
{
  "name": "Campaña Zona Norte",
  "objective": "Captar compradores de casas y departamentos 3 ambientes",
  "status": "active"
}
```

`POST /campaigns/:id/channels` (Administrador — habilitar `"form"` o `"simulated_messaging"`):

```json
{
  "channel": "form"
}
```

`POST /forms` (Administrador — `campaignId` es opcional):

```json
{
  "name": "Landing Zona Norte",
  "campaignId": "3bd11f3c-1dea-4f99-84b9-04826a6a1211"
}
```

### 3. Captación pública y mensajería simulada

`POST /public/forms/:id` (público — ejemplo con el formulario del seed `a1000000-0000-4000-8000-000000000001`; requiere `name` y al menos `email` o `phone`; devuelve `conversation.id` y `conversation.token`):

```json
{
  "name": "Laura Gómez",
  "email": "laura.gomez@example.invalid",
  "phone": "+54 11 5555-0199",
  "needs": "Busco departamento 2 ambientes en Palermo"
}
```

`POST /public/conversations/:id/turn` (público — usar `Authorization: Bearer <conversation.token>` y header `Idempotency-Key` obligatorio):

```json
{
  "content": "Quiero comprar un departamento. Mi presupuesto es de 140000 USD y lo necesito este mes."
}
```

`POST /public/webhooks/messaging` (requiere headers `X-Messaging-Secret` con el valor de `.env` y `Idempotency-Key` — evento de alta `contact`):

```json
{
  "type": "contact",
  "campaignId": "3bd11f3c-1dea-4f99-84b9-04826a6a1211",
  "contact": {
    "name": "Carlos Ruiz",
    "phone": "+54 11 5555-0144",
    "needs": "Departamento 3 ambientes"
  }
}
```

`POST /public/webhooks/messaging` (evento `message` usando `conversation.id` y `conversation.token` devueltos por el alta anterior):

```json
{
  "type": "message",
  "conversationId": "<conversation.id>",
  "token": "<conversation.token>",
  "content": "Tengo presupuesto de 130000 USD con crédito aprobado para mudarme en 1 a 3 meses."
}
```

### 4. Leads, conversaciones y turno IA interno

`POST /leads` (Administrador — todos los campos comerciales son opcionales):

```json
{
  "name": "Julián Castro",
  "email": "julian.castro@example.invalid",
  "phone": "+54 11 5555-0188",
  "campaignId": "3bd11f3c-1dea-4f99-84b9-04826a6a1211",
  "channel": "form",
  "formId": "a1000000-0000-4000-8000-000000000001",
  "needs": "Departamento 2 ambientes con balcón",
  "zone": "Palermo",
  "financing": "Contado / Propios",
  "budgetAmount": 145000,
  "budgetCurrency": "USD",
  "urgency": "Inmediata (0-30 días)"
}
```

`POST /leads/:leadId/conversations` (Administrador):

```json
{}
```

`POST /conversations/:conversationId/messages` (Administrador — `role` es `"lead"` o `"assistant"`):

```json
{
  "role": "lead",
  "content": "Hola, quisiera coordinar una visita para la semana próxima."
}
```

`POST /conversations/:conversationId/turn` (Administrador — invoca al gateway de IA y guarda el turno):

```json
{
  "content": "Quiero comprar un departamento en Recoleta. Mi presupuesto es de 150000 USD y quiero cerrar este mes."
}
```

### 5. Datos comerciales, reglas y calificación

`PATCH /leads/:leadId/qualification-data` y `PATCH /leads/:leadId/conversations/:conversationId/qualification-data` (Administrador — todos los campos son opcionales):

```json
{
  "needs": "Compra de departamento 2 ambientes con cochera",
  "zone": "Palermo",
  "financing": "Contado / Propios",
  "urgency": "Inmediata (0-30 días)",
  "budgetAmount": 145000,
  "budgetCurrency": "USD",
  "customChecks": {}
}
```

`POST /lead-scoring-rule-sets` (Administrador — ejemplo mínimo):

```json
{
  "name": "Regla rápida demo",
  "status": "active",
  "threshold": 70,
  "discardThreshold": 45,
  "rules": [
    {
      "type": "minimumBudget",
      "currency": "USD",
      "minimumAmount": 120000,
      "points": 45,
      "partialEnabled": true,
      "partialPoints": 20
    },
    {
      "type": "hasNeeds",
      "points": 20
    },
    {
      "type": "hasUrgency",
      "points": 20
    },
    {
      "type": "dataCompleteness",
      "fullPoints": 15,
      "partialPoints": 5
    }
  ]
}
```

`POST /lead-scoring-rule-sets/:version/activate` (Administrador):

```json
{}
```

`POST /leads/:leadId/qualifications` (Administrador — usar el número de versión devuelto al publicar o `2` del seed):

```json
{
  "ruleSetVersion": 2
}
```

`POST /leads/requalifications` y `POST /leads/requalification-jobs` (Administrador):

```json
{
  "ruleSetVersion": 2
}
```

### 6. Derivación comercial y revisión humana

`POST /assignments` (Administrador o Supervisor — requiere que el lead tenga calificación `qualified`; `sellerId` se consulta en `GET /assignments/options`):

```json
{
  "leadId": "b1000000-0000-4000-8000-000000000002",
  "sellerId": "<uuid-del-vendedor-de-GET-/assignments/options>"
}
```

`POST /assignments/:id/reassign` (Administrador o Supervisor):

```json
{
  "leadId": "b1000000-0000-4000-8000-000000000002",
  "sellerId": "<uuid-de-otro-vendedor-activo>"
}
```

`POST /assignments/:id/retry` (Administrador o Supervisor — sin cuerpo o `{}`) y `POST /assignments/:id/first-contact` (Vendedor asignado — por ejemplo con `d1000000-0000-4000-8000-000000000004` logueado como `vendedor@example.invalid`):

```json
{}
```

`POST /reviews/:id/resolve` (Administrador o Supervisor — consultar `:id` pendiente en `GET /reviews`):

```json
{
  "response": "Hola Camila, sí evaluamos permutas parciales. Un asesor se comunicará para revisar tu propiedad."
}
```
