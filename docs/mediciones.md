# Mediciones de la tarea pesada y condición de carrera principal

- **Hipótesis previa (tarea pesada):** esperamos que la recalificación ingenua de 2.000 leads en el proceso HTTP eleve el lag p99/máximo del event loop por encima de `20 ms` y aumente la latencia `p95` del chat al menos `25 %` sobre la referencia sin lote; con cola en PostgreSQL (`FOR UPDATE SKIP LOCKED`) y worker separado (`concurrencia = 4`), esperamos mantener la latencia `p95` del chat dentro de `+15 %` de la referencia y el lag `p95` del event loop de la API bajo `15 ms`, a costa de sumar ~`60–110 MiB` de memoria RSS por el proceso adicional del worker.
- **Entorno, datos y carga:** commit `d79a3677dad2dcb725881b69e0080a87d09984e7`, v22.17.1 (win32/x64), PostgreSQL 16 aislado (`block7_benchmark_test`, esquema `block7_737461676531`), `2.000` leads sintéticos deterministas (`stage1-experiment.js`), regla `v1`, gateway Python T4 controlado de `100 ms` (`0` llamadas pagas), protocolo `10 s` calentamiento + `60 s` medidos a `0,5` turnos/s (`30` turnos medidos por corrida = `90` pedidos HTTP en `3` repeticiones por escenario, restaurando el esquema antes de cada corrida).
- **Comandos para reproducir:**
  ```powershell
  # Desde express/ con BLOCK7_PGHOST, BLOCK7_PGPORT, BLOCK7_PGUSER, BLOCK7_PGPASSWORD
  # y BLOCK7_ALLOW_SCHEMA_RESET='block7-stage1-v1' apuntando a block7_benchmark_test
  node scripts/performance/stage5-compare.js --run
  ```

Cada ejecución genera `comparison.json` y `comparison.md` en un subdirectorio `compare-*` de [mediciones](measurements/).

## Comparación principal (chat y API, mediana de 3 repeticiones)

| Versión | Latencia chat p50 / p95 / p99 (ms) | Solicitudes/s | Event loop API p99 / máx (ms) | Memoria RSS pico (MiB) |
| --- | --- | --- | --- | --- |
| Sin lote (referencia) | 775 / 1900.70 / 2234.71 | 1.50 | 33.01 / 76.68 | 79.61 (79.61 total API+Worker) |
| Inicial (ingenua en API) | 964 / 1931.80 / 2553.52 | 1.50 | 22.64 / 62.23 | 90.22 (90.22 total API+Worker) |
| Optimizada (cola + worker) | 1102 / 1840.40 / 2263.36 | 2.30 | 24.97 / 54.46 | 82.39 (139.48 total API+Worker) |

## Trabajo masivo, recursos combinados, PostgreSQL y gateway

| Versión | Duración del lote | Leads/s | CPU API / Worker / Total | Postgres wait / query p95 | Deadlocks | Gateway p95 (errores) |
| --- | --- | --- | --- | --- | --- | --- |
| Inicial (ingenua en API) | 116410 ms | 17.18 | 2907 / 0 / 2907 ms | 0.12 / 75.68 ms | 0 | 257.10 ms (0 err) |
| Optimizada (cola + worker) | 146109 ms | 13.69 | 2235 / 11812 / 14047 ms | 0.14 / 90.75 ms | 0 | 264.93 ms (0 err) |

- **Detalle del worker e instrumentación SQL (mediana cola):** event loop del worker `p99/máx = 22.61 / 57.51 ms`, espera en cola `p95 = 140539 ms`, duración por tarea `p95 = 491.12 ms`, `poolWait/query p95` del worker = `0.11 / 84.44 ms`, commits medianos por corrida `xactCommit = 5514` (`naive = 2477`, `baseline = 464`).
- **Alcance de Solicitudes/s:** en `Optimizada`, el indicador incluye el sondeo `GET /leads/requalification-jobs/:jobId` cada `1 s`; el tráfico de chat se mantuvo idéntico (`0.5 turnos/s`, `90` requests de chat por corrida) en los tres escenarios.

## Errores, conflictos, rate limits y fallos del generador (acumulado en 3 corridas)

| Versión | Rate limits (429) | Errores HTTP 5xx | Timeouts | Iteraciones descartadas (k6) | Desajuste de persistencia |
| --- | --- | --- | --- | --- | --- |
| Sin lote (referencia) | 0 | 0 | 0 | 0 | 0 |
| Inicial (ingenua en API) | 0 | 0 | 0 | 0 | 0 |
| Optimizada (cola + worker) | 0 | 0 | 0 | 0 | 0 |

