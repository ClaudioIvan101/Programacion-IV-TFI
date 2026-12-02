# Decisiones de arquitectura

Registro de decisiones técnicas del proyecto (`Requisitos.pdf` §7.1). Los ADR cubren los cinco ejes obligatorios (módulos, persistencia, autenticación/autorización, condición de carrera principal y tarea pesada) más el aislamiento del proveedor de IA.

- [x] [ADR-001 — Adoptamos módulos ECMAScript (ESM) en Node.js 22 y Express](001-esm.md) *(módulos)*
- [x] [ADR-002 — Usamos PostgreSQL y consultas SQL parametrizadas directas con pg](002-postgresql-sql.md) *(persistencia y acceso a datos)*
- [x] [ADR-003 — Usamos JWT de usuario con permisos consultados en PostgreSQL](ADR-003-jwt-y-autorizacion.md) *(autenticación y autorización)*
- [x] [ADR-004 — Controlamos turnos concurrentes con concurrencia optimista (`xmin`), bloqueos acotados e idempotencia durable](ADR-004-concurrencia-turnos.md) *(condición de carrera principal)*
- [x] [ADR-006 — Aislamos el proveedor de IA detrás de un gateway Django](ADR-006-ai-gateway.md) *(decisión adicional de arquitectura)*
- [x] [ADR-007 — Cola persistente en PostgreSQL (`SKIP LOCKED`) y worker separado para recalificación masiva](ADR-007-cola-recalificacion.md) *(tarea pesada)*

## Estructura aplicada

- **Título:** frase que expresa la decisión elegida.
- **Estado y trazabilidad:** estado vigente, fechas diferenciando implementación en Git vs. documentación y participantes constatados en el historial.
- **Contexto:** problema técnico y restricciones de la consigna.
- **Opciones consideradas:** al menos dos alternativas reales con ventajas y desventajas.
- **Decisión, consecuencias y revisión:** alcance, limitaciones reales, condición concreta para reconsiderarla y enlaces a código y evidencia.
