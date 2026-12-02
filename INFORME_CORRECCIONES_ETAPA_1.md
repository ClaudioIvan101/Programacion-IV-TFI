# Informe de correcciones finales · Etapa 1

**Base** `eaddaabbf987a995a0a6e53aa7ac441ef49dc021`, rama `ft/correcciones-finales`. La rama local `main` avanzó hasta `origin/main` por fast-forward. Git reaplicó los dos archivos modificados y conservó las dos guías sin seguimiento. La rama de correcciones se trabajó en otro worktree. El alcance se contrastó con la auditoría del 2 de diciembre de 2026, el enunciado oficial (§§2, 4, 5.8, 7, 8 y 10) y el plan del Grupo 8.

## Hallazgos de la auditoría

| ID | Hallazgo | Solución y evidencia | Estado |
| --- | --- | --- | --- |
| E1 | Tag `entrega-final` ausente, repositorio público y acceso de la cátedra | Se registró la deuda de entrega. Esta etapa deja un commit independiente para revisión. | Pendiente de entrega |
| E2 | Evidencia de ataque cruzado pendiente | Se conservó la bitácora tal como está. El trabajo local de regresión es independiente del ejercicio de §8. | Pendiente de evidencia del equipo |
| F1 | El lead requiere un administrador para conversar y falta el webhook de mensajería | La captación y el turno interno conservan sus contratos. | Etapa 2 |
| F2 | Falta reasignación con historial | Se conserva la asignación y su notificación. En esta etapa se reforzó el procesamiento de avisos. | Etapa 2 |
| F3 | El worker de recalificación no consulta a la IA en batch | Se separó la composición del worker y se acotó su apagado. Se mantiene el cálculo determinista actual. | Etapa 2 |
| S1 | Interrupciones entre escritura y respuesta idempotente | Altas exclusivamente PostgreSQL con clave guardan el efecto y la respuesta en la misma transacción. Las ejecuciones con SMTP o lotes tienen claves recuperables con token de propietario. En el lote ingenuo, cada resultado se deduplica por operación y lead. La regresión provoca un fallo antes del commit y comprueba rollback y replay. | Corregido para operaciones nuevas. Las claves históricas inconclusas de altas que no permiten conocer el efecto requieren reconciliación |
| S2 | No hay límite para recalificación y falta definición de proxy | Los dos POST comparten un límite por cuenta. La variante ingenua admite un trabajo por proceso. Express confía en la IP de Nginx de una red dedicada. Nginx reemplaza los encabezados reenviados. La regresión HTTP comprueba 429 y `Retry-After`. | Corregido por proceso |
| S3 | Los turnos perdedores llaman al proveedor y ocupan cuota | PostgreSQL compara la versión y registra una reserva temporal de despacho antes de invocar IA. La prueba HTTP lanza 50 turnos y verifica un despacho al fake, un par de mensajes y una reserva. Un despacho vencido se recupera como revisión humana con la misma clave y sin volver a llamar al proveedor. | Corregido para una conversación |
| S4 | SMTP queda en `sending` si el proceso se interrumpe | El worker recoge avisos pendientes que nunca fueron tomados. Los envíos con una reserva vencida pasan a `uncertain`. La prueba PostgreSQL verifica que dos consumidores entreguen un aviso una sola vez y que un envío incierto no se reenvíe automáticamente. | Corregido |
| S5 | Alertas de glob/minimatch y archivo de clase versionado | Se actualizó el subárbol de migraciones con un override de glob 15 y se eliminó el archivo de clase del árbol actual. La migración completa se ejecutó con la versión nueva. El escaneo histórico redaccionado señaló tres fixtures conocidos y ninguna credencial operativa confirmada. | Corregido en el árbol actual. El archivo docente permanece en el historial anterior |
| F4 | Falta resumen en la derivación, circuito de revisión humana y evidencia de propuestas de IA rechazadas | El turno interrumpido deja revisión humana visible en el historial. Resumen, flujo comercial accionable y registro de los valores de las propuestas rechazadas corresponden a la etapa siguiente. | Parcial |
| F5 | Hashes heredados, validación de comandos y búsqueda HTTP | Login actualiza scrypt a Argon2id con una escritura condicional al autenticar una cuenta activa. Se validan los cuerpos de los comandos de asignación y de activación de reglas. Se añadió búsqueda `GET /campaigns?q=` con texto literal, parámetros y prueba HTTP contra PostgreSQL. La prueba usa texto sintético con apóstrofo, metacaracteres de búsqueda y una palabra SQL, y comprueba que se interprete literalmente. | Corregido para los caminos descritos |
| F6 | CI y comandos agregados cubren suites diferentes | La raíz ejecuta setup, lint, todas las suites y smoke con PostgreSQL 16, k6 y proveedor falso. GitHub Actions usa la misma entrada y audita npm. El atajo nativo incluye las otras suites y conserva la opción de no instalar k6 fuera de Docker. | Implementado. Ejecución remota pendiente de publicación |
| F7 | Readiness no controla 013 y Express no tiene healthcheck | Readiness comprueba 013 y 014. El test retira 013 dentro de una transacción, obtiene falso y revierte. Express tiene healthcheck de proceso y Django/worker drenan trabajo al recibir SIGTERM, con plazo de salida. | Corregido |
| F8 | Demo fragmentada y métricas de conversión sin completar | `npm run setup` arranca los servicios con fake, migra, carga datos de demo y arranca el worker separado. | Preparación corregida. Embudo y métricas en etapa 2 |

