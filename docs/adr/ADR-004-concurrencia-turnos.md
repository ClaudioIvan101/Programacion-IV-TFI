# ADR-004 — Controlamos turnos concurrentes con concurrencia optimista (`xmin`), bloqueos acotados e idempotencia durable

**Estado** · Implementado y verificado en código y pruebas; este documento reconstruye la decisión a partir de las implementaciones y pruebas del repositorio.
**Fecha de implementación en Git** · 22 de noviembre de 2026 (`166ac2f`) con ampliaciones el 30 de noviembre (`ac4a2a6`) y el 1 de diciembre de 2026 (`267b990`, `8880788`).
**Fecha de documentación** · 2 de diciembre de 2026.
**Participantes identificados en Git** · Claudio Gómez, diseño de turnos/OCC (`166ac2f`), `Idempotency-Key` en PostgreSQL y tests concurrentes (`ac4a2a6`, `8880788`). Martín Moschen, reserva transaccional de cuotas de IA bajo `FOR UPDATE OF l` (`267b990`).

## Contexto y problema central

Según `Requisitos.pdf` (§5.8, carrera obligatoria), si dos solicitudes para responder turnos de un mismo lead llegan al mismo tiempo, el sistema no puede generar dos respuestas contradictorias ni dos puntajes distintos para el mismo estado de conversación, ni perder mensajes o contexto.

Aunque el event loop de Node.js ejecuta JavaScript en un solo hilo, cada `await` (lectura en PostgreSQL y llamada HTTP al gateway de IA) cede el control: dos pedidos concurrentes pueden leer el mismo estado de `conversations` y `messages` antes de que ninguno confirme su escritura en la base.

Además existen carreras secundarias en el dominio comercial: asignación simultánea del mismo lead a dos vendedores (`lead_assignments`) y consumo simultáneo del límite de mensajes/tokens/costo de IA entre conversaciones de un mismo lead.

## Opciones consideradas

| Opción | Ventaja | Desventaja |
| --- | --- | --- |
| Concurrencia optimista (`xmin::text`) en `conversations` + `FOR UPDATE OF l` breve solo al reservar cuota + `idempotency_records` en PostgreSQL | No retiene conexiones ni bloqueos de fila mientras se espera al proveedor LLM (hasta 10 s); evita agotar el `pg.Pool` (`max: 10`) y coordina múltiples réplicas desde PostgreSQL sin servicios externos. | Dos pedidos distintos que llegan simultáneamente sobre la misma conversación pueden llegar a invocar al gateway de IA antes de que el segundo detecte el cambio de `xmin` en `saveTurn` y reciba `409`. |
| Bloqueo pesimista (`SELECT ... FOR UPDATE`) sostenido sobre `conversations` durante todo el turno (incluida la llamada al AI Gateway) | Bloquea en fila los turnos simultáneos antes de invocar al gateway, evitando llamadas redundantes cuando hay contención sobre el mismo recurso. | Retiene una conexión del pool PostgreSQL y un lock de fila durante segundos por cada llamada HTTP externa; bajo tráfico concurrente con latencia del LLM agota rápidamente el pool y bloquea operaciones relacionadas del lead. |
| Cola distribuida / lock externo en Redis (`Redlock`) | Permite serializar o encolar turnos por `conversationId` en memoria distribuida antes de tocar PostgreSQL. | Suma otro servicio de infraestructura a desplegar, monitorear y mantener coherente ante fallos parciales frente al estado persistido en PostgreSQL. |

## Decisión

Resolvemos la carrera de turnos conversacionales mediante **control de concurrencia optimista** usando la columna del sistema `xmin::text` de PostgreSQL en `conversations` al confirmar `saveTurn`, combinado con una reserva breve de cuota bajo `FOR UPDATE OF l` antes de llamar al gateway y un almacén transaccional de `Idempotency-Key` en `idempotency_records` para reintentos idempotentes.

Para la derivación comercial usamos bloqueo pesimista corto (`SELECT ... FOR UPDATE` en `leads`) respaldado por `UNIQUE (lead_id)` en `lead_assignments`.

## Cómo funciona la intercalación, el conflicto y la idempotencia

1. **Lectura sin bloqueo largo:** `loadTurn` lee `c.context`, `c.xmin::text AS version`, datos del lead y últimos 40 mensajes, liberando la conexión antes de llamar al gateway.
2. **Reserva breve de cuota (`aiTurnUsageRepository.js`):** si hay límites configurados, una transacción corta toma `FOR UPDATE OF l` sobre `leads`, verifica mensajes/tokens/costo acumulados del lead e inserta una fila en `ai_turn_usage`. Si otra conversación del mismo lead compite, espera solo el instante de esta transacción corta (milisegundos, nunca la llamada al LLM).
3. **Escritura condicional por versión (`saveTurn`):** tras recibir la respuesta validada, una transacción corta ejecuta:
   `UPDATE conversations SET context = $2::jsonb WHERE id = $1 AND xmin::text = $3 RETURNING context`.
   - **Caso ganador:** `xmin` coincide → actualiza `context`, inserta el par de mensajes (`lead` y `assistant` con `turn_result`) y enlaza `assistant_message_id` en `ai_turn_usage`.
   - **Caso perdedor concurrente:** si otro pedido confirmó primero su `saveTurn`, `xmin` cambió → `UPDATE` afecta `0` filas, la transacción hace `ROLLBACK`, `runConversationTurn` lanza `ConversationTurnError('TURN_CONFLICT')` y Express responde **`409 Conflict`**.
