# Informe de correcciones finales · Etapa 2

**Rama** `ft/correcciones-finales`. **Base** `82fea3d47b6349f03cf5677792af657c8c042e9e`, que incluye la etapa 1. Alcance contrastado con la auditoría original, §5.8 del enunciado oficial, §7.2 para las mediciones y el plan del Grupo 8.

| Alcance | Implementación y evidencia |
| --- | --- |
| Conversación pública sin cuenta | El formulario abre una conversación con una credencial aleatoria de 256 bits, vencimiento de siete días y acceso limitado por recurso. El frontend continúa en la pestaña del visitante. La API solo muestra los mensajes y la señal de revisión. PostgreSQL y las pruebas HTTP verifican replay, vencimiento y aislamiento entre conversaciones. |
| Mensajería simulada | Un adaptador de entrada verifica el secreto del canal y delega captación y turnos en los mismos puertos que el formulario. El webhook acepta contacto y mensaje, exige idempotencia por evento y valida que la campaña tenga el canal habilitado. |
| Reasignación e historial | La migración 015 agrega el historial encadenado y un índice parcial que permite una sola asignación vigente. Dos reintentos concurrentes al mismo destino producen una sola reasignación y un solo nuevo aviso. El vendedor anterior pierde acceso al lead y el supervisor conserva el historial. |
| Resumen y revisión humana | La derivación conserva el puntaje y un resumen de los hechos en el tablero y el correo. La revisión pendiente se escribe en la misma transacción que el turno de contingencia. Un supervisor o administrador puede cerrarla con una respuesta visible para el lead. El turno público completo guarda los datos aceptados y calcula con la regla activa en Express. |
| Conversión | Resumen muestra captados, conversados, calificados, derivados y contactados, con tasas sobre la cohorte de captación por campaña y días UTC inclusivos. Cada lead cuenta una vez por etapa aunque tenga reasignaciones o múltiples conversaciones. |
| Recalificación T4 | Ambas versiones pasan por el puerto de IA con `lane=batch`. La cola PostgreSQL aplica concurrencia, leasing y hasta tres intentos. El gateway reserva un cupo para `live` y limita el lote por proceso. El extractor solo completa hechos faltantes para la evaluación cuando la versión de los datos sigue vigente. El puntaje se calcula con las reglas versionadas y el lote no reescribe hechos del lead. |
| Verificación de rendimiento | Se usaron tres corridas de 60 segundos medidos por variante, con 2.000 leads por corrida, k6 y Django T4 falso. Los resultados por repetición, comandos y condiciones están en [docs/mediciones.md](docs/mediciones.md#etapa-2--recalificación-con-t4). |

## Verificación

- `npm test` desde la raíz en Docker y PostgreSQL 16, con **358 aprobados, 0 fallidos y 0 omitidos**. Express 226, Django 62, contratos 16, frontend 50 y factory 4. También pasaron lint, el chequeo Django y el smoke T4. La carrera de etapa 1 mantuvo 50 solicitudes simultáneas, una sola llamada a IA y un solo par persistido.
- La suite incluyó webhooks repetidos, rechazo de credenciales ajenas y vencidas, replay del turno público, revisión humana, recambio de permisos al reasignar, aviso sin duplicación, conversión y saturación de batch con un turno live atendido. El test del worker procesó 2.000 tareas con el puerto falso.
- `npm run setup` con el proveedor falso aplicó las migraciones 001–015 y levantó el worker. Se verificaron **26 comprobaciones HTTP a través de Nginx**. Un lead sin cuenta calificó con puntaje 2. Mailpit recibió dos avisos, uno por vendedor, y la repetición de reasignación no generó otro. Al detener solamente el gateway de esta demo, se generó una revisión y la respuesta humana llegó al historial público.
- Vite generó el frontend de producción y emitió un aviso por el tamaño de un paquete. La verificación aislada del frontend en Docker también aprobó sus 50 tests.
- El benchmark completó las seis corridas con 2.000 resultados persistidos por corrida y cero llamadas pagas. La cola pasó de 13,70 a 22,84 leads/s en la mediana. El p95 mediano del chat pasó de 509 a 502,40 ms, con variación entre corridas.
- La primera pasada expuso problemas en datos de prueba y en la estructura del overlay de Compose. La corrida final de Docker y la demo pasaron después de corregirlos. El escaneo Gitleaks del diff preparado no encontró credenciales.

## Pendientes de entrega

- La bitácora del ejercicio cruzado de §8, la visibilidad del repositorio, el acceso docente y la etiqueta de entrega se mantienen como actividades de entrega.
- El historial conserva mensajes, la proyección aceptada y los estados por campo de la propuesta. Los valores rechazados y el texto libre del proveedor siguen redactados. La consigna pide registro completo y esta evidencia no reproduce la salida cruda rechazada.
- La capacidad reservada se aplica a cada proceso de gateway y los límites HTTP a cada proceso de Express. El benchmark usa el proveedor falso y sus cifras corresponden a ese escenario. Una instalación con capacidad total de un cupo dedica ese cupo a chat.
