# Modelo de dominio inmobiliario

Una **campaña** identifica una iniciativa comercial. Sus canales indican por dónde pueden llegar las consultas y cada formulario puede quedar asociado a una campaña. Un **prospecto** (lead) es la persona que consulta: no necesita una cuenta de usuario ni un origen identificado.

## Acceso público y seguimiento

La migración 015 vincula una credencial pública con una sola conversación y una
fecha de vencimiento. PostgreSQL conserva el digest en la conversación, y el
replay idempotente de una captación protegida conserva la respuesta original
en el almacén interno. `conversation_reviews` registra el mensaje de
contingencia, el operador que resuelve y la respuesta humana. En
`lead_assignments`, un índice parcial permite una sola fila vigente por lead y
`previous_assignment_id` liga cada reasignación con su predecesora.

## Modelo persistido en PostgreSQL

El diagrama resume relaciones definidas por las migraciones 001–013.

```mermaid
erDiagram
    USERS {
        uuid id PK
    }
    CAMPAIGNS ||--o{ CAMPAIGN_CHANNELS : "admite"
    CAMPAIGNS o|..o{ FORMS : "agrupa"
    CAMPAIGNS o|--o{ LEADS : "origen"
    FORMS o|--o{ LEADS : "formulario"
    LEADS ||--o{ CONVERSATIONS : "tiene"
    CONVERSATIONS ||--o{ MESSAGES : "contiene"
    CONVERSATIONS ||--o{ AI_TURN_USAGE : "registra_uso"
    LEADS ||--o{ LEAD_QUALIFICATIONS : "recibe"
    LEAD_SCORING_RULE_SETS ||--o{ LEAD_QUALIFICATIONS : "version"
    LEADS ||--o| LEAD_ASSIGNMENTS : "asignacion"
    USERS ||--o{ LEAD_ASSIGNMENTS : "vendedor"
    LEAD_SCORING_RULE_SETS ||--o{ REQUALIFICATION_JOBS : "aplica"
    USERS o|--o{ REQUALIFICATION_JOBS : "solicita"
    REQUALIFICATION_JOBS ||--o{ REQUALIFICATION_TASKS : "contiene"
    LEADS ||--o{ REQUALIFICATION_TASKS : "recalifica"
```

### Diccionario de datos

| Entidad | Campos obligatorios | Campos opcionales | Restricciones |
| --- | --- | --- | --- |
| Campaña (`campaigns`) | `id` (UUID, PK), `name`, `objective`, `status`, `created_at`, `updated_at` | `start_date`, `end_date` | Nombre y objetivo no vacíos. Si se informan ambas fechas, el fin debe ser posterior al inicio. |
| Canal de campaña (`campaign_channels`) | `campaign_id` (UUID, FK), `channel` | — | Solo `form` o `simulated_messaging`. El par `(campaign_id, channel)` es único. |
| Formulario (`forms`) | `id` (UUID, PK), `name`, `created_at` | `campaign_id` (UUID, FK) | Nombre no vacío. Si tiene campaña, esta debe existir. |
| Usuario interno (`users`) | `id` (UUID, PK), `name`, `email`, `password_hash`, `role`, `status`, `created_at`, `updated_at` | — | Correo único sin distinguir mayúsculas y minúsculas; roles `administrador`, `supervisor` y `vendedor`. Se guarda hash `Argon2id` (o `scrypt` heredado), nunca la contraseña ni se expone el hash en respuestas. |
| Lead (`leads`) | `id`, `status`, `created_at`, `custom_checks`, `ai_previous_messages` | Contacto, origen, necesidades, zona, financiación, presupuesto y urgencia | FKs opcionales a campañas y formularios; par campaña/canal referencia `campaign_channels`; moneda `ARS`/`USD` requiere monto; `ai_previous_messages >= 0`. |
| Conversación (`conversations`) | `id`, `lead_id`, `created_at` | `context` JSONB | FK a lead; control de concurrencia optimista sobre `xmin`. |
| Mensaje (`messages`) | `id`, `conversation_id`, `role`, `content`, `created_at` | `turn_result` JSONB | FK a conversación, rol `lead` o `assistant`; contenido no vacío y hasta 4000 caracteres. |
| Uso de IA (`ai_turn_usage`) | `id`, `conversation_id`, `operation_key`, `request_hash`, `input_tokens`, `output_tokens`, `estimated_cost_nano_usd`, `measured`, `created_at` | `assistant_message_id` | FK a conversación (`ON DELETE CASCADE`) y mensaje (`ON DELETE SET NULL`); `UNIQUE (conversation_id, operation_key)` y conteos `>= 0`. |
| Reglas (`lead_scoring_rule_sets`) | `version`, `threshold`, `rules`, `status`, `created_at` | `name`, `discard_threshold` | Versiones identity; reglas JSON array de 1 a 25; índice único parcial para una versión activa. |
| Calificación (`lead_qualifications`) | `id`, `lead_id`, `rule_set_version`, `decision`, `breakdown`, `created_at` | `score`, `operation_id`, `automatic_facts_hash` | FK al lead y versión. `pending` equivale a score nulo. `operation_id` deduplica reintentos y `automatic_facts_hash` permite reutilizar la última calificación pública cuando siguen vigentes los mismos datos y reglas. |
| Trabajo de recalificación (`requalification_jobs`) | `id`, `rule_set_version`, `status`, `total_tasks`, `created_at`, `updated_at` | `requested_by`, `operation_key`, `started_at`, `finished_at` | FKs a reglas y usuario solicitante (`ON DELETE SET NULL`); índice único parcial `(requested_by, operation_key)` cuando `operation_key IS NOT NULL`. |
| Tarea de recalificación (`requalification_tasks`) | `id`, `job_id`, `lead_id`, `rule_set_version`, `operation_id`, `status`, `attempts`, `max_attempts`, `next_run_at`, `created_at`, `updated_at` | `lease_owner`, `lease_expires_at`, `last_error_code`, `decision`, `started_at`, `completed_at` | FKs a trabajo (`ON DELETE CASCADE`), lead y versión; `UNIQUE (job_id, lead_id)` y `UNIQUE (operation_id)`; `attempts <= max_attempts` (`1..3`). |
| Asignación (`lead_assignments`) | IDs de lead, vendedor, asignador y calificación; estado y cantidad de intentos | Fecha de primer contacto y de envío | Un lead por asignación; intentos entre 0 y 3; FKs a usuarios y calificación. |
| Idempotencia (`idempotency_records`) | `scope`, `actor_scope`, `idempotency_key`, hash, estado y fechas | Estado y cuerpo de respuesta | PK compuesta por operación, actor y clave; estado `in_progress` o `completed`. |

