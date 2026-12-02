# Bloque 7: etapa 2 — Instrumentación y línea base

**Estado: instrumentación y arnés verificados offline; corridas reales pendientes.**
Falta contar con el destino PostgreSQL aislado (`block7_benchmark_test`) para
verificar la restauración real de la etapa 1 y ejecutar las 3 repeticiones de
referencia (sin recalificación masiva). Docker Desktop no está en ejecución en
esta máquina.

Volver al [checklist](block-7-checklist.md) o al [plan de la etapa 1](block-7-stage-1-plan.md).

## Qué está implementado

1. **Instrumentación opt-in por proceso (`PERFORMANCE_METRICS_ENABLED=1`):**
   - [performanceMetrics.js](../express/src/infra/performanceMetrics.js):
     recolector acotado por ventana (`start`/`stop`), sin endpoints HTTP
     públicos ni almacenamiento de cuerpos/credenciales. Registra:
     - HTTP: duración (`p50/p95/p99`), `requests/s` y conteo de desenlaces.
     - Node.js: CPU, RSS pico y `monitorEventLoopDelay` (`min/mean/p95/p99/max`).
     - PostgreSQL ([postgres.js](../express/src/infra/postgres.js)): tiempo de
       espera del pool (`poolWait`) y duración de consultas (`query`).
     - Gateway IA ([aiGatewayClient.js](../express/src/infra/aiGatewayClient.js)):
       latencia, timeouts, errores y uso de tokens.
   - Conectado en [app.js](../express/src/app.js) y [composition.js](../express/src/composition.js).
2. **Gateway de IA controlado sin costo externo:**
   - [block7_gateway.py](../python/scripts/block7_gateway.py): servidor WSGI
     Django real con JWT RS256 y contrato T4, pero con demora fija de `100 ms`
     sobre el adaptador falso (`0` llamadas pagas).
3. **Generador de tráfico y corredor de línea base:**
   - [stage2-chat.k6.js](../express/scripts/performance/stage2-chat.k6.js):
     protocolo congelado de etapa 1 (`constant-arrival-rate`, `0,5 turnos/s`,
     `10 s` calentamiento + `60 s` medidos = `30` turnos medidos, secuencia
     `GET context -> POST turn -> GET messages`, verificando persistencia).
   - [stage2-environment.js](../express/scripts/performance/stage2-environment.js):
     validación estricta de destino reservado (`127.0.0.1` / `block7_benchmark_test` /
     esquema `block7_737461676531` con marca de propiedad) y carga de migraciones UP.
   - [stage2-baseline.js](../express/scripts/performance/stage2-baseline.js):
     ejecuta `--check` o `--run` (restaura el esquema aislado antes de cada una
     de las 3 repeticiones, captura estadísticas de `pg_stat_database`, corre
     k6 y guarda los reportes JSON bajo `docs/measurements/baseline-<runId>/`).

## Cómo ejecutar cuando PostgreSQL esté disponible

Crear una sola vez la base reservada `block7_benchmark_test` con un usuario
dedicado en PostgreSQL local (sin tocar la base de la aplicación) y ejecutar desde `express/`:

```powershell
$env:BLOCK7_PGHOST = '127.0.0.1'
$env:BLOCK7_PGPORT = '5432'
$env:BLOCK7_PGUSER = 'tu_usuario_benchmark'
$env:BLOCK7_PGPASSWORD = 'tu_password_benchmark'
$env:BLOCK7_ALLOW_SCHEMA_RESET = 'block7-stage1-v1'

node scripts/performance/stage2-baseline.js --run
```

## Criterios de cierre de la etapa 2

- [x] Instrumentación HTTP, Node (`monitorEventLoopDelay`), PostgreSQL y Gateway implementada y probada en unidad/integración.
- [x] Guion k6 y arnés de 3 repeticiones validados offline (`k6 inspect` y pruebas de aislamiento).
- [ ] Destino PostgreSQL aislado verificado en vivo y restauración probada (cierra también el pendiente de la etapa 1).
- [ ] Las 3 corridas reales de línea base ejecutadas y resumidas en [mediciones](mediciones.md).