## Resultados funcionales comprobados por corrida

- **Chat y hechos:** cada corrida validó exactamente `36` pares mensaje lead/asistente (`1` smoke + `5` warmup + `30` medidos) y persistencia íntegra de los `2.000` hechos sintéticos en PostgreSQL (`0` pérdida de contexto ni corrupción).
- **Calificación masiva y sin duplicados:** `2.000/2.000` leads recalificados contra la regla `v1` sin duplicados por `operation_id` (`0` discrepancias respecto de la expectativa de Etapa 1). En carrera principal: `23/23` pares ganadores persistidos por corrida (`69` total `200 OK`, `33` `409 Conflict`).
- **Autorización y recuperación ante fallos:** las corridas operaron autenticadas con JWT de `administrador`; los controles de roles (`401/403`) y recuperación de fallos transitorios (`250/1.000 ms`, máx. `3` intentos, recuperación de lease vencido) se verifican además en [stage4QueueWorker.test.js](../express/tests/performance/stage4QueueWorker.test.js).

## Detalle por repetición y variabilidad

| Versión | Rep. | Chat p50 / p95 / p99 (ms) | Event loop API p99 / máx | RSS API + Worker | Lote (duración y tasa) | Calificaciones |
| --- | --- | --- | --- | --- | --- | --- |
| Sin lote (referencia) | 1 | 766.50 / 1274.15 / 1327.34 | 33.01 / 76.68 ms | 98.35 + 0 MiB | — | — |
| Sin lote (referencia) | 2 | 775 / 1919 / 2234.71 | 32.59 / 63.64 ms | 79.61 + 0 MiB | — | — |
| Sin lote (referencia) | 3 | 847.50 / 1900.70 / 2389.63 | 34.01 / 82.77 ms | 71.64 + 0 MiB | — | — |
| Inicial (ingenua en API) | 1 | 948.50 / 2026.05 / 2280.02 | 22.27 / 82.12 ms | 94.52 + 0 MiB | 116410 ms (17.18 leads/s) | 2000 |
| Inicial (ingenua en API) | 2 | 964 / 1931.80 / 2553.52 | 22.64 / 62.23 ms | 83.80 + 0 MiB | 120817 ms (16.55 leads/s) | 2000 |
| Inicial (ingenua en API) | 3 | 1007 / 1884.90 / 2688.22 | 23.17 / 59.47 ms | 90.22 + 0 MiB | 108256 ms (18.47 leads/s) | 2000 |
| Optimizada (cola + worker) | 1 | 990.50 / 1673.70 / 2357.88 | 29.67 / 43.25 ms | 99.23 + 56.49 MiB | 146109 ms (13.69 leads/s) | 2000 |
| Optimizada (cola + worker) | 2 | 1233 / 1840.40 / 2192.42 | 23.56 / 54.46 ms | 81.61 + 57.41 MiB | 142146 ms (14.07 leads/s) | 2000 |
| Optimizada (cola + worker) | 3 | 1102 / 1966.10 / 2263.36 | 24.97 / 56.43 ms | 82.39 + 57.09 MiB | 148943 ms (13.43 leads/s) | 2000 |

## Etapa 2 · Recalificación con T4

La verificación final conserva estas mediciones locales con el proveedor falso. La prueba operativa de Gemini real usa una base chica y queda fuera de la comparación de rendimiento.

Hipótesis registrada antes de la ejecución. Con 2.000 interesados, el mismo extractor T4 en ambas versiones, dos consumidores de cola y 60 segundos medidos de chat por corrida, la versión con cola completará al menos 1,5 veces más leads por segundo y su p95 de chat quedará dentro del 115 % del p95 ingenuo. Se usarán tres repeticiones por versión, proveedor falso con demoras controladas de 100 ms en live y 50 ms en batch y PostgreSQL 16 aislado.

**Entorno.** Windows 11 x64, compilación 26200, Intel Core i5-10400F, 15,9 GiB de RAM. API, worker, Django falso y k6 en el host. PostgreSQL 16 en Docker, con una base y un esquema reservados en un volumen temporal. Versiones Node.js 22.17.1, Python 3.13.5 y k6 2.4.0. Docker Desktop y servicios locales preexistentes estaban activos. La construcción y verificación Docker de la etapa 2 coincidió con parte de las mediciones. La base del worktree era `82fea3d47b6349f03cf5677792af657c8c042e9e` y la API, el worker y el gateway ya incluían los cambios que se midieron.

