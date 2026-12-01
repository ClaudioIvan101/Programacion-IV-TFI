# API principal

| Método y ruta | Descripción | Respuesta |
| --- | --- | --- |
| `GET /health` | Indica que Express está activo. | `200` con el estado y el tiempo de actividad. |
| `GET /ready` | Verifica la conexión a PostgreSQL y el esquema requerido. | `200` con `{"status":"ok"}` o `503` con el sobre de error. |

## Correlación de solicitudes

La API acepta un UUID en `X-Request-Id`. Express lo conserva si es válido y genera un UUID nuevo si el encabezado falta o es inválido. Devuelve `X-Request-Id` en respuestas exitosas y de error. Cuando llama a Django para resolver un turno, propaga el mismo ID. La clave de idempotencia conserva su función de identificar operaciones repetidas.

El POST interno T4 sigue exigiendo un `X-Request-Id` válido en la entrada. Si el gateway rechaza una solicitud sin ID válido, genera un UUID para su respuesta y sus logs. [Contrato OpenAPI del gateway](../contracts/ai-gateway.openapi.yaml)

## Errores HTTP

Express y Django usan el siguiente objeto. `error.request_id` coincide con `X-Request-Id`. En una respuesta a `HEAD` se conserva el encabezado y se omite el cuerpo.

```json
{
  "error": {
    "code": "INVALID_REQUEST",
    "message": "Invalid JSON body",
    "request_id": "8e76b390-b948-4a72-9db7-82af3325c910"
  }
}
```

El cliente puede usar el estado HTTP y el código para decidir qué hacer. El mensaje es texto seguro para mostrar. Los encabezados de protocolo se conservan cuando corresponden, incluidos `WWW-Authenticate`, `Allow`, `Retry-After` y los encabezados de límite de tasa.

| Estado | Código común en Express |
| --- | --- |
| 400, 401, 403, 404, 405 | `INVALID_REQUEST`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `METHOD_NOT_ALLOWED` |
| 409, 413, 415, 422, 429 | `CONFLICT`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `VALIDATION_FAILED`, `RATE_LIMITED` |
| 500, 502, 503, 504 | `INTERNAL_ERROR`, `BAD_GATEWAY`, `SERVICE_UNAVAILABLE`, `DEADLINE_EXCEEDED` |

T4 conserva sus códigos específicos, como `IDEMPOTENCY_CONFLICT` e `INVALID_PROVIDER_RESPONSE`. [Errores y reintentos del gateway](../contracts/README.md#errores)

## Logs HTTP

Cada servicio emite una línea JSON por solicitud. Ante un error emite otra línea con el código. Se pueden buscar ambas por `correlationId`, el mismo UUID que recibe el cliente.

```json
{"timestamp":"2026-12-01T18:00:00.000Z","service":"express","correlationId":"8e76b390-b948-4a72-9db7-82af3325c910","method":"POST","event":"http.error","level":"warn","status":400,"code":"INVALID_REQUEST"}
```

`http.request` agrega `durationMs`. Express registra `aborted` si la conexión se cerró antes de terminar. Los logs de aplicación usan campos permitidos y omiten rutas, parámetros, cuerpos, encabezados, credenciales, tokens, datos personales y el error original. El registro de acceso del proxy usa el ID de la respuesta de Express, el estado y el tiempo. Si el transporte ya envió el encabezado y parte del cuerpo, el error se registra y se cierra la conexión.

## Cuotas del turno de IA

`POST /conversations/:conversationId/turn` comprueba los tokens acumulados de esa conversación y los mensajes y costo estimado acumulados del lead. Un `429` indica que el turno no entró en el presupuesto. El mensaje identifica el límite y orienta a revisión humana. Cuando el gateway se satura o falla durante un turno admitido, se conserva el flujo de revisión humana.

Un cliente puede reenviar `Idempotency-Key` con el mismo contenido para recuperar un turno guardado. Si esa operación sigue pendiente o cambia el contenido, recibe `409`. Un intento admitido antes de un fallo incierto mantiene su reserva. El frontend reintenta una vez tras un fallo de transporte con la misma clave.
