# Contrato de origen para integrar con leads

> **Estado actual:** este contrato quedó implementado en la migración `005` y en `express/src/infra/leadRepository.js`.

Las entradas de leads acuerdan `campaignId` (UUID o `null`), `channel` (texto o `null`) y `formId` (UUID o `null`). Los tres pueden ser `null`; no se infieren campañas ni formularios.

Una clave foránea válida no demuestra coherencia entre los tres campos. Al crear leads, PostgreSQL valida la relación campaña/canal mediante clave foránea compuesta sobre `campaign_channels`, y el repositorio comprueba además que el formulario pertenezca a la campaña cuando ambos se informan.