Desde la raíz, con Node 22 y k6 en el PATH, dependencias de Express instaladas con `npm ci --prefix express` y las de Python instaladas en `python/.venv`, reproducir en PowerShell con el puerto 55443 disponible.

```powershell
$env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N')
$env:BLOCK7_PGHOST = '127.0.0.1'
$env:BLOCK7_PGPORT = '55443'
$env:BLOCK7_PGUSER = 'bench'
$env:BLOCK7_PGPASSWORD = $env:POSTGRES_PASSWORD
$env:BLOCK7_ALLOW_SCHEMA_RESET = 'block7-stage1-v1'
$env:BLOCK7_PYTHON = (Resolve-Path .\python\.venv\Scripts\python.exe).Path

docker run --rm -d --name leadqual-stage2-bench --tmpfs /var/lib/postgresql/data -p 127.0.0.1:55443:5432 -e POSTGRES_USER=bench -e POSTGRES_DB=block7_benchmark_test -e POSTGRES_PASSWORD postgres:16
try {
  do {
    docker exec leadqual-stage2-bench pg_isready -U bench -d block7_benchmark_test
    $ready = $LASTEXITCODE -eq 0
    if (!$ready) { Start-Sleep -Seconds 2 }
  } until ($ready)
  Push-Location express
  try {
@'
import { runNaiveStage3 } from './scripts/performance/stage3-naive.js';
import { runQueuedStage4 } from './scripts/performance/stage4-queue.js';
await runNaiveStage3({ mode: 'run' });
await runQueuedStage4({ mode: 'run' });
'@ | node --input-type=module -
    if ($LASTEXITCODE) { throw 'Falló la medición' }
  } finally { Pop-Location }
} finally { docker stop leadqual-stage2-bench }
```

Cada ventana tiene 30 turnos medidos. Cada turno ejecuta las tres peticiones del chat. El throughput HTTP corresponde a esas peticiones, y excluye el sondeo del trabajo. El RSS es un pico por proceso.