Los campos de fecha usan `TIMESTAMPTZ`. Los índices explícitos incluyen
`users_email_unique`, `conversations_lead_id_idx`, `messages_conversation_history_idx`,
`lead_qualifications_history_idx`, `lead_qualifications_operation_id_uidx`,
`lead_assignments_seller_idx`, `lead_scoring_rule_sets_one_active_idx`,
`requalification_jobs_operation_key_uidx`, `requalification_tasks_claim_idx` y
`requalification_tasks_job_status_idx`. Las PK y restricciones `UNIQUE` también generan índices.

### Estados persistidos

| Entidad | Valores admitidos | Valor por defecto en la base |
| --- | --- | --- |
| Campaña | `draft`, `active`, `paused`, `completed` | `draft` |
| Usuario | `active`, `inactive` | `active` |
| Trabajo de recalificación | `pending`, `running`, `completed`, `completed_with_failures`, `failed` | `pending` |
| Tarea de recalificación | `pending`, `processing`, `completed`, `failed` | `pending` |

Estas restricciones definen valores, no transiciones ni permisos. [Captación](../express/docs/capture-auth.md) requiere un JWT válido y un administrador activo.

## Prospectos y calificación

El esquema persistido incluye las tablas y claves foráneas detalladas arriba.

```mermaid
erDiagram
    CAMPANA o|..o{ PROSPECTO : "puede ser su origen"
    FORMULARIO o|..o{ PROSPECTO : "puede registrar su consulta"
    PROSPECTO ||..o{ CONVERSACION : "participa en"
    CONVERSACION ||..o{ MENSAJE : "registra"
```

### Origen del prospecto

El [contrato de origen](../express/docs/capture-origin.md) usa `campaignId` (UUID o `null`), `channel` (texto o `null`) y `formId` (UUID o `null`). Los tres pueden ser nulos: no se infiere una campaña ni un formulario a partir de datos ausentes.

- Si se informan campaña y formulario, el formulario debe pertenecer a esa campaña.
- Si se informan campaña y canal, ese canal debe estar asociado a la campaña.

La base comprueba la relación campaña/canal; el repositorio de leads comprueba la pertenencia del formulario a la campaña cuando se informan ambos.

### Estados e invariantes del negocio

- **Prospecto:** los estados del modelo son `nuevo`, `en calificación`, `calificado`, `no calificado`, `asignado` y `cerrado`; las decisiones persistidas en `lead_qualifications` son `pending`, `qualified`, `review` y `not_qualified`.
- **Conversación y mensajes:** la fila del asistente conserva en `turn_result.aiAudit` la propuesta comercial minimizada, los estados de procesamiento y los hechos aceptados. Solo el historial administrativo devuelve la auditoría. Se excluyen los datos de contacto propuestos y el texto libre del modelo. La IA conversa, extrae datos y resume; nunca decide puntaje ni asigna vendedores.
- **Datos declarados:** un dato desconocido no se sustituye por cero ni por una moneda por defecto. Un `null` del gateway no borra un dato previo; si llega un monto nuevo sin moneda, no se reutiliza la moneda anterior y se solicita aclaración.
- **Calificación y recalificación:** Express calcula el puntaje de forma determinística con la versión de reglas indicada, conservando la versión e historial por lead. La recalificación masiva puede ejecutarse en línea (`POST /leads/requalifications`) o delegarse mediante cola persistente (`requalification_jobs` / `requalification_tasks` + `worker.js` con `FOR UPDATE SKIP LOCKED`, reintentos acotados y `operation_id`), sin sobrescribir mensajes ni hechos actualizados en conversaciones activas.
- **Asignación y notificación:** un administrador o supervisor asigna manualmente un vendedor sobre leads con última calificación `qualified` y Express registra el envío SMTP antes/después de notificar (con reintento controlado hasta 3 intentos y registro único de primer contacto por el vendedor asignado).

## Fuentes

- [Migraciones SQL](../express/database/migrations/): esquema y restricciones implementadas.
- [Contrato de origen](../express/docs/capture-origin.md): relación prevista con prospectos.
- [Acuerdos de dominio](DECISIONES_CONFIRMADAS_T1.md) y [compatibilidad con el gateway](../contracts/T3_COMPATIBILIDAD.md): decisiones confirmadas y aspectos pendientes.
- Consigna docente, §§ 2.5 y 5.8: documentación del modelo y requisitos del dominio.
