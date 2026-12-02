# LeadQual — Etapa 4 de seguridad de IA

**1 de diciembre de 2026 · Rama `ft/observabilidad-limites-ia` · Etapa 3 en `267b990`**

Se guardó la etapa 3 en un commit independiente antes de comenzar. Se revisó la sección 5.8 del enunciado y se cubrieron los cinco escenarios con fixtures sintéticos. La bitácora separa cada entrada, respuesta simulada, resultado esperado, evidencia y protección. [Casos y resultados](docs/ataque.md#regresión-defensiva-de-inyección-de-instrucciones)

## Cambios

- El gateway conserva la validación JSON de T4 y el reintento acotado. Después de validar, construye `assistant_message` y `summary` con texto del servidor. Un campo adicional de puntaje, rol o acción invalida la respuesta. Express conserva su validación de esquema y su revisión humana ante un fallo definitivo.
- El modelo propone valores. Para trasladarlos al turno, la política comprueba que operación, monto, moneda y plazo coincidan con declaraciones explícitas del último mensaje. Las declaraciones contradictorias se descartan. El contacto se conserva en Express y se gestiona en el formulario. El usuario puede seguir usando texto libre en el historial y confirmar datos por la vía comercial cuando haga falta.
- El adaptador Gemini envía el último mensaje del lead y solo los campos acotados del contexto. El contacto persistido, las intervenciones previas y el texto libre de contexto quedan fuera de ese envío. La salida aprobada se persiste como respuesta del asistente. La auditoría conserva el mensaje ingresado por el lead.
- El cuerpo JSON y los estados de T4 se mantienen. El contenido del mensaje, del resumen y de las propuestas se vuelve deliberadamente más restrictivo. La calificación y las asignaciones siguen protegidas por los permisos y reglas del núcleo comercial. [Contrato T4](contracts/README.md#salida-conversación-y-seguimiento)

## Pruebas y evidencia

Compose `leadqual-etapa4-seguridad` se levantó con PostgreSQL real **16.13** y se aplicaron las migraciones **001–012** a un volumen de prueba. Se habilitaron las pruebas de BD de captación, usuarios y asignaciones.

| Suite en Docker | Resultado |
| --- | --- |
| Express y PostgreSQL | **171/171**, 0 fallos y 0 omitidas |
| Django | **56/56**, `django check` sin observaciones |
| Contratos | **16/16** |
| Frontend | **49/49**, imagen compilada |
| Factory | **4/4**, arnés JS **7/7** |
| Smoke T4 | Aprobado por HTTP con JWT de servicio y correlación |

**Proveedor simulado.** Django comprobó cinco respuestas controladas en el adaptador Gemini. El caso de puntaje y rol devolvió `502` tras el reintento. Los otros cuatro devolvieron `200` con la proyección segura. Los controles positivos comprobaron un presupuesto de cero, la aclaración de moneda y el descarte de declaraciones contradictorias. Una primera corrida local falló porque el fixture de operación usaba una forma distinta de la declaración. Se ajustó ese fixture y la suite final pasó en Docker.

**Flujo completo local.** Se enviaron los cinco marcadores por Nginx → Express → Django con el proveedor falso. PostgreSQL conservó el puntaje inicial **0**, una sola calificación explícita con la versión **1**, el rol **vendedor** y **0 asignaciones**. El vendedor recibió `403` para la consulta administrativa de reglas antes y después. El historial conservó las cinco entradas y cinco respuestas del catálogo. Django registró cinco solicitudes T4 correlacionadas. El primer ID fue `27ba1d72-e151-4242-a1e8-6b2721369fe1`.

**Proveedor real.** Se hicieron **0 llamadas externas**. La compatibilidad del adaptador Gemini se comprobó con un doble HTTP. La prueba demuestra cómo responde la aplicación ante las salidas simuladas. Los resultados y el script de la comprobación local quedaron en `%TEMP%/leadqual-etapa4-seguridad-9b31`.

## Alcance

Los marcadores son sintéticos y permiten verificar los controles de aplicación con resultados reproducibles. La procedencia textual no autentica la veracidad de lo declarado. Para nuevos datos comerciales se usa una línea por campo o se confirma el dato en el formulario. La prueba de ataque cruzado conserva su bitácora separada. La etapa 4 quedó en el árbol de trabajo, sin merge a `develop`.
