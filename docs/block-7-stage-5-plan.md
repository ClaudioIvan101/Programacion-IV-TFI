# Bloque 7: etapa 5 — Comparación y evidencia final

**Estado: comparador de 3 escenarios, cálculo combinado API+Worker, ADR-007 y plantilla de mediciones verificados offline; corridas reales pendientes.**
Faltan las corridas reales en vivo contra `block7_benchmark_test` (Docker Desktop detenido y base aislada local aún no configurada), por lo que [mediciones](mediciones.md) conserva valores pendientes (`—`) sin fabricar resultados.

Volver al [checklist](block-7-checklist.md) o consultar [ADR-007](adr/ADR-007-cola-recalificacion.md).

## Qué está implementado

1. **Orquestador y comparador reproducible de 3 escenarios:**
   - [stage5-compare.js](../express/scripts/performance/stage5-compare.js): ejecuta secuencialmente en paridad exacta (`2.000` leads deterministas, regla `v1`, `10 s` calentamiento + `60 s` medidos a `0,5` turnos/s, `3` repeticiones por escenario y gateway controlado de `100 ms`):
     1. Referencia sin lote ([stage2-baseline.js](../express/scripts/performance/stage2-baseline.js)).
     2. Versión ingenua en el proceso de la API ([stage3-naive.js](../express/scripts/performance/stage3-naive.js)).
     3. Versión con cola en PostgreSQL y worker separado ([stage4-queue.js](../express/scripts/performance/stage4-queue.js)).
   - Consolida latencias del chat (`p50/p95/p99`), errores, `leads/s`, duración real de terminación del lote, PostgreSQL (`poolWait`, `query`, transacciones, deadlocks), gateway y **recursos totales combinados de API + Worker** (`CPU ms`, `RSS MiB` y `event loop delay`).
   - Guarda `comparison.json` por corrida bajo `docs/measurements/compare-<runId>/` y actualiza [mediciones](mediciones.md) con conclusiones basadas estrictamente en los números medidos (incluyendo si no hubiera mejora).
2. **Pruebas y decisión de arquitectura:**
   - [stage5Compare.test.js](../express/tests/performance/stage5Compare.test.js): valida el rechazo de destinos no aislados o corridas inexistentes, la suma combinada API+Worker y la redacción honesta ante resultados sin mejora.
   - [ADR-007](adr/ADR-007-cola-recalificacion.md): documenta alternativas, decisión y compromisos asumidos.

## Criterios de cierre de la etapa 5

- [x] Comparador de los 3 escenarios, agregación de recursos API+Worker, pruebas y ADR-007 implementados y verificados offline.
- [ ] Ejecutar `node scripts/performance/stage5-compare.js --run` contra `block7_benchmark_test` (3 repeticiones por escenario) y volcar los resultados reales en [mediciones](mediciones.md).
