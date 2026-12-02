# ADR-007 — Cola persistente en PostgreSQL (`SKIP LOCKED`) y worker separado para recalificación masiva

**Estado** · Aceptado e implementado; validado con mediciones reales comparativas en base PostgreSQL aislada ([mediciones.md](../mediciones.md)).
**Fecha de implementación en Git** · 1 de diciembre de 2026 (`01668f0`, `e8de972`, `6e54ded`).
**Fecha de documentación** · 1 de diciembre de 2026 (`6e54ded`); ampliado y cerrado con mediciones reales el 2 de diciembre de 2026.
**Participantes identificados en Git** · Claudio Gómez (`01668f0`, `e8de972`, `6e54ded`).

## Contexto

La recalificación masiva de `2.000+` leads históricos (`Requisitos.pdf` §4.7 y §5.8) no debe degradar las conversaciones activas ni perder el estado del lote ante reinicios o fallos transitorios. Procesar las 2.000 calificaciones de forma ingenua dentro del pedido HTTP de Express (`POST /leads/requalifications`) mantiene abierta una solicitud prolongada y comparte conexiones del pool, CPU y event loop con el tráfico interactivo en vivo.

## Opciones consideradas

| Opción | Ventaja | Desventaja |
| --- | --- | --- |
| Procesamiento ingenuo secuencial en el proceso HTTP de Express | Implementación mínima; cero coordinación entre procesos. | Ocupa un handler HTTP durante toda la corrida, compite por el mismo event loop y pool que las conversaciones, no persiste progreso por tarea y no recupera interrupciones ante `SIGTERM`/reinicio. |
| Cola persistente en PostgreSQL (`FOR UPDATE SKIP LOCKED`) y proceso worker independiente ([worker.js](../../express/src/worker.js)) | Reutiliza PostgreSQL sin añadir infraestructura nueva; separa aceptación (`202 Accepted`) de ejecución; permite múltiples consumidores concurrentes, reintentos con espera (`250 ms`, `1.000 ms`), recuperación de leases vencidos e idempotencia por `operation_id`. | Incorpora un segundo proceso Node.js con consumo propio de CPU y memoria RSS, además de sobrecarga de sondeo y transacciones de reclamo en PostgreSQL. |
| Worker Threads o chunking dentro del mismo proceso / Broker externo (Redis + BullMQ) | Worker Threads evita otro servicio; Redis reduce consultas de sondeo bajo alto caudal. | Worker Threads/chunking siguen compartiendo proceso, ciclo de vida y pool con la API HTTP sin durabilidad automática entre reinicios; un broker externo introduce otro servicio y requiere reconciliar fallos entre dos almacenamientos. |

## Decisión

Persistimos trabajos (`requalification_jobs`) y tareas (`requalification_tasks`) en PostgreSQL y separamos la aceptación HTTP (`POST /leads/requalification-jobs` → `202 Accepted` y `GET /leads/requalification-jobs/:jobId` para administradores activos) de la ejecución en un worker separado ([worker.js](../../express/src/worker.js)) con concurrencia acotada (`REQUALIFICATION_WORKER_CONCURRENCY`, por defecto `2`), reclamo mediante transacciones cortas con `FOR UPDATE SKIP LOCKED`, hasta 3 intentos con esperas de `250 ms` y `1.000 ms`, recuperación de tareas con lease vencido e idempotencia durable vía `UNIQUE (operation_id)` en `lead_qualifications`.

## Consecuencias y limitaciones

- **Preservación de conversaciones activas:** Las tareas toman lectura compartida (`FOR SHARE OF l`) sobre los hechos del lead y solo insertan en `lead_qualifications`, sin sobrescribir mensajes, contexto ni datos actualizados por turnos o `PATCH` concurrentes.
- **Recuperación y ausencia de duplicados:** Si un worker falla tras insertar la calificación o cae con lease activo, otro consumidor reclama la tarea tras vencer `lease_expires_at` y `ON CONFLICT (operation_id)` evita duplicar la fila en `lead_qualifications`.
- **Costo combinado API + Worker:** El desacople traslada la carga de CPU y memoria del trabajo pesado a otro proceso, aumentando la memoria RSS total combinada de despliegue respecto de ejecutar un solo proceso (`139.48 MiB` RSS y `14.047 ms` CPU totales medidos vs. `90.22 MiB` y `2.907 ms` en API ingenua).
- **Evidencia experimental en base aislada ([mediciones.md](../mediciones.md)):** Sobre `2.000` leads en `3` repeticiones (`10 s` calentamiento + `60 s` medidos), la cola redujo la latencia `p95` del chat (`1840.40 ms` vs. `1931.80 ms` ingenua y `1900.70 ms` referencia), mientras el lote completo tardó `146.109 ms` (`13.69 leads/s`) frente a `116.410 ms` (`17.18 leads/s`) por el costo de persistir, reclamar y serializar el cierre de `2.000` tareas en PostgreSQL.
- **Limitación operativa actual:** En `worker.js`, el worker sondea PostgreSQL (`DEFAULT_POLL_INTERVAL_MS = 50 ms`) sin notificaciones push `LISTEN/NOTIFY`, `syncJobCompletion` serializa el cierre final sobre `requalification_jobs FOR UPDATE` bajo `READ COMMITTED`, y el límite del gateway se aplica por proceso. Desde la etapa 2, cada lead pasa por T4 en el carril batch; el gateway conserva al menos un cupo para live. El extractor aporta solo hechos faltantes y el worker calcula con la regla versionada en Express. [Medición posterior con T4](../mediciones.md#etapa-2--recalificación-con-t4)

## Qué nos haría cambiar de decisión

Reconsideraríamos migrar a `LISTEN/NOTIFY` o a un broker dedicado (Redis/RabbitMQ) si el número de trabajos asíncronos creciera al punto de que el sondeo periódico en PostgreSQL generara carga innecesaria de lectura o si el throughput requerido superara la capacidad de coordinación de `requalification_tasks`.

## Referencias

- Migración: [013_create_requalification_queue.sql](../../express/database/migrations/013_create_requalification_queue.sql)
- Cola y worker: [requalificationQueueRepository.js](../../express/src/infra/requalificationQueueRepository.js) · [requalificationWorker.js](../../express/src/services/requalificationWorker.js) · [worker.js](../../express/src/worker.js)
- Pruebas adversas y mediciones: [stage4QueueWorker.test.js](../../express/tests/performance/stage4QueueWorker.test.js) · [stage5-compare.js](../../express/scripts/performance/stage5-compare.js) · [mediciones.md](../mediciones.md)
