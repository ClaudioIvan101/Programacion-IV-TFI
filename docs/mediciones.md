# Mediciones de la tarea pesada

- **Hipótesis:** separar la recalificación masiva de 2.000 leads en una cola persistente en PostgreSQL con worker independiente (`FOR UPDATE SKIP LOCKED`, concurrencia acotada y reintentos) reduce la contención sobre el event loop y la latencia del chat respecto del procesamiento ingenuo en el proceso de la API, a costa de sostener un proceso adicional de Node.js.
- **Entorno, datos y carga:** pendientes de corrida real en base aislada (`block7_benchmark_test`). El protocolo congelado usa `2.000` leads sintéticos deterministas ([stage1-experiment.js](../express/scripts/performance/stage1-experiment.js)), regla `v1`, gateway controlado de `100 ms` (`0` llamadas pagas), `10 s` de calentamiento + `60 s` medidos a `0,5` turnos/s y `3` repeticiones por escenario con restauración previa del esquema.
- **Comandos para reproducir:**
  ```powershell
  # Desde express/ con BLOCK7_PGHOST, BLOCK7_PGPORT, BLOCK7_PGUSER, BLOCK7_PGPASSWORD
  # y BLOCK7_ALLOW_SCHEMA_RESET='block7-stage1-v1'
  node scripts/performance/stage5-compare.js --run
  ```

## Comparación principal (chat y API, mediana de 3 repeticiones)

| Versión | Latencia chat p50 / p95 / p99 (ms) | Solicitudes/s | Retraso del event loop p95 (ms) | Memoria RSS pico (MiB) |
| --- | --- | --- | --- | --- |
| Sin lote (referencia) | — | — | — | — |
| Inicial (ingenua en API) | — | — | — | — |
| Optimizada (cola + worker) | — | — | — | — |

## Trabajo masivo, recursos combinados, PostgreSQL y gateway

| Versión | Duración del lote | Leads/s | CPU total API+Worker | Postgres wait / query p95 | Deadlocks | Gateway p95 (errores) |
| --- | --- | --- | --- | --- | --- | --- |
| Inicial (ingenua en API) | — | — | — | — | — | — |
| Optimizada (cola + worker) | — | — | — | — | — | — |

## Limitaciones

- Pendiente de ejecución real en este equipo (Docker Desktop detenido y base aislada local `block7_benchmark_test` aún no configurada).
- Cuando se ejecuten las corridas, [stage5-compare.js](../express/scripts/performance/stage5-compare.js) reemplazará esta tabla con las medianas observadas, detalles por repetición y recursos totales de API y worker.
- Decisión de arquitectura documentada en [ADR-007](adr/ADR-007-cola-recalificacion.md).

**Conclusión:** pendiente de las mediciones reales de los tres escenarios.
