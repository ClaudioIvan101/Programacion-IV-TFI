# Bloque 7: etapa 4 — Cola y worker con concurrencia acotada

**Estado: migración, API asíncrona, worker separado con `SKIP LOCKED`, recuperación, instrumentación, pruebas adversas y arnés verificados offline; corridas reales pendientes.**
Faltan las corridas reales contra la base PostgreSQL aislada (`block7_benchmark_test`), dado que Docker Desktop está detenido y la instancia local no tiene esa base dedicada configurada.

Volver al [checklist](block-7-checklist.md), al [plan de la etapa 2](block-7-stage-2-plan.md) o al [plan de la etapa 3](block-7-stage-3-plan.md).

## Qué está implementado

1. **Persistencia de trabajos, tareas e idempotencia en PostgreSQL:**
   - [013_create_requalification_queue.sql](../express/database/migrations/013_create_requalification_queue.sql): define `requalification_jobs` y `requalification_tasks` (`status`, `attempts`, `max_attempts`, `next_run_at`, `lease_owner`, `lease_expires_at`, `operation_id`, `last_error_code`), además de `lead_qualifications.operation_id` con índice único para impedir efectos duplicados ante reintentos o recuperación de tareas abandonadas.
   - [requalificationQueueRepository.js](../express/src/infra/requalificationQueueRepository.js) y su doble en memoria [requalificationQueueRepository.js](../express/src/infra/memoria/requalificationQueueRepository.js): toman tareas con transacciones cortas y `FOR UPDATE SKIP LOCKED`, validan `lease_owner` antes de confirmar y deduplican por `operation_id` (`ON CONFLICT (operation_id)`).
2. **Separación de aceptación y ejecución:**
   - [qualifyLead.js](../express/src/domain/leads/qualifyLead.js) y [qualification.js](../express/src/routes/qualification.js): exponen `POST /leads/requalification-jobs` (`202 Accepted`, con soporte `Idempotency-Key`) y `GET /leads/requalification-jobs/:jobId` (`200 OK`), restringidos exclusivamente a administradores activos (`401`/`403` para el resto).
3. **Worker separado con concurrencia acotada, recuperación e instrumentación:**
   - [requalificationWorker.js](../express/src/domain/leads/requalificationWorker.js) y [worker.js](../express/src/worker.js): proceso independiente (`npm run worker`) con concurrencia configurable (`REQUALIFICATION_WORKER_CONCURRENCY`, por defecto `4`), máximo de `3` intentos para fallos transitorios con esperas de `250 ms` y `1.000 ms`, fallo inmediato ante errores permanentes y recuperación automática de tareas cuyo `lease_expires_at` venció.
   - [performanceMetrics.js](../express/src/infra/performanceMetrics.js): instrumenta `queueWait`, `taskDuration`, `outcomes` del worker, `CPU`, `RSS` pico y `monitorEventLoopDelay`.
4. **Pruebas adversas y arnés de corrida aislada:**
   - [stage4QueueWorker.test.js](../express/tests/performance/stage4QueueWorker.test.js): valida aceptación `202` frente a ejecución diferida, permisos, los `2.000` leads, tareas repetidas con el mismo `operation_id`, múltiples consumidores simultáneos, caída del worker con vencimiento de lease, reintentos `250/1000 ms` con tope `3`, errores permanentes, conversaciones concurrentes y contrato SQL `SKIP LOCKED`/`ON CONFLICT`.
   - [stage4-queue.js](../express/scripts/performance/stage4-queue.js): levanta `worker.js` en un proceso separado, encola el trabajo al iniciar la ventana medida de `k6` y recoge métricas tanto de la API como del worker en `3` repeticiones.

## Cómo ejecutar cuando PostgreSQL esté disponible

Desde `express/` con la configuración aislada (`BLOCK7_PGHOST`, `BLOCK7_PGPORT`, `BLOCK7_PGUSER`, `BLOCK7_PGPASSWORD`, `BLOCK7_ALLOW_SCHEMA_RESET='block7-stage1-v1'`):

```powershell
node scripts/performance/stage4-queue.js --run
```

## Criterios de cierre de la etapa 4

- [x] Persistencia en PostgreSQL (`013_create_requalification_queue.sql`), aceptación `202` y progreso protegido implementados.
- [x] Worker separado (`src/worker.js`) con `SKIP LOCKED`, concurrencia acotada, reintentos `250/1000 ms`, recuperación de lease e instrumentación completos.
- [x] Pruebas unitarias, de integración y adversas aprobadas offline.
- [ ] Corridas reales de los 2.000 leads con PostgreSQL aislado y worker separado verificadas en vivo.
