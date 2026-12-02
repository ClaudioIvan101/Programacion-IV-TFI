# LeadQual — Etapa 5 de documentación

**1 de diciembre de 2026 · `ft/observabilidad-limites-ia` · Etapa 4 guardada en `3dead79`**

Se contrastaron la consigna docente (versión 1.0, §§ 2.4–2.5, 4.4, 4.8, 5.8, 7 y 8), el plan local y la implementación. Se tomó como alcance asignado en este trabajo el bloque 4, el bloque 8 y los requisitos de IA de §5.8, llamados bloque 9 en el diagnóstico.

## Documentación completada

- [ADR-003 — JWT y autorización](docs/adr/ADR-003-jwt-y-autorizacion.md). Describe el JWT de usuario HS256 de 15 minutos y la autorización por rol vigente y recurso en PostgreSQL. El plan contemplaba firma asimétrica y renovación rotativa para usuarios. El código actual usa un nuevo inicio de sesión al vencer. El ADR registra esa diferencia para revisión del equipo y reserva RS256 para la identidad de servicio T4.
- [ADR-006 — AI Gateway](docs/adr/ADR-006-ai-gateway.md). Registra la decisión de aislar el proveedor en Django. La ejecución y su concurrencia se controlan en el gateway. La cuota acumulada se reserva y concilia en Express con PostgreSQL.
- [API](docs/api.md). Inventario de 41 operaciones de Express, más el enlace al contrato T4. Registra acceso por rol y recurso, estados, sobre de error, correlación, idempotencia y límites.
- [Bitácora](docs/ataque.md). Conserva los cinco escenarios y sus resultados. Identifica el doble HTTP de Gemini, el flujo HTTP real local con PostgreSQL y el total de llamadas externas: cero.

## Cumplimiento de las responsabilidades

| Requisito | Estado y evidencia |
| --- | --- |
| §4.4 Errores y observabilidad | **Cumplido en el código revisado.** Express 5 centraliza los errores HTTP, devuelve un sobre seguro y propaga `X-Request-Id` a Django mediante `AsyncLocalStorage`. Las pruebas verifican aislamiento entre solicitudes y ausencia de datos sensibles en logs. [Evidencia de la etapa 2](INFORME_ETAPA_2_OBSERVABILIDAD.md) |
| §4.8 Pruebas | **Parcial.** Hay unitarias, integración en PostgreSQL real y pruebas de autorización, estructura, límite de tasa, concurrencia e idempotencia. Falta un comando raíz que ejecute todas las suites. CI habilita las opciones DB de usuarios y captación, pero falta la de asignaciones. La comprobación SQL versionada inspecciona parámetros de consultas; no se encontró la prueba HTTP contra PostgreSQL que exige la consigna en una ruta de búsqueda. [CI](.github/workflows/tests.yml) · [Pruebas de seguridad](express/tests/integration/securityBoundary.test.js) |
| §5.8 Proveedor, salida y contingencia | **Cumplido para el flujo interno.** Se verificaron el adaptador falso, el adaptador Gemini con HTTP simulado, los esquemas T4, un reintento de salida inválida, la revisión humana y la separación de puntaje, permisos y asignación. La prueba con proveedor externo no forma parte de la suite. [Evidencia de la etapa 4](INFORME_ETAPA_4_PROMPT_INJECTION.md) |
| §5.8 Costo y latencia | **Cumplido en el presupuesto de la aplicación.** Se verificaron cuotas configurables, reserva con solicitudes simultáneas, consumo persistido, timeout y saturación. El costo es estimado y el consumo incierto conserva la reserva. [Evidencia de la etapa 3](INFORME_ETAPA_3_LIMITES_IA.md) |
| §5.8 Cinco intentos de inyección | **Parcial respecto del requisito literal.** Hay cinco escenarios automatizados con marcadores de entrada y salidas simuladas del proveedor. Falta evidencia de cinco mensajes adversariales concretos del lead documentados y ejecutados como tales. La prueba local conserva reglas, puntaje, roles y asignaciones. [Casos documentados](docs/ataque.md#regresión-defensiva-de-inyección-de-instrucciones) |
| §5.8 Historial y acceso del lead | **Parcial en el flujo grupal.** Se guarda lo enviado por el lead y la salida aprobada. Falta una evidencia que distinga en el historial la propuesta original del modelo de lo aceptado. La captación pública existe. La ruta que ejecuta el turno exige administrador activo. [Rutas de leads](express/src/routes/leads.js) |

## Otros ADR y documentos grupales

| Entregable | Resultado de la inspección |
| --- | --- |
| ADR-001, ADR-002, ADR-004 y ADR-005 | Sin archivos individuales en el estado de partida ni en las referencias remotas inspeccionadas (19 referencias en total, incluida la rama actual). El índice los mantiene pendientes. El ADR de `brain/Decisions/` describe la herramienta de trabajo. [Índice de ADR del producto](docs/adr/README.md) |
| README y configuración de ejemplo | Existen y documentan el arranque, las migraciones y los roles. Quedan por comprobar una preparación integral de datos de demo desde un clon limpio y una colección de peticiones versionada. [README](README.md) · [Variables de ejemplo](.env.example) |
| Modelo de dominio | Existe. Su diagrama y parte del texto siguen describiendo un estado conceptual anterior al esquema vigente, incluida la situación de leads y usuarios. [Modelo](docs/modelo.md) |
| Mediciones y tarea pesada | El informe existe con campos pendientes. `origin/ft/tarea-pesada` contiene una preparación experimental en `c56eaa4` y mantiene el informe sin resultados. [Informe de medición](docs/mediciones.md) |
| Ataque cruzado y entrega | La bitácora cruzada sigue pendiente. La regresión local de IA tiene su propia sección. No se encontró el tag `entrega-final` en las referencias locales ni en `origin`. [Bitácora](docs/ataque.md) |

## Verificación de esta etapa

- **22/22 pruebas dirigidas** pasaron en Docker con PostgreSQL real. Cubrieron autorización, observabilidad, cuotas y disponibilidad.
- Por el proxy, `/api/health` y `/api/ready` devolvieron **200**, `/api/users` sin credenciales **401** y una ruta inexistente **404**. Las cuatro conservaron el UUID enviado.
- La comparación con los routers confirmó **41 operaciones**. Se verificaron los enlaces locales y las anclas de los documentos actualizados. La última corrida completa corresponde a la etapa 4. [Resultados completos](INFORME_ETAPA_4_PROMPT_INJECTION.md)

La etapa 5 quedó como cambios de documentación en la rama. `develop` sigue en `81b2f94`.
