# ADR-003 — Usamos JWT de usuario con permisos consultados en PostgreSQL

**Estado** · Propuesto para revisión del equipo. Describe el comportamiento implementado.
**Fecha de registro** · 1 de diciembre de 2026.
**Participantes identificados en Git** · Martín Moschen, implementación de login y permisos (`e610454`). Claudio Gómez, refuerzo de acceso por recurso (`abb5032`). La fecha de registro no se usa como fecha de una aprobación grupal.

## Alcance público y auditoría

La credencial aleatoria de conversación vence a los siete días y solo concede lectura y turnos sobre su conversación. El webhook autentica su origen con un secreto propio. El historial de propuestas de IA se limita a administradores activos y se omite en la API pública, la vista de supervisión y la de vendedor.

## Contexto

LeadQual distingue visitantes de captación de tres roles internos. Una sesión emitida antes de una baja o cambio de rol tiene que respetar el estado actual. Un vendedor solo puede ver los recursos asignados. El navegador llama a Express a través de Nginx y el gateway necesita una identidad de servicio independiente.

## Opciones consideradas

| Opción | Ventaja | Costo |
| --- | --- | --- |
| JWT HS256 breve y autorización consultada en PostgreSQL | Express puede verificar el token localmente y aplicar el rol vigente y la asignación de cada recurso. Reutiliza la base comercial. | Cada solicitud protegida depende de PostgreSQL. La rotación del secreto HS256 compartido por las réplicas de Express exige coordinación. |
| JWT de usuario asimétrico con renovación rotativa | Otros verificadores pueden usar una clave pública. La renovación permite sesiones largas con tokens de acceso breves. | Agrega gestión de claves y almacenamiento para revocar y rotar renovaciones. El despliegue actual tiene un único componente que verifica tokens de usuario. |
| Sesión opaca en cookie con almacén compartido | La invalidación de una sesión y sus metadatos queda centralizada. | Agrega estado de sesión y reglas para cookies, CSRF y clientes externos. Mantiene una consulta de sesión por solicitud. |

## Decisión

Express emite un JWT de usuario **HS256 de 15 minutos** con el UUID de la cuenta en `sub`, emisor `leadqual` y audiencia `leadqual-core-api`. Verifica firma, vencimiento y perfil, y vuelve a consultar el usuario por UUID antes de aplicar las reglas de rol y de pertenencia al recurso.

## Consecuencias

- El token identifica a la cuenta. La autorización usa el rol y el estado de PostgreSQL. Las consultas de vendedor filtran por asignación y la escritura de primer contacto verifica al vendedor asignado. El acceso a un recurso ajeno se oculta con `404` cuando se aplica ese filtro. [Matriz de roles](../../README.md#seguridad-y-permisos) · [Pruebas de acceso](../../express/tests/integration/securityBoundary.test.js)
- Las rutas internas distinguen `401` para identidad ausente o inválida y `403` para un usuario autenticado inactivo o sin permiso. El login agrupa credenciales erróneas y cuentas inactivas en `401`. Las contraseñas nuevas se almacenan con Argon2id y se mantiene la verificación de hashes scrypt existentes. [Autenticador](../../express/src/infra/jwtAuthenticator.js) · [Hash de contraseñas](../../express/src/infra/passwordHasher.js)
- Al vencer el token se inicia sesión nuevamente. La comunicación Express–Django usa RSA y configuración independiente para separar el secreto del usuario de la credencial del gateway. [ADR-006](ADR-006-ai-gateway.md)

## Cuándo revisar

Revisar cuando otra aplicación deba verificar tokens de usuario sin conocer un secreto compartido o cuando se necesiten sesiones continuas con revocación por dispositivo.