## Arquitectura y alcance de recuperación

La validación de T4 quedó en un adaptador inyectado y el dominio combina hechos ya validados sin importar Zod. La configuración de entorno y el arranque del worker viven fuera del dominio. El worker compone repositorios PostgreSQL y adaptador SMTP al entrar, y reutiliza reglas de scoring y casos de uso. Los tests de negocio conservan los adaptadores de memoria, y los de autenticación y concurrencia ejercitan los repositorios reales.

La transacción de idempotencia local no se extiende a llamadas de IA ni SMTP. PostgreSQL guarda por separado reservas de despacho, pares de mensajes y estados recuperables de notificación. El registro de la operación externa puede reconstruir un estado actual después de una interrupción aunque la respuesta HTTP original no esté disponible. Los intentos de IA admitidos sin telemetría conservan su reserva. Los límites HTTP se mantienen en memoria por proceso.

## Ejecuciones

| Comprobación | Resultado |
| --- | --- |
| `npm run setup` con Compose y configuración local nueva | Migraciones 001 a 014, seed y worker sanos. Se usó `LEADQUAL_MAILPIT_PORT=18036` porque el 8025 estaba ocupado. En las primeras pasadas aparecieron un timeout de arranque y una colisión de IP de proxy. Ambos se corrigieron y la preparación volvió a ejecutarse. |
| Colección de peticiones a través de Nginx | 9 de 9 respuestas esperadas con el proveedor falso. `/ready` devolvió `{"status":"ok"}` y la petición final de calificación devolvió 201 (`qualified`, score 2). |
| Lint de Express en Docker | Aprobado, sin errores. |
| `npm test` desde la raíz con PostgreSQL 16 en `tmpfs` | 353 tests aprobados, 0 fallidos y 0 omitidos: Express 223, Django 61, contratos 16, frontend 49 y factory 4. Pasaron además el chequeo de Django y el smoke T4. |
| Carrera HTTP con PostgreSQL 16 | 50 solicitudes simultáneas, 1 respuesta 200 y 49 respuestas 409. Una llamada al proveedor falso, una reserva en PostgreSQL, dos mensajes persistidos y ninguna calificación anticipada. La clave ganadora reprodujo su respuesta sin otra llamada. |
| Rollback, migración y SMTP | La prueba HTTP verificó que un fallo simulado deje cero filas nuevas y que el reintento deje una sola. También comprobó el efecto de omitir 013. La prueba de SMTP ejercitó avisos pendientes y envíos inciertos vencidos. |
| SIGTERM | Django completó el test de drenaje en Docker. El worker de la demo terminó con código 0. |
| Auditoría de dependencias | `npm audit` de Express y frontend en Node 22 dentro de Docker, ambos con 0 vulnerabilidades y código 0. `pip-audit` en un contenedor Python 3.13, sin vulnerabilidades conocidas y código 0. |
| Gitleaks | Sin coincidencias en el diff preparado. Tres coincidencias históricas clasificadas como fixtures de tests. |

En la pasada anterior de Docker, Express aprobó 222 de 223 tests y `k6 version` agotó su plazo. Django, contratos, frontend, factory y smoke pasaron en esa ejecución. Se redujo la concurrencia entre archivos de test a cuatro y se ajustó el tiempo de arranque de k6. El test HTTP sigue enviando las 50 solicitudes simultáneamente y conserva las aserciones. El smoke realizó intercambios HTTP entre Express y Django y verificó la correlación de un turno exitoso y uno fallido.

Las regresiones de PostgreSQL están en `express/tests/integration/finalCorrectionsPostgres.test.js` y `express/tests/integration/assignmentsPostgres.test.js`. El chequeo del gateway está en `python/tests/test_startup.py`. La configuración de CI se revisó localmente con la misma entrada `npm test`.

## Pendientes de la entrega

- Completar las funcionalidades de etapa 2 y demostrar el recorrido público, la derivación y la competencia del lote con el chat.
- Incorporar un registro verificable del ataque cruzado según §8. Resolver privacidad, colaboración docente y etiquetado del candidato final.
- Ejecutar la medición formal sobre el candidato de entrega. Las cifras de la auditoría corresponden a la base anterior.
- Verificar la ejecución de GitHub Actions cuando se publique la rama. Se retuvo el historial Git, incluida la evidencia pedagógica previa.
