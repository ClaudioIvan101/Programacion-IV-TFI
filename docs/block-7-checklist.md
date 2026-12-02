# Bloque 7: checklist de trabajo y evidencia

Estado: etapa 1 implementada y probada offline, todavía abierta por la verificación
del destino PostgreSQL aislado. No existen resultados de rendimiento.

## Progreso

- [ ] **Etapa 1 — Definir el experimento:** datos reproducibles, tráfico de conversaciones, métricas y criterios de aceptación confirmados.
- [ ] **Etapa 2 — Instrumentar y medir la referencia:** observar el sistema con conversaciones, sin recalificación masiva.
- [ ] **Etapa 3 — Implementar y medir la versión ingenua:** recalificar al menos 2.000 leads con tráfico de conversaciones simultáneo.
- [ ] **Etapa 4 — Implementar y verificar la versión con cola:** worker separado, concurrencia acotada, progreso, reintentos y recuperación.
- [ ] **Etapa 5 — Comparar y documentar:** repetir los escenarios equivalentes y justificar los resultados con evidencia.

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

- **Etapa 1:** generador determinista de 2.000 snapshots, manifiesto y protocolo ejecutable probados offline; pendiente verificación real sobre PostgreSQL aislado.
- **Etapa 2:** instrumentación opt-in (`HTTP`, `CPU/RSS/monitorEventLoopDelay`, `poolWait/query`, `gateway`), gateway controlado de `100 ms`, guion k6 y arnés de 3 repeticiones implementados y verificados offline (ver [plan de la etapa 2](block-7-stage-2-plan.md)); faltan las 3 corridas reales contra PostgreSQL aislado (Docker Desktop detenido).
- **Etapa 3:** endpoint `POST /leads/requalifications` (procesamiento ingenuo secuencial en el proceso de la API), pruebas de corrección/concurrencia sobre los 2.000 leads y arnés de 3 repeticiones con comparación frente a referencia implementados y verificados offline (ver [plan de la etapa 3](block-7-stage-3-plan.md)); faltan las corridas reales de etapa 2 y etapa 3 contra PostgreSQL aislado y su contraste en [mediciones](mediciones.md).
- **Etapa 4:** migración [013_create_requalification_queue.sql](../express/database/migrations/013_create_requalification_queue.sql), API asíncrona (`POST /leads/requalification-jobs` `202` y `GET /leads/requalification-jobs/:jobId`), worker separado (`worker.js`) con `SKIP LOCKED`, reintentos `250/1000 ms` (máx. `3`), recuperación por lease, instrumentación y pruebas adversas verificados offline (ver [plan de la etapa 4](block-7-stage-4-plan.md)); faltan las corridas reales contra PostgreSQL aislado.
- **Etapa 5:** comparador reproducible de los tres escenarios ([stage5-compare.js](../express/scripts/performance/stage5-compare.js)), cómputo combinado de recursos API + worker, pruebas unitarias ([stage5Compare.test.js](../express/tests/performance/stage5Compare.test.js)), plantilla de [mediciones](mediciones.md) y decisión de arquitectura ([ADR-007](adr/ADR-007-cola-recalificacion.md)) implementados y verificados offline (ver [plan de la etapa 5](block-7-stage-5-plan.md)); faltan las 3 repeticiones reales por escenario contra PostgreSQL aislado para completar [mediciones](mediciones.md).
- No hubo llamadas pagas, escrituras en bases ni mediciones reales todavía.

Las mediciones reales se incorporarán a [mediciones](mediciones.md) cuando existan.
Ese documento sigue pendiente y no constituye evidencia de una corrida.

## Próximo paso

Levantar Docker / PostgreSQL local con la base reservada `block7_benchmark_test` y ejecutar `node scripts/performance/stage5-compare.js --run` desde `express/` (o cada etapa por separado) para cerrar las etapas 1–5 con evidencia real y completar `mediciones.md`.
