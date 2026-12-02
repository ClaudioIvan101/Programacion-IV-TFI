# Bloque 7: checklist de trabajo y evidencia

Estado: etapas 1 a 5 implementadas, verificadas con PostgreSQL 16 aislado (`block7_benchmark_test`) y documentadas en [mediciones](mediciones.md) (incluyendo carrera principal sostenida `>= 30 s` y decisión en [ADR-007](adr/ADR-007-cola-recalificacion.md)).

## Progreso

- [x] **Etapa 1 — Definir el experimento:** datos reproducibles, tráfico de conversaciones, métricas y criterios de aceptación confirmados (verificación de destino real incluida).
- [x] **Etapa 2 — Instrumentar y medir la referencia:** observar el sistema con conversaciones, sin recalificación masiva (3 repeticiones reales).
- [x] **Etapa 3 — Implementar y medir la versión ingenua:** recalificar al menos 2.000 leads con tráfico de conversaciones simultáneo (3 repeticiones reales).
- [x] **Etapa 4 — Implementar y verificar la versión con cola:** worker separado, concurrencia acotada, progreso, reintentos y recuperación (3 repeticiones reales).
- [x] **Etapa 5 — Comparar y documentar:** repetir los escenarios equivalentes y justificar los resultados con evidencia real en [mediciones](mediciones.md).

El primer check corresponde a la etapa 1 real, no a redactar su plan.
Su detalle y condiciones de cierre están en el [plan de la etapa 1](block-7-stage-1-plan.md).

## Qué debe demostrar el trabajo

La recalificación es la carga pesada; la evaluación abarca todo el sistema:
conversaciones activas, trabajo masivo, API, worker, PostgreSQL y gateway de IA.
No basta con cronometrar la función de scoring ni con recibir un HTTP de aceptación.

- **Corrección:** entradas contabilizadas, versión de reglas consistente, resultados esperados y ausencia de efectos duplicados indebidos.
- **Experiencia del usuario:** latencias p50/p95/p99, errores y mensajes correctamente guardados durante el trabajo masivo.
- **Capacidad y recursos:** solicitudes/s, leads/s, memoria, CPU, retraso del event loop y esperas de base de datos.
- **Resiliencia:** progreso verificable, fallos clasificados y reintentos limitados sin perder trabajo ni permisos.

## Regla para cerrar cada etapa

1. Ejecutar únicamente el alcance autorizado y reunir su evidencia reproducible.
2. Verificar los criterios de salida; registrar límites y verificaciones pendientes.
3. Marcar la casilla de esa etapa sólo cuando sus criterios estén satisfechos.
4. Crear un commit convencional con implementación, pruebas y documentación de esa unidad; sin atribución de IA.
5. Informar el hash y el resultado antes de avanzar a la siguiente etapa.

No marcar una etapa por la existencia de un plan, por una ejecución parcial o por
un resultado esperado que todavía no se midió. Si queda un criterio obligatorio
pendiente, la casilla permanece abierta. No se autoriza automáticamente continuar,
subir la rama, crear un PR ni hacer merge.

## Evidencia y alcance actual

- **Etapa 1:** generador determinista de 2.000 snapshots (`f43f9500...`), manifiesto, protocolo ejecutable y verificación/restauración real del esquema `block7_737461676531` en PostgreSQL 16 aislado confirmados ([plan de la etapa 1](block-7-stage-1-plan.md)).
- **Etapa 2:** instrumentación opt-in (`HTTP`, `CPU/RSS/monitorEventLoopDelay`, `poolWait/query`, `gateway`), gateway controlado de `100 ms`, guion k6 y 3 corridas reales de referencia ejecutados contra `block7_benchmark_test` ([plan de la etapa 2](block-7-stage-2-plan.md)).
- **Etapa 3:** endpoint `POST /leads/requalifications` (procesamiento ingenuo secuencial en la API), pruebas sobre los 2.000 leads y 3 corridas reales ejecutadas contra `block7_benchmark_test` (`chat p95 = 1931.80 ms`, lote `116410 ms` / `17.18 leads/s`, `2000/2000` calificaciones exactas; ver [plan de la etapa 3](block-7-stage-3-plan.md)).
- **Etapa 4:** migración [013_create_requalification_queue.sql](../express/database/migrations/013_create_requalification_queue.sql), API asíncrona (`POST /leads/requalification-jobs` `202` y `GET /leads/requalification-jobs/:jobId`), worker separado (`worker.js`) con `SKIP LOCKED`, serialización de cierre `FOR UPDATE` en `syncJobCompletion`, reintentos `250/1000 ms` (máx. `3`), recuperación por lease y 3 corridas reales de los `2.000` leads ejecutadas (`chat p95 = 1840.40 ms`, lote `146109 ms` / `13.69 leads/s`, `0` errores; ver [plan de la etapa 4](block-7-stage-4-plan.md)).
- **Etapa 5:** comparador reproducible de los tres escenarios + carrera principal sostenida (`>= 30 s` × 3 repeticiones: `69` `200 OK`, `33` `409`, `0` `5xx`), cómputo combinado API + Worker (`139.48 MiB RSS`, `14047 ms CPU`) y [ADR-007](adr/ADR-007-cola-recalificacion.md) cerrados con mediciones reales en [mediciones](mediciones.md) ([plan de la etapa 5](block-7-stage-5-plan.md)).
- **Alcance y límites:** `0` llamadas pagas externas (gateway Python T4 controlado de `100 ms`), sobre hardware local compartido de desarrollo.

## Reproducción

Para volver a correr la batería completa aislada desde `express/` con `BLOCK7_PGHOST`, `BLOCK7_PGPORT`, `BLOCK7_PGUSER`, `BLOCK7_PGPASSWORD` y `BLOCK7_ALLOW_SCHEMA_RESET='block7-stage1-v1'` apuntando a una instancia PostgreSQL dedicada con la base `block7_benchmark_test`: `node scripts/performance/stage5-compare.js --run`.
