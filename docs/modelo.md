# Modelo de dominio inmobiliario

Una **campaña** identifica una iniciativa comercial. Sus canales indican por dónde pueden llegar las consultas y cada formulario puede quedar asociado a una campaña. Un **prospecto** (lead) es la persona que consulta: no necesita una cuenta de usuario ni un origen identificado.

## Modelo persistido en PostgreSQL

El diagrama resume relaciones definidas por las migraciones 001–011.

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
    LEADS ||--o{ LEAD_QUALIFICATIONS : "recibe"
    LEAD_SCORING_RULE_SETS ||--o{ LEAD_QUALIFICATIONS : "version"
    LEADS ||--o| LEAD_ASSIGNMENTS : "asignacion"
    USERS ||--o{ LEAD_ASSIGNMENTS : "vendedor"
```

### Diccionario de datos

| Entidad | Campos obligatorios | Campos opcionales | Restricciones |
| --- | --- | --- | --- |
| Campaña (`campaigns`) | `id` (UUID, PK), `name`, `objective`, `status`, `created_at`, `updated_at` | `start_date`, `end_date` | Nombre y objetivo no vacíos. Si se informan ambas fechas, el fin debe ser posterior al inicio. |
| Canal de campaña (`campaign_channels`) | `campaign_id` (UUID, FK), `channel` | — | Solo `form` o `simulated_messaging`. El par `(campaign_id, channel)` es único. |
| Formulario (`forms`) | `id` (UUID, PK), `name`, `created_at` | `campaign_id` (UUID, FK) | Nombre no vacío. Si tiene campaña, esta debe existir. |
| Usuario interno (`users`) | `id` (UUID, PK), `name`, `email`, `password_hash`, `role`, `status`, `created_at`, `updated_at` | — | Correo único sin distinguir mayúsculas y minúsculas; roles `administrador`, `supervisor` y `vendedor`. Se guarda el hash, no la contraseña, y el hash no se expone en las respuestas de usuario. |

| Lead (`leads`) | `id`, `status`, `created_at`, `custom_checks` | Contacto, origen, necesidades, zona, financiación, presupuesto y urgencia | FKs opcionales a campañas y formularios; par campaña/canal referencia `campaign_channels`; moneda `ARS`/`USD` requiere monto. |
| Conversación (`conversations`) | `id`, `lead_id`, `created_at` | `context` JSONB | FK a lead. |
| Mensaje (`messages`) | `id`, `conversation_id`, `role`, `content`, `created_at` | `turn_result` JSONB | FK a conversación, rol `lead` o `assistant`; contenido no vacío y hasta 4000 caracteres. |
| Reglas (`lead_scoring_rule_sets`) | `version`, `threshold`, `rules`, `status`, `created_at` | `name`, `discard_threshold` | Versiones identity; reglas JSON array de 1 a 25; índice único parcial para una versión activa. |
| Calificación (`lead_qualifications`) | `id`, `lead_id`, `rule_set_version`, `decision`, `breakdown`, `created_at` | `score` | FK al lead y versión; `pending` equivale a score nulo. |
| Asignación (`lead_assignments`) | IDs de lead, vendedor, asignador y calificación; estado y cantidad de intentos | Fecha de primer contacto y de envío | Un lead por asignación; intentos entre 0 y 3; FKs a usuarios y calificación. |
| Idempotencia (`idempotency_records`) | `scope`, `actor_scope`, `idempotency_key`, hash, estado y fechas | Estado y cuerpo de respuesta | PK compuesta por operación, actor y clave; estado `in_progress` o `completed`. |

Los campos de fecha usan `TIMESTAMPTZ`. Los índices explícitos incluyen
`users_email_unique`, `conversations_lead_id_idx`, `messages_conversation_history_idx`,
`lead_qualifications_history_idx`, `lead_assignments_seller_idx` y
`lead_scoring_rule_sets_one_active_idx`. Las PK y restricciones `UNIQUE` también generan índices.

### Estados persistidos

| Entidad | Valores admitidos | Valor por defecto en la base |
| --- | --- | --- |
| Campaña | `draft`, `active`, `paused`, `completed` | `draft` |
| Usuario | `active`, `inactive` | `active` |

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

- **Prospecto:** los estados acordados son `nuevo`, `en calificación`, `calificado`, `no calificado`, `asignado` y `cerrado`. Las transiciones, su autorización y los estados de conversación quedan por definir.
- **Conversación y mensajes:** el historial debe distinguir la salida del modelo de los datos validados y aceptados por Express. La IA conversa, extrae datos y resume; no decide el puntaje ni asigna vendedores.
- **Datos declarados:** un dato desconocido no se sustituye por cero ni por una moneda por defecto. Un `null` del gateway no borra un dato previo; si llega un monto nuevo sin moneda, no se reutiliza la moneda anterior. Esto describe el [acuerdo de intercambio](../contracts/T3_COMPATIBILIDAD.md), no un esquema SQL.
- **Calificación:** Express calcula el puntaje con reglas configurables; el modelo previsto conserva la versión de reglas utilizada. Una recalificación aplica una versión de reglas a un conjunto de prospectos.
- **Asignación y notificación:** el supervisor asigna manualmente un vendedor y Express emite la notificación. El modelo previsto conserva el historial de asignaciones y el resultado del envío, sin duplicar efectos ante reintentos.

## Fuentes

- [Migraciones SQL](../express/database/migrations/): esquema y restricciones implementadas.
- [Contrato de origen](../express/docs/capture-origin.md): relación prevista con prospectos.
- [Acuerdos de dominio](DECISIONES_CONFIRMADAS_T1.md) y [compatibilidad con el gateway](../contracts/T3_COMPATIBILIDAD.md): decisiones confirmadas y aspectos pendientes.
- Consigna docente, §§ 2.5 y 5.8: documentación del modelo y requisitos del dominio.
