# ADR-006 — Aislamos el proveedor de IA detrás de un gateway Django

**Estado** · Aceptado como arquitectura implementada.
**Fecha de registro** · 1 de diciembre de 2026.
**Participantes identificados en Git** · Facundo Salas, emisor del JWT de servicio (`544b6ec`). Claudio Gómez, verificador Django e integración Gemini (`2f44f9e`, `1833422`). Martín Moschen, correlación, presupuesto durable y política de salida (`a831d74`, `267b990`, `3dead79`).

## Contexto

El proveedor externo puede devolver datos incorrectos, consumir créditos o tardar demasiado. Express administra el estado comercial en PostgreSQL y necesita un contrato que permita repetir pruebas sin tráfico externo. Django concentra el acceso al proveedor y limita la capacidad que puede usar el procesamiento conversacional.

## Opciones consideradas

| Opción | Ventaja | Costo |
| --- | --- | --- |
| Gateway Django con contrato HTTP T4 | Aísla la clave del proveedor y su política de ejecución. Permite cambiar al proveedor falso sin cambiar la integración de Express. | Incorpora un salto de red, gestión de claves de servicio y despliegue coordinado del contrato. |
| Adaptador de IA dentro de Express | Reduce servicios y elimina el salto HTTP intermedio. | El proceso comercial custodiaría la clave y compartiría recursos y ciclo de vida con las llamadas a la IA. |
| Segundo servicio para canales y notificaciones, con IA en Express | Permite escalar aparte captación y correo. | Dejaría el consumo del proveedor y sus fallos en el núcleo comercial. |

## Decisión

Express conserva las acciones de negocio y reserva las cuotas del lead en PostgreSQL antes de invocar T4. Django custodia la clave del proveedor, elige Gemini o el proveedor falso, aplica el presupuesto temporal y de concurrencia, y devuelve una respuesta estructurada y validada.

## Consecuencias

- El token de servicio **RS256** se firma en Express y Django lo verifica con la clave pública. El perfil exige `iss=core-api`, `aud=ai-gateway`, `sub=core-api`, `scope=ai:structured-completions` y un máximo de 60 segundos. Compose T4 monta cada clave donde corresponde. Los JWT de usuario se limitan a Express. [Configuración T4](../../compose.t4.yaml) · [Verificador](../../python/ai_gateway/infra/service_jwt.py)
- Las cuotas acumuladas se comprueban con una reserva transaccional. La telemetría completa permite conciliar la reserva y un fallo incierto conserva el monto reservado. El semáforo del gateway limita por proceso. El esquema y la proyección de salida aíslan las propuestas del modelo de las decisiones de puntaje, permisos y asignación. [Límites y errores](../api.md#turno-de-ia) · [Política de salida](../../python/ai_gateway/services/conversation_policy.py)
- El adaptador de prueba es determinista. Los fallos de proveedor cubiertos terminan en revisión humana y las suites no consumen crédito de Gemini. [Contrato T4](../../contracts/ai-gateway.openapi.yaml) · [Evidencia de regresión](../ataque.md#regresión-defensiva-de-inyección-de-instrucciones)

- El carril batch compite solo por la capacidad no reservada para live. Django proyecta el contenido hacia el catálogo y los hechos declarados. El historial administrativo conserva por turno los estados, el presupuesto propuesto y los valores de los catálogos. El contacto, el texto libre y los valores fuera de catálogo se redactan antes del transporte interno.

## Cuándo revisar

Revisar cuando más de una réplica de Django deba compartir un límite global del proveedor o si el perfil de carga exige más de un cupo reservado para los turnos en vivo.
