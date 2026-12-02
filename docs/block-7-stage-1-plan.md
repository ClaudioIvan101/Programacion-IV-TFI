# Bloque 7: etapa 1 — Experimento reproducible

**Estado: completada y verificada contra PostgreSQL 16 aislado.** La verificación real del destino `block7_benchmark_test` (`block7_737461676531`) y su restauración previa a cada repetición quedaron comprobadas el 2 de diciembre de 2026 junto con las corridas de [mediciones](mediciones.md).

Volver al [checklist](block-7-checklist.md). Esta etapa define el experimento;
no implementa instrumentación, carga, procesamiento masivo ni cola de etapas posteriores.

## Qué está implementado

El [generador ejecutable](../express/scripts/performance/stage1-experiment.js)
produce 2.000 snapshots sintéticos, reglas, orígenes, resultados esperados y un
manifiesto verificable. Usa sólo Node y el scoring existente; no importa un
cliente PostgreSQL, no lee credenciales y no llama al proveedor de IA.

Desde `express/`, estos comandos existen y fueron ejecutados:

```powershell
node scripts/performance/stage1-experiment.js --manifest
node scripts/performance/stage1-experiment.js --fixture
node scripts/performance/stage1-experiment.js --protocol
node --test tests/performance/stage1Experiment.test.js
node --test tests/unit/qualifyLead.test.js tests/unit/evaluateLeadBudget.test.js
```

El fixture completo se escribe a stdout; no se almacena ni carga automáticamente
en una base. `--manifest` genera y valida el mismo fixture antes de resumirlo.
Las pruebas están en [stage1Experiment.test.js](../express/tests/performance/stage1Experiment.test.js).

## Datos y oráculo de corrección

- Generador v1, semilla entera `20261201`, 2.000 leads, ocho casos de 250 entradas.
- IDs UUID reproducibles derivados de SHA-256 de semilla e índice; emails bajo
  `example.invalid`, nombres sintéticos y teléfonos ficticios con prefijo `+999`.
- Reglas de prueba congeladas: umbral 70, revisión desde 45; presupuesto USD,
  necesidad, urgencia, comprobación personalizada y completitud de datos.
  Son criterios sintéticos, no decisiones comerciales del proyecto.
- Casos: calificado, revisión, no calificado, presupuesto ausente, otra moneda,
  necesidad ausente, límite de presupuesto y límite de presupuesto parcial.
- Resultados esperados escritos manualmente por caso, no calculados con la misma
  función que se evalúa: 500 calificados, 750 en revisión, 250 no calificados y
  500 pendientes. Las 2.000 entradas se contrastan con el scoring existente.
- Campaña, canales y formulario sintéticos conservan vínculos coherentes. En una
  futura carga se separarán alta del lead y aplicación de hechos personalizados
  según los contratos HTTP; no se enviará todo el snapshot a `POST /leads`.

Los objetos se congelan recursivamente. El manifiesto incluye los hashes del
dataset, reglas y protocolo, cantidad por caso y decisión. La validación rechaza
hechos, resultados, identificadores o cantidades alteradas.

Hash del dataset verificado para esa semilla:

```text
f43f95005a1bd7728d5d389b66443461566206323536e8d88dec8c8331be677c
```

La versión 1 de reglas pertenece al fixture, no significa que la versión global 1
de una base real tenga esos valores. Al materializar datos deberá registrarse el
mapeo a la versión persistida y comprobarse también su hash.

## Snapshot y concurrencia

El lote de comparación usará los mismos hechos congelados y reglas, identificados
por sus hashes. Sus resultados quedarán ligados a ese snapshot; el procesamiento
no podrá reescribir hechos actuales ni mensajes nuevos de conversaciones activas.

La unidad lógica se identificará por experimento, lead, hash de hechos y hash de
reglas. Un reintento de esa unidad no deberá añadir efectos duplicados indebidos.
Éste es el contrato a implementar y comprobar en las etapas 3 y 4, no una garantía
que la persistencia actual del trabajo masivo ya ofrezca.

## Protocolo fijado para las siguientes etapas

Los parámetros quedan versionados en `protocol`, exportado por el generador.
Fueron seleccionados como decisiones de diseño delegadas para este experimento;
no se presentan como números impuestos por el profesor ni como resultados medidos.

| Parámetro | Valor |
| --- | --- |
| Escenarios | Sin lote, lote ingenuo, lote con cola; fallos controlados por separado. |
| Conversaciones | 20; round-robin, máximo un turno pendiente por conversación. |
| Tráfico agregado | 0,5 turnos/s, máximo 8 usuarios virtuales. |
| Recorrido | Leer contexto → enviar turno → comprobar mensajes guardados. |
| Identidad | Administrador de prueba: un login antes de cada repetición, no por turno; se excluye su preparación del intervalo medido. |
| Ventanas | 10 s de calentamiento excluido; 60 s medidos; tres repeticiones por escenario. |
| Proveedor | Controlado, 100 ms constantes, sin fallos en comparación normal, cero llamadas pagas. |
| Criterio relativo | p95 del chat con cola / p95 sin lote ≤ 1,20. |
| Errores imprevistos | ≤ 1 %; sin mensajes perdidos ni efectos duplicados indebidos. |
| Recuperación futura | Máximo tres intentos; esperas 250 y 1.000 ms; sólo fallos transitorios. |

