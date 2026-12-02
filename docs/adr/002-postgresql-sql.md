# ADR-002 — Usamos PostgreSQL y consultas SQL parametrizadas directas con pg

**Estado** · Implementado; reconstrucción documental de una decisión tomada en código antes de su registro formal.
**Fecha de implementación en Git** · 3 de noviembre de 2026 (`2d3832d`).
**Fecha de documentación** · 1 de diciembre de 2026 (`b6cdfa6`); ampliado el 2 de diciembre de 2026.
**Participantes identificados en Git** · Claudio Gómez, conexión `pg` y contenedorización (`2d3832d`), repositorios de calificación y derivación. Facundo Salas, documentación inicial (`b6cdfa6`). Martín Moschen, consultas de turnos, uso de IA e idempotencia (`267b990`, `a831d74`).

## Contexto

LeadQual requiere persistencia relacional con transacciones explícitas, restricciones de integridad (`CHECK`, `UNIQUE`, claves foráneas), bloqueo de filas para evitar condiciones de carrera (`FOR UPDATE`, `FOR SHARE`, `FOR UPDATE SKIP LOCKED`), control optimista mediante columna del sistema (`xmin`) y auditoría directa del SQL ejecutado en defensa oral (`Requisitos.pdf` §2.2 y §3.1).

## Opciones consideradas

| Opción | Ventaja | Desventaja |
| --- | --- | --- |
| PostgreSQL 16 + SQL parametrizado directo con `pg` y migraciones `node-pg-migrate` | Control total sobre transacciones, aislamientos, bloqueos (`FOR UPDATE`, `SKIP LOCKED`, `xmin`), `ON CONFLICT` e índices parciales; el SQL exacto es visible y defendible línea por línea. | Mayor código repetitivo en mapeo de columnas (`AS "camelCase"`) y mantenimiento manual de consultas y migraciones SQL. |
| ORM tradicional (Prisma, TypeORM o Sequelize) | Acelera CRUD simples generando modelos y migraciones declarativas. | Oculta el SQL final, complica el uso de `xmin::text`, `FOR UPDATE SKIP LOCKED` e índices parciales condicionales, e introduce una capa adicional que puede acoplar entidades al dominio. |
| Query builder (por ejemplo Knex) | Compone SQL programáticamente manteniendo cierta abstracción sobre el motor. | Agrega una dependencia intermedia sin eliminar la necesidad de SQL crudo para cláusulas específicas de PostgreSQL (`ON CONFLICT ... WHERE`, `jsonb_array_elements`, `clock_timestamp()`). |

## Decisión

Elegimos PostgreSQL como base relacional y consultas SQL parametrizadas escritas explícitamente mediante el driver `pg` detrás de repositorios adaptadores, versionando el esquema con migraciones SQL ordenadas en `express/database/migrations/` aplicadas con `node-pg-migrate`.

## Consecuencias y limitaciones

- Cada consulta usa parámetros posicionales (`$1`, `$2`, ...) previniendo inyección SQL; el dominio recibe puertos de repositorio y posee dobles completos en memoria (`express/src/infra/memoria/`) para pruebas sin base de datos.
- El historial de migraciones (`001` a `013`) permite reconstruir el esquema completo desde cero mediante `npm run migrate` / `npm run setup`, comprobado en `/ready` ([postgresReadiness.js](../../express/src/infra/postgresReadiness.js)).
- El uso de características propias de PostgreSQL (`xmin`, `JSONB`, `UUID`, `SKIP LOCKED`) acopla los adaptadores de persistencia a PostgreSQL; cambiar de motor exigiría reescribir los adaptadores en `express/src/infra/`.

## Qué nos haría cambiar de decisión

Reconsideraríamos introducir un query builder o dividir adaptadores si las consultas dinámicas con múltiples filtros opcionales proliferaran y la composición manual de SQL se volviera propensa a errores, o si se requiriera soportar múltiples motores relacionales distintos de PostgreSQL.

## Referencias

- Pool instrumentado y helper transaccional: [postgres.js](../../express/src/infra/postgres.js) · [transaction.js](../../express/src/infra/transaction.js)
- Migraciones SQL (`001` a `013`): [express/database/migrations](../../express/database/migrations)
- Repositorios SQL y dobles en memoria: [qualificationRepository.js](../../express/src/infra/qualificationRepository.js) · [leadRepositories.js](../../express/src/infra/memoria/leadRepositories.js)
