# ADR-007 — Cola persistente en PostgreSQL y worker separado para recalificación masiva

**Estado** · Implementado en código y pruebas offline; pendiente de mediciones reales en base aislada (`block7_benchmark_test`).
**Fecha de registro** · 1 de diciembre de 2026.

## Contexto

La recalificación masiva de `2.000+` leads no debe degradar las conversaciones activas ni dejar el trabajo a mitad de camino si el servidor se reinicia. El procesamiento ingenuo directo dentro del proceso HTTP de Express ejecuta cientos o miles de transacciones secuenciales por pedido, ocupa conexiones y comparte CPU y event loop con los turnos conversacionales y consultas comerciales.

## Opciones consideradas

| Opción | Ventaja | Costo |
| --- | --- | --- |
| Procesamiento directo en el proceso HTTP de la API | Cero infraestructura adicional y respuesta inmediata en escenarios chicos. | Acopla el lote al event loop, pool y ciclo de vida del servidor HTTP; sin reintentos durables ni recuperación tras caída. |
| Cola persistente en PostgreSQL (`SKIP LOCKED`) y worker separado | No agrega un broker externo nuevo; conserva transacciones cortas por tarea, reintentos con espera y recuperación por vencimiento de lease. | Agrega un segundo proceso Node.js (CPU y memoria propias), sondeo periódico y latencia mínima de coordinación de cola. |
| Broker externo adicional (Redis/RabbitMQ) | Mayor rendimiento a gran escala para colas de alto volumen. | Introduce un servicio nuevo en despliegue y pruebas, y requiere conciliar estado comercial entre dos almacenamientos. |

## Decisión

Persistimos trabajos (`requalification_jobs`) y tareas (`requalification_tasks`) en PostgreSQL y separamos la aceptación HTTP (`POST /leads/requalification-jobs`, `202 Accepted` para administradores activos) de la ejecución en un proceso independiente ([worker.js](../../express/src/worker.js)). El worker reclama tareas con transacciones cortas y `FOR UPDATE SKIP LOCKED`, concurrencia acotada configurable (`4` por defecto), hasta `3` intentos para fallos transitorios (`250 ms` y `1.000 ms`), recuperación de tareas con lease vencido e idempotencia por `operation_id` único en `lead_qualifications`.

## Consecuencias

- Las conversaciones activas conservan sus mensajes y hechos actualizados mediante lectura `FOR SHARE OF l` y escritura exclusiva en `lead_qualifications` ([requalificationQueueRepository.js](../../express/src/infra/requalificationQueueRepository.js)).
- Un fallo transitorio o caída de consumidor no pierde trabajo ni duplica calificaciones gracias a `UNIQUE (operation_id)` ([013_create_requalification_queue.sql](../../express/database/migrations/013_create_requalification_queue.sql)).
- El proceso separado suma su propia huella de RAM y CPU, que se cuantifica junto con la API en [mediciones](../mediciones.md) mediante [stage5-compare.js](../../express/scripts/performance/stage5-compare.js).

## Cuándo revisar

Revisar cuando el volumen de tareas concurrentes supere la capacidad de sondeo en PostgreSQL o cuando se agreguen otros tipos de trabajos asíncronos que justifiquen un broker dedicado.