| Variante y corrida | Ventana (s) | Chat p50 / p95 / p99 (ms) | Chat (pedidos/s) | Lag API máx. / p99 (ms) | RSS API (MiB) | Worker máx. / p99 / RSS (ms / ms / MiB) | Lote (s / leads/s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Ingenua 1 | 60,13 | 142,00 / 155,55 / 158,84 | 1,50 | 34,28 / 24,82 | 105,5 | — | 134,45 / 14,88 |
| Ingenua 2 | 60,00 | 138,50 / 509,00 / 630,72 | 1,50 | 38,37 / 25,49 | 113,9 | — | 146,00 / 13,70 |
| Ingenua 3 | 60,00 | 144,00 / 635,60 / 718,64 | 1,50 | 39,98 / 24,99 | 119,4 | — | 146,97 / 13,61 |
| Cola 1 | 60,00 | 144,50 / 502,40 / 669,84 | 1,50 | 28,08 / 23,27 | 121,5 | 29,66 / 24,36 / 100,5 | 85,09 / 23,51 |
| Cola 2 | 60,01 | 142,50 / 287,85 / 329,59 | 1,50 | 26,05 / 24,02 | 94,2 | 33,69 / 24,33 / 100,1 | 87,58 / 22,84 |
| Cola 3 | 60,38 | 159,50 / 715,05 / 1063,64 | 1,49 | 25,40 / 21,45 | 94,3 | 40,40 / 24,22 / 98,5 | 99,01 / 20,20 |

Las seis corridas cerraron con 2.000 calificaciones persistidas y 36 pares de mensajes incluyendo validación previa y calentamiento. Hubo 0 errores inesperados de chat. El worker hizo exactamente 2.000 llamadas T4 por corrida y las colas terminaron en 2.000 intentos, sin reintentos en el escenario medido. Los reintentos ante fallas se ejercitaron en la suite. Se hicieron cero llamadas pagas. Todos los lotes continuaron después del final de la ventana de chat.

La mediana mejoró de **13,70 a 22,84 leads/s (1,67×)** y el p95 mediano pasó de **509,00 a 502,40 ms (−1,3 %)**. Ambos objetivos se cumplieron en la comparación de medianas. La latencia varió entre repeticiones. La primera corrida con cola superó el p95 de la primera ingenua (502,40 frente a 155,55 ms) y el p99 máximo observado subió a 1.063,64 ms. Las cifras describen una máquina compartida con carga de fondo variable y un proveedor determinista, por lo que no acreditan una mejora estable de la latencia de cola.

Los manifiestos y los informes con los resúmenes k6 en el campo `external` están disponibles para la [versión ingenua](measurements/naive-1796247023592-66f83283-b760-41c7-b5de-ac3763c1ab09/manifest.json) y para la [versión con cola](measurements/queued-1796247497807-e1d600b2-0a30-468e-b8ea-af94623229ac/manifest.json). Los JSONL crudos se conservaron localmente.

## Condición de carrera principal (turnos concurrentes sostenidos >= 30 s)

- **Hipótesis previa:** ante pares simultáneos sobre la misma conversación durante más de 30 segundos (claves distintas que colisionan en `xmin::text` y pares duplicados con la misma `Idempotency-Key`), esperamos latencia HTTP `p95 < 250 ms`, `0` errores `5xx` y exactamente 1 par de mensajes persistido por turno ganador (sin respuestas contradictorias ni duplicadas).
- **Comando reproducible:** `node scripts/performance/stage5-race.js --run` (incluido en `stage5-compare.js --run`).
- **Muestras:** 3 repeticiones de `44 s` totales (`10 s` calentamiento + ~`34 s` medidos = `17` olas medidas de 2 pedidos simultáneos por repetición).
- **Mediana:** HTTP `p50/p95/p99 = 310.04 / 807.20 / 1396.79 ms`, `1 req/s`, event loop `p99/máx = 21.99 / 41.48 ms`, CPU `1266 ms`, RSS `83.23 MiB`, Postgres `poolWait/query p95 = 0.14 / 46.24 ms`.
- **Desenlaces acumulados (3 corridas):** `200 OK = 69`, `409 Conflict = 33`, `429 = 0`, `5xx = 0`, timeouts `0`, iteraciones descartadas `0`, tasa máxima de fallos inesperados `0`.

| Repetición | Ventana medida | Olas medidas | HTTP p50 / p95 / p99 (ms) | 200 / 409 | Event loop p99 / máx | CPU / RSS | Mensajes persistidos |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 33999 ms | 17 | 310.04 / 480.01 / 752.02 | 23 / 11 | 21.35 / 41.48 ms | 1360 ms / 86.11 MiB | 23 pares |
| 2 | 33968 ms | 17 | 333.57 / 807.20 / 1396.79 | 23 / 11 | 23.67 / 76.35 ms | 1266 ms / 80.51 MiB | 23 pares |
| 3 | 33952 ms | 17 | 291.20 / 808.43 / 1403.08 | 23 / 11 | 21.99 / 39.26 ms | 891 ms / 83.23 MiB | 23 pares |

## Limitaciones

- Hardware local de desarrollo ejecutando API, worker, PostgreSQL en Docker y generador `k6` en la misma máquina; esto explica el costo en round-trips TCP entre procesos y contenedor y la ausencia de degradación severa de CPU en la variante ingenua (limitada por I/O SQL).
- El proveedor de IA usa el adaptador controlado de `100 ms` para evitar costos monetarios y variabilidad externa de red.
- Decisión de arquitectura documentada en [ADR-007](adr/ADR-007-cola-recalificacion.md) y [ADR-004](adr/ADR-004-concurrencia-turnos.md).

## Conclusiones

- La latencia p95 del chat bajó 91.4 ms con cola/worker frente a la versión ingenua (1931.8 ms → 1840.4 ms).
- Respecto de la referencia sin lote (1900.7 ms p95), el desvío con cola fue -60.3 ms.
- Lag del event loop en API (p99 / máx): referencia 33.01 / 76.68 ms, ingenua 22.64 / 62.23 ms, cola 24.97 / 54.46 ms.
- Duración del lote de 2.000 leads: ingenua 116410 ms (17.18 leads/s) vs. cola/worker 146109 ms (13.69 leads/s; diferencia +29699 ms).
- Costo combinado API + Worker: 139.48 MiB RSS y 14047 ms CPU (+49.26 MiB RSS frente a API ingenua por sostener el proceso separado del worker).
- Carrera principal (3 repeticiones sostenidas): latencia HTTP p95 807.2 ms (p99 1396.79 ms), lag event loop p99/máx 21.99 / 41.48 ms, con 69 respuestas 200, 33 conflictos 409, 0 errores 5xx y 0 mensajes duplicados.
- Contraste con hipótesis de carrera: la latencia p95 superó el objetivo previo de 250 ms (807.2 ms) por el costo real de bloqueo `FOR UPDATE OF l`, llamadas al gateway controlado de 100 ms y round-trips a PostgreSQL en contenedor.
