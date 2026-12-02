# LeadQual — Etapa 3 de límites y consumo de IA

**1 de diciembre de 2026 · Rama `ft/observabilidad-limites-ia` · Base de etapa 2 `a831d74`**

La consigna §5.8 exige un tiempo límite por llamada, un máximo de tokens por conversación, un máximo de mensajes por lead, un registro del costo estimado y una alternativa humana ante fallos. No fija valores numéricos. La etapa 2 se guardó primero en el commit independiente `a831d74`.

## Límites y valores elegidos

| Variable | Valor predeterminado | Criterio |
| --- | ---: | --- |
| `AI_MAX_TOKENS_PER_CONVERSATION` | 500.000 | Suma la entrada y la salida de los intentos de una conversación. Permite reservar hasta dos intentos aun con el cuerpo máximo de T4 de 100 KiB. |
| `AI_MAX_MESSAGES_PER_LEAD` | 40 | Acota los mensajes admitidos para turnos de IA en todas las conversaciones del lead. Los reintentos con la misma clave cuentan una sola vez. |
| `AI_MAX_COST_NANO_USD_PER_LEAD` | 250.000.000 | Tope estimado de USD 0,25 para todas las conversaciones del lead. Abarca holgadamente la mayor reserva individual con la tarifa inicial, sin dejar abierto el gasto acumulado. |
| `AI_INPUT_NANO_USD_PER_TOKEN`, `AI_OUTPUT_NANO_USD_PER_TOKEN` | 250 y 1.500 | Equivalen a USD 0,25 y USD 1,50 por millón de tokens del plan estándar de Gemini 3.1 Flash-Lite. Se guardan costos enteros en nanodólares. [Precios de Gemini Developer API](https://ai.google.dev/gemini-api/docs/pricing) |
| `AI_GATEWAY_MAX_CONCURRENCY` | 4 por proceso | Limita las llamadas al proveedor y evita acumular espera cuando ya están ocupados todos los cupos. |

Express conserva el plazo de 10 segundos por turno y el máximo de 1.024 tokens de salida por intento. T4 sigue aceptando un plazo de hasta 15 segundos. El gateway usa el tiempo restante después de validar y de esperar por idempotencia, con un único reintento por salida inválida. La saturación devuelve `429` con `Retry-After: 1` al cliente T4. Un turno ya admitido que encuentra saturación, timeout o caída del proveedor queda pendiente de revisión humana. Un turno que excede una cuota se rechaza antes de invocar el gateway.

## Persistencia, concurrencia y reintentos

- La migración 012 agrega `ai_turn_usage`. Antes de despachar, Express bloquea brevemente la fila del lead en PostgreSQL, comprueba los acumulados y reserva capacidad para ambos intentos. Se libera el bloqueo antes de llamar al proveedor. Las cuotas por lead se comparten entre conversaciones y procesos de Express que usan esa base.
- La reserva de entrada se calcula con el doble de los bytes UTF-8 del JSON T4 más 8.192 bytes de margen por intento. Django verifica antes del envío que la solicitud a Gemini y su margen de encuadre quepan en ese presupuesto. La salida queda acotada por `max_tokens` y se comprueba la telemetría de cada intento. Se incluyen los tokens de razonamiento en el costo de salida.
- Con telemetría completa, PostgreSQL concilia la reserva al uso observado de todos los intentos, incluso si la salida fue inválida. Un rechazo confirmado antes de llamar puede informar cero tokens. Cuando el consumo es incierto, se conserva la reserva completa. Si falta el resultado durable de un turno interrumpido, reutilizar su clave devuelve `409` y evita una llamada doble. La estimación se aplica al presupuesto de la aplicación y puede diferir de la factura del proveedor.
- Una clave repetida con el mismo contenido recupera el resultado persistido incluso si la caché HTTP ya no está disponible. Una clave con contenido distinto obtiene `409`. El resultado se vincula a la reserva en la misma transacción que guarda el turno. El frontend conserva la clave en su único reintento de transporte.
- Los turnos históricos contribuyen al límite de mensajes. No existe telemetría histórica para reconstruir su costo o tokenización. Los mensajes manuales se mantienen fuera de la cuota de turnos de IA.
- El cuerpo de T4 conserva su formato. `X-AI-Input-Limit` y `X-AI-Usage` son encabezados opcionales. [API de LeadQual](docs/api.md) · [Contrato T4](contracts/ai-gateway.openapi.yaml)

## Pruebas ejecutadas en Docker

Compose `leadqual-etapa3-limites` inició con PostgreSQL **16.13**, Node **22.23.5**, Python **3.13.18** y un volumen de prueba. Se aplicaron las migraciones **001–012** y una segunda ejecución confirmó que estaban al día.

| Suite | Resultado final |
| --- | --- |
| Express con PostgreSQL real y las tres opciones de pruebas DB habilitadas | **171/171**, 0 fallos, 0 omisiones |
| Django y gateway | **54/54**, `django check` sin observaciones |
| Contratos T4 | **16/16** |
| Frontend | **49/49**, imagen compilada |
| Factory | **4/4**, arnés JS **7/7** |
| Smoke T4 | Aprobado con HTTP real y proveedor simulado |

Las pruebas PostgreSQL habilitaron `RUN_CAPTURE_DB_TESTS=1`, `RUN_USERS_DB_TESTS=1` y `RUN_ASSIGNMENT_DB_TESTS=1`. Para cada tipo de límite, 12 reservas simultáneas compitieron por el último cupo. El resultado fue una admisión y 11 rechazos, con una sola fila de consumo. También se verificaron el límite exacto, el costo compartido entre conversaciones, la conciliación de un 502 medido, el timeout sin telemetría y la migración de turnos históricos.

En la prueba HTTP del Compose completo se configuró un solo mensaje por lead. Dos conversaciones simultáneas devolvieron **200 y 429**. El reintento del turno admitido devolvió **200** con el mismo resultado, y la misma clave con otro contenido devolvió **409**. PostgreSQL registró un solo turno con consumo medido de cero tokens y costo cero del proveedor simulado. Django registró una sola llamada para el ID `4dc1e833-7055-46c2-9e16-b97db4000628`.

Una primera prueba enfocada del frontend esperaba que el turno no enviara clave. Se actualizó la aserción para verificar la nueva clave y la pasada final fue exitosa. Los logs finales están en `%TEMP%/leadqual-etapa3-limites-85a6`.

## Alcance

Gemini se verificó con respuestas HTTP simuladas, incluidas salida inválida, reintento, razonamiento, saturación y timeout. La reserva sin telemetría queda contabilizada y no se reconcilia automáticamente. Los cinco casos de prompt injection quedan para otra etapa. La etapa 3 quedó como cambios locales en la rama, sin merge a `develop`.