La tasa elegida deja margen bajo el límite actual de 60 turnos/min por IP. No se
desactivarán JWT, permisos ni cuotas para mejorar resultados. Los 429 y fallos
inyectados se informarán separados; en el escenario normal no se ocultarán como
éxitos. Los percentiles se publicarán con su cantidad de muestras: 30 turnos por
repetición permiten comparación inicial, no una afirmación estadística fuerte
sobre eventos raros. Cambiar tasa, duración o umbral requiere versionar el
protocolo y repetir todas las variantes, no modificar sólo la menos favorable.

Se restablecerán los mismos datos, reglas, recursos y proveedor antes de comparar.
Si el lote excede los 60 s, se extenderá la observación y se registrará su fin real;
no se confundirá la respuesta HTTP de aceptación con la finalización del trabajo.
No se agregarán esperas artificiales al scoring para fabricar degradación.

## Fuentes de evidencia previstas, no mediciones existentes

| Componente | Métricas y fuente |
| --- | --- |
| Chat | p50/p95/p99, solicitudes/s y errores desde cliente HTTP; comprobaciones de mensajes/contexto persistidos. |
| Lote | Duración real, leads/s, estados e intentos desde el ciclo de vida del trabajo. |
| API y worker | CPU, RSS y `monitorEventLoopDelay` en cada proceso Node. |
| PostgreSQL | Duración de consultas, espera del pool y bloqueos desde cliente y estadísticas de PostgreSQL. |
| Gateway | Latencia, timeouts, errores, llamadas y uso de tokens desde el ciclo de vida del gateway. |

k6 podrá generar el tráfico HTTP en la etapa 2; no está instalado por esta etapa
ni sustituye métricas internas. El costo monetario del proveedor controlado es
cero; no representa el precio real de un modelo. Una corrida real requerirá otra
autorización y un presupuesto explícito.

## Aislamiento: comprobado offline, pendiente en PostgreSQL real

Destino reservado: host local, base `block7_benchmark_test`, esquema
`block7_737461676531`, propietario lógico `block7-stage1-v1`.
`assertIsolatedDestination` rechaza otra base, host remoto, esquema público o
propietario distinto. Esta guardia pura está probada: **no comprueba por sí sola
que una base exista o que un usuario tenga permisos**.

Antes de crear registros habrá que verificar mediante conexión real `current_database`,
`current_schema`, versión de esquema y una marca de propiedad del experimento.
Restaurar significa retirar únicamente el esquema de prueba cuya identidad y
marca coincidan, reconstruirlo con las migraciones y reproducir el mismo fixture.
Nunca se ejecutará limpieza sobre la base de la aplicación, un volumen existente
o un esquema sin la marca esperada. No se ha ejecutado esa limpieza.

Comprobación de entorno realizada: `docker info --format '{{.ServerVersion}}'`
terminó con error porque no existe el pipe de Docker Desktop Linux Engine.
No se arrancaron servicios ni se cambiaron bases. **La prueba real de destino y
restauración es un criterio de cierre pendiente, no se trasladó silenciosamente
a otra etapa.**

## Evidencia de ejecución y cierre

- RED: la nueva prueba falló por falta del módulo del experimento.
- GREEN: seis pruebas del experimento aprobadas; ocho pruebas existentes de
  scoring y presupuesto aprobadas. Sin fallos ni omitidas en esos comandos.
- Dos generaciones con semilla `20261201` dieron el mismo hash; semilla `20261202`
  dio `a51916e9b49c06285b0a0c0ff61a1524929d48e7b0a3c33333cce3b8532a2b25`.
- No se insertaron leads en PostgreSQL, no hubo carga ni mediciones de rendimiento.

- [x] Receta, semilla, volumen, reglas, casos y resultados esperados materializados y probados offline.
- [x] Contrato de snapshot y tratamiento de hechos concurrentes documentado.
- [x] Tráfico, proveedor, calentamiento, ventanas y repeticiones fijados en protocolo ejecutable.
- [x] Métricas, fuentes futuras y criterios numéricos de evaluación definidos como parámetros del experimento.
- [x] Alcance y límites de la ejecución delegada registrados, sin inventar aprobación individual de números.
- [x] Destino PostgreSQL aislado y procedimiento de restauración/limpieza verificados con conexión real (2 de diciembre de 2026 en contenedor Docker PostgreSQL 16 dedicado `block7_benchmark_test`).

Ver resultados reales volcados en [mediciones](mediciones.md).
