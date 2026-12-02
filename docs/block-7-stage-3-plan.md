# Bloque 7: etapa 3 — Recalificación masiva ingenua

**Estado: implementación, pruebas de corrección/concurrencia y arnés de 3 repeticiones verificados offline; corridas reales pendientes.**
Faltan las corridas previas de referencia (Etapa 2) y las 3 corridas reales de Etapa 3 contra la base PostgreSQL aislada (`block7_benchmark_test`), dado que Docker Desktop no está en ejecución y la instancia PostgreSQL local no tiene configurada esa base dedicada.

Volver al [checklist](block-7-checklist.md), al [plan de la etapa 1](block-7-stage-1-plan.md) o al [plan de la etapa 2](block-7-stage-2-plan.md).

## Qué está implementado

1. **Procesamiento directo dentro del proceso de la API (sin cola ni worker):**
   - [qualifyLead.js](../express/src/domain/leads/qualifyLead.js): agrega `requalifyLeads(ruleSetVersion)`, que valida la versión de reglas, lista todos los leads y ejecuta secuencialmente `recordQualification(leadId, ruleSetVersion, scoreLead)` por cada registro sin llamadas masivas a la IA ni optimizaciones anticipadas.
   - [qualificationRepository.js](../express/src/infra/qualificationRepository.js) y [leadRepositories.js](../express/src/infra/memoria/leadRepositories.js): implementan `getRuleSet(version)` y `listLeadIdsForRequalification()`, manteniendo `FOR SHARE OF l` al leer los hechos del lead y escribiendo únicamente en `lead_qualifications`, sin sobrescribir mensajes ni datos actualizados por conversaciones activas.
   - [qualification.js](../express/src/routes/qualification.js): expone `POST /leads/requalifications` (protegido para administrador activo, esquema estricto `{ ruleSetVersion }` y middleware `Idempotency-Key`), devolviendo contabilización completa (`total`, `processed`, `succeeded`, `failed`, `decisions`, `failures`, `durationMs`) y fallos explícitos sin filtrar detalles internos.
2. **Pruebas de corrección, fallos y concurrencia:**
   - [stage3NaiveRequalification.test.js](../express/tests/performance/stage3NaiveRequalification.test.js): verifica los 2.000 leads del experimento de la etapa 1 con decisiones y puntajes exactos, replay/conflicto con `Idempotency-Key`, rechazos `401`/`403`/`400`/`404`/`415`, contabilización de fallos explícitos por lead y preservación de mensajes y hechos actualizados por conversaciones activas simultáneas.
   - [stage3Harness.test.js](../express/tests/performance/stage3Harness.test.js): verifica el rechazo de credenciales ausentes o no aisladas y el cálculo de comparación frente a la línea base sin fabricar datos.
3. **Arnés de medición y comparación (3 repeticiones + protocolo congelado):**
   - [runner-helpers.js](../express/scripts/performance/runner-helpers.js) y [stage3-naive.js](../express/scripts/performance/stage3-naive.js): reutilizan `stage1-experiment.js`, restauran el esquema aislado antes de cada repetición, mantienen `10 s` de calentamiento + `60 s` medidos con `k6` y disparan `POST /leads/requalifications` al iniciar la ventana medida, esperando la finalización real del lote aunque supere los `60 s` y comparando contra la última corrida de referencia en [mediciones](mediciones.md).

## Cómo ejecutar cuando PostgreSQL esté disponible

Primero ejecutar la referencia de etapa 2 (`node scripts/performance/stage2-baseline.js --run`) y luego, desde `express/` con la misma configuración aislada (`BLOCK7_PGHOST`, `BLOCK7_PGPORT`, `BLOCK7_PGUSER`, `BLOCK7_PGPASSWORD`, `BLOCK7_ALLOW_SCHEMA_RESET='block7-stage1-v1'`):

```powershell
node scripts/performance/stage3-naive.js --run
```

## Criterios de cierre de la etapa 3

- [x] Procesamiento ingenuo directo en el proceso de la API implementado reutilizando `scoreLead` y la persistencia existente.
- [x] Pruebas de corrección sobre los 2.000 leads, fallos explícitos, idempotencia y preservación de conversaciones activas aprobadas offline.
- [x] Arnés de 3 repeticiones simultáneas y comparación con línea base validados offline.
- [ ] Referencia real de etapa 2 volcada en [mediciones](mediciones.md) y 3 corridas reales de etapa 3 ejecutadas y contrastadas contra PostgreSQL aislado.