4. **Distinción importante (por versión vs. secuencial):** Que exista **un ganador por cada versión `xmin`** no significa que "solo un pedido pueda tener éxito para siempre" cuando los mensajes llegan en momentos distintos. Si el pedido B llega *después* de que A confirmó su transacción, `loadTurn` obtiene el nuevo `xmin` y el historial actualizado, y B procesa válidamente el siguiente turno de la conversación. La exclusión `409` ocurre cuando dos operaciones compiten sobre la **misma instantánea `version`** (o con la misma `Idempotency-Key` con cuerpo distinto / en curso).
5. **Interacción con `Idempotency-Key` (`idempotencyMiddleware` + `idempotency_records`):**
   - Mismo `Idempotency-Key` y mismo cuerpo (`request_hash`): `PRIMARY KEY (scope, actor_scope, idempotency_key)` + `ON CONFLICT DO NOTHING` garantiza exclusión mutua. El primer pedido queda `'in_progress'`; los duplicados simultáneos esperan hasta `40 x 25 ms` (1 s). Si termina en ese plazo, reciben la respuesta guardada (**replay** sin volver a invocar el gateway ni guardar mensajes duplicados); si sigue en curso, reciben `409`. Un fallo (`>= 400`, incluido `TURN_CONFLICT`) libera el registro para permitir reintentos legítimos.
   - Mismo `Idempotency-Key` con distinto cuerpo: respuesta inmediata `409`.
   - Claves distintas simultáneas sobre la misma conversación: ambas atraviesan el middleware de idempotencia y compiten limpiamente en PostgreSQL vía `xmin::text`.
6. **Comportamiento con múltiples instancias:** Tanto `xmin`, `idempotency_records`, `ai_turn_usage` como `lead_assignments` residen en PostgreSQL; varias réplicas de Express (`core-api`) comparten exactamente las mismas garantías transaccionales. *(Solo en pruebas unitarias sin DB se sustituye por el almacén en memoria).*

## Consecuencias y limitaciones

- **Qué garantiza:** Nunca persiste dos pares de respuestas basados en el mismo contexto previo ni sobrescribe silenciosamente el `context` de otro turno; nunca supera las cuotas configuradas por lead (`FOR UPDATE OF l`); nunca asigna un mismo lead dos veces (`FOR UPDATE` + `UNIQUE`).
- **Orden entre turnos:** PostgreSQL admite un solo despacho en la versión vigente antes de invocar al proveedor. Los turnos simultáneos reciben `409` y pueden reintentar sobre el estado nuevo. La aplicación no mantiene una cola FIFO de chat.

## Actualización de etapa 1

PostgreSQL comprueba el `xmin` antes de invocar el proveedor y admite un solo despacho activo por conversación. El lease dura 15 segundos y se protege con un token de propietario. La escritura del par y el cierre del despacho se confirman juntos. Si el proceso se interrumpe después de reservar, la misma clave recupera un turno de revisión humana una vez vencido el lease, sin volver a despachar al proveedor.

Para las altas locales con `Idempotency-Key`, el efecto y su resultado se guardan en la misma transacción. Para etapas con SMTP o con varias calificaciones, se puede recuperar una clave vencida usando la identidad durable de cada efecto. SMTP marca los envíos interrumpidos como inciertos y solo recupera automáticamente los avisos que nunca fueron tomados.

## Actualización de etapa 2

El bloqueo del lead y el índice parcial de la migración 015 mantienen una derivación vigente. El vínculo con la asignación anterior conserva el historial e impide duplicar una reasignación. La revisión humana invalida la versión del contexto cuando publica una respuesta comercial.

## Qué nos haría cambiar de decisión

Reconsideraríamos serializar turnos por `conversationId` mediante cola o lock distribuido antes de invocar al modelo de IA si el costo o las cuotas externas consumidas por llamadas LLM descartadas tras `TURN_CONFLICT` resultaran significativos bajo contención frecuente sobre una misma conversación.

## Referencias y evidencia verificada

- Implementación OCC en turnos: [conversationTurnRepository.js](../../express/src/infra/conversationTurnRepository.js) · [runConversationTurn.js](../../express/src/domain/ai/runConversationTurn.js) · [leads.js](../../express/src/routes/leads.js)
- Cuotas e idempotencia en PostgreSQL: [aiTurnUsageRepository.js](../../express/src/infra/aiTurnUsageRepository.js) · [idempotencyStore.js](../../express/src/infra/idempotencyStore.js) · [idempotency.js](../../express/src/middlewares/idempotency.js)
- Derivación concurrente: [assignmentRepository.js](../../express/src/infra/assignmentRepository.js) · [009_create_lead_assignments.sql](../../express/database/migrations/009_create_lead_assignments.sql)
- Pruebas concurrentes en memoria y PostgreSQL (50+ pedidos): [concurrencia.test.js](../../express/tests/concurrencia/concurrencia.test.js) · [concurrenciaPostgres.test.js](../../express/tests/concurrencia/concurrenciaPostgres.test.js) · [idempotencia.test.js](../../express/tests/concurrencia/idempotencia.test.js)
- Medición sostenida de contención y latencia: [mediciones.md](../mediciones.md)
