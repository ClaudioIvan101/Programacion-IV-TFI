# ADR-002: PostgreSQL y SQL directo

## Contexto
El núcleo comercial necesita persistir relaciones, restricciones y operaciones transaccionales.

## Decisión
Usar PostgreSQL y consultas SQL parametrizadas a través de `pg`, encapsuladas en repositorios. Las migraciones SQL están en `express/database/migrations/`.

## Alternativas
Un ORM automatizaría parte del mapeo, pero agregaría una capa para consultas y transacciones. Los adaptadores en memoria sirven para pruebas, no para sustituir la persistencia de producción.

## Consecuencias
Las restricciones y consultas son explícitas y el dominio recibe repositorios por inyección. Hay que mantener SQL, migraciones y pruebas contra una base real.
