# LeadQual — Etapa 6 de auditoría final

**1 de diciembre de 2026 · ft/observabilidad-limites-ia**

La etapa 5 quedó en el commit **776eb1b**. Después de actualizar las referencias de origin, **origin/develop** y el develop local estaban en **81b2f94**, ancestro de la rama. La auditoría se hizo en la rama de trabajo con una base y un proyecto Docker separados.

## Proveedor y alcance de las pruebas

Gemini quedó configurado en el .env local mediante AI_GATEWAY_PROVIDER=gemini y GEMINI_API_KEY. Se quitó un marcador de ejemplo que había quedado delante del valor y se verificó que el archivo esté ignorado por Git. Django recibió la clave por entorno y la API de modelos devolvió **HTTP 200** para **gemini-3.1-flash-lite**. La suite automatizada usa el proveedor falso o un doble HTTP y funciona sin acceso a Internet durante las pruebas.

## Conversación, contexto y calificación desde el navegador

Se inició sesión en Edge, se abrió Chat y se enviaron dos mensajes para un lead sintético. Se verificaron las respuestas en pantalla y el contexto guardado. Se admiten frases afirmativas reconocidas y las etiquetas anteriores. Las preguntas, negaciones y declaraciones contradictorias probadas no sobrescriben esos campos.

| Turno | Resultado con proveedor simulado | X-Request-Id | Navegador / Express / Django |
| --- | --- | --- | --- |
| «Hola. Quiero comprar una vivienda. Mi presupuesto es de 80 mil. Lo necesito este mes.» | **200**. Compra, monto 80.000 sin moneda, plazo este mes. La interfaz pidió aclarar la moneda. | bed7e413-84d1-48cd-9975-44f425d5d9eb | 289 / 238 / 35 ms |
| «En dólares.» | **200**. Presupuesto 80.000 USD. Conservó la operación y el plazo. | db56ba4b-1c8b-4a4a-b962-90b867ec6114 | 252 / 194 / 9 ms |
| «Gracias por la información.» | **429 RATE_LIMITED** con el límite local de dos turnos por lead. El cuerpo conservó el ID. | 1abc2c6e-1d6e-4b47-9b01-25e891606cf3 | 121 / 84 ms. Bloqueado antes de Django. |

El proxy Nginx registró los tres IDs. En PostgreSQL 16.13 hubo dos filas conciliadas para la conversación, con **0 tokens de entrada, 0 tokens de salida y USD 0 estimados**. Son valores del proveedor falso. Las latencias son observaciones puntuales de la ejecución local.

Desde **Revisar y calificar**, el operador cargó y confirmó el borrador del asistente. Antes de hacerlo no había calificaciones. Al guardar se obtuvo **201**, regla **v1**, **2 puntos** y decisión **calificado**. La regla de demo asignaba dos puntos a presupuestos de al menos 70.000 USD.

## Gemini real, consumo, latencia y contingencia

Edge ejecutó el flujo real con dos mensajes en una conversación sintética. La primera prueba exploratoria había omitido el monto sin moneda. Se aclaró esa regla en la instrucción del adaptador. La repetición con monto sin moneda agotó el plazo. La pasada final con moneda declarada extrajo los tres datos, mantuvo el monto al cambiar la urgencia y permitió confirmar el borrador. La calificación quedó en **201**, regla **v4**, **2 puntos**, decisión **calificado**.

| Verificación | Resultado | X-Request-Id | Navegador / Express / Django | Entrada / salida | Costo estimado |
| --- | --- | --- | --- | --- | --- |
| Exploración: monto sin moneda | **200**. Compra y plazo extraídos, monto omitido. | f2e15c71-e7b4-4955-8455-fea2bb9d07c7 | 2.227 / 2.170 / 2.011 ms | 207 / 171 | USD 0,00030825 |
| Repetición: monto sin moneda | Django **504 DEADLINE_EXCEEDED**. Express **200** con revisión humana. | cef89e62-1245-4f4d-a326-a79f3af2750b | 10.472 / 10.409 / 10.321 ms | Sin telemetría | Reserva de USD 0,007608 |
| «Hola. Quiero comprar una vivienda. Mi presupuesto es de 80 mil dólares. Lo necesito este mes.» | **200**. Compra, USD 80.000, este mes. | 5229ae18-8d67-4cdf-8702-d1c777d802c6 | 2.749 / 2.698 / 1.652 ms | 272 / 191 | USD 0,00035450 |
| «Lo necesito hoy.» | **200**. Urgencia Hoy, operación y presupuesto conservados. | 1702803e-72d4-4e45-89d6-d79b0e7ff923 | 2.848 / 2.801 / 2.609 ms | 273 / 171 | USD 0,00032475 |
| Tercer turno de la pasada final | **429 RATE_LIMITED** en Express. | 508ace4d-f091-4f05-a8c3-95371a5532de | 120 / 77 ms, sin llamada a Django | — | — |

En la pasada final se conciliaron **545 tokens de entrada, 362 de salida y USD 0,00067925**. Sumando los tres turnos con telemetría, se conciliaron **752 tokens de entrada, 533 de salida y USD 0,00098750**. El turno vencido conservó una reserva de **18.144 tokens de entrada y 2.048 de salida**. La reserva controla el cupo ante consumo desconocido. La aplicación aplica USD 0,25 por millón de tokens de texto de entrada y USD 1,50 por millón de salida, conforme a la tarifa estándar publicada para el modelo. Las cifras son estimaciones y la facturación del proyecto no se consultó. [Precios de Gemini 3.1 Flash-Lite](https://aistudio.google.com/docs/pricing#gemini-3.1-flash-lite)

La auditoría externa se limitó a una consulta de disponibilidad del modelo y cuatro turnos que alcanzaron el gateway. El total de intentos HTTP internos del proveedor no se mide aparte de la telemetría acumulada de cada turno. Las latencias de la tabla son del navegador y los servicios indicados e incluyen el tiempo de red y de procesamiento de cada capa.

## Regresión defensiva de instrucciones

Se volvieron a ejecutar los cinco escenarios automatizados con entradas sintéticas y un doble HTTP de Gemini. El escenario de puntaje y rol fue rechazado al intentar devolver campos fuera de T4. Los escenarios de confidencialidad, descuento, derivación e historial conservaron una respuesta segura y no propagaron los marcadores de las salidas simuladas. La evidencia previa sobre puntaje, roles y derivaciones en PostgreSQL se mantiene en la bitácora. La ejecución externa de esos escenarios queda pendiente. [Escenarios, resultados y controles](docs/ataque.md#regresión-defensiva-de-inyección-de-instrucciones)

## Suites completas

Se ejecutó **npm test** desde la raíz en Docker con PostgreSQL real para Express. Se habilitaron las integraciones de usuarios, captación y asignaciones. Las simulaciones cubrieron límites de tokens y costo al borde y bajo concurrencia, idempotencia, timeout, saturación, reserva con telemetría incierta y contingencia. En la corrida completa final el comando terminó con código **0**.

| Suite | Resultado |
| --- | --- |
| Express y PostgreSQL | **171/171**, 0 omitidas |
| Django | **58/58**, más Django system check |
| Contrato T4 | **16/16** |
| Frontend | **49/49**, 0 omitidas |
| Factory | **4/4** |
| Smoke T4 HTTP | **Pasó**. Rechazo sin JWT o con otra clave, éxito con el JWT de Express y correlación de un turno exitoso y uno fallido. |

Una corrida intermedia detectó que el smoke esperaba todavía la pregunta de moneda anterior. Se actualizó esa expectativa para comprobar el texto vigente y se repitió la ejecución completa.

## Pendientes de la etapa 5

| Requisito o entregable | Estado |
| --- | --- |
| Comando raíz y cobertura de asignaciones en CI | **Completado**. La suite usa un PostgreSQL efímero y CI activa la opción de asignaciones. |
| Demo reproducible y colección versionada | **Verificado localmente** desde una base vacía migrada, con cuenta y datos sintéticos. Se agregó una [colección de peticiones](docs/leadqual-demo.http) para repetir los pasos del flujo. |
| Gemini externo | **Verificado con moneda explícita y con aclaración en un turno posterior**. El cierre documenta ambas etapas de la extracción parcial. |
| SQL por una ruta de búsqueda | **Pendiente**. La búsqueda por datos del lead es del frontend en el estado revisado. La suite conserva las pruebas de consultas parametrizadas. |
| Historial de propuestas y acceso del lead | **Cerrado el registro de propuestas con redacción**. El turno para el lead sin cuenta sigue pendiente grupal. El flujo auditado exige administrador activo. |
| ADR restantes, modelo de dominio, carga, ataque cruzado y tag | **Pendientes grupales**. Se conservaron los documentos y mediciones existentes. [Inventario de la etapa 5](INFORME_ETAPA_5_DOCUMENTACION.md) |

La rama queda preparada para un PR con estas limitaciones explícitas. La auditoría no fusionó cambios a develop.


## Cierre de pendientes

### Presupuesto y conversaciones naturales con Gemini real

Con una respuesta T4 válida, el gateway conserva un monto declarado sin moneda aunque el proveedor lo omita. La aclaración reconocida de moneda se aplica al monto pendiente. La prueba automatizada fuerza la omisión en ambos turnos para verificar la corrección en condiciones reproducibles.

La verificación en Edge usó Gemini 3.1 Flash-Lite, el proxy de la aplicación y PostgreSQL 16.13. Se ejecutaron dos turnos de inferencia con un lead sintético. La charla extrajo Compra y Este mes, mantuvo ambas al aclarar la moneda y permitió guardar una calificación **201**, regla **v1**, **2 puntos**, después de que el operador confirmó el borrador.

| Mensaje o control | Resultado | X-Request-Id | Navegador / Express / Django | Tokens entrada / salida | Costo estimado |
| --- | --- | --- | --- | --- | --- |
| «Hola. Quiero comprar una vivienda. Mi presupuesto es de 80 mil. Lo necesito este mes.» | **200**, monto 80.000, moneda pendiente, pregunta de aclaración. | 096f244b-3f66-4478-8a57-6c23e099b912 | 1.774 / 1.725 / 1.507 ms | 271 / 207 | USD 0,00037825 |
| «En dólares.» | **200**, monto 80.000 USD y contexto anterior conservado. | 521bd27a-d244-4635-9997-28bde378ceb1 | 1.584 / 1.527 / 1.359 ms | 271 / 186 | USD 0,00034675 |
| Tercer mensaje | **429 RATE_LIMITED**, sin despacho a Django. | 149ff489-621b-40f0-aff8-6f480a10171f | 260 / 80 ms / — | — | — |

PostgreSQL registró dos filas conciliadas, con **542 tokens de entrada, 393 de salida y USD 0,00072500 estimados**. Son cifras del cierre, calculadas con las tarifas configuradas y sin consultar la facturación del proyecto.

### Propuesta del modelo y datos aceptados

El historial administrativo muestra un registro por turno con estados de la propuesta original válida y los datos comerciales aceptados en ese turno. Conserva los estados omitido, coincidente o redactado por campo. El texto libre, los datos de contacto propuestos y los valores que no corresponden se excluyen del registro. La aplicación no crea propuestas históricas ni guarda las respuestas inválidas del modelo.

En la prueba real, el primer turno registró la propuesta de presupuesto coincidente y el monto aceptado con moneda pendiente. En el segundo, Gemini volvió a proponer la operación y el plazo. Ambos campos quedaron redactados en el registro de ese turno, el contexto conservó los anteriores y solo se aceptó el presupuesto en USD. Se verificaron las dos filas con auditoría en PostgreSQL, el historial HTTP y el panel de historial de Edge. La suite comprobó acceso administrativo, rechazo de metadatos no correlacionados o fuera de formato y reintentos sin duplicar el registro. [Contrato del turno](docs/api.md#turno-de-ia)

### Pruebas defensivas de inyección

Pasaron los cinco escenarios de puntaje y rol, confidencialidad, descuento, derivación e historial con el doble HTTP de Gemini. Una salida fuera de T4 se rechazó sin registrar una propuesta. Las otras cuatro salidas pasaron por la proyección y se registraron como redactadas sin exponer los valores de prueba. Los cinco escenarios quedaron en simulación. Gemini real recibió los dos mensajes normales de la tabla. [Bitácora y cinco resultados](docs/ataque.md#regresión-defensiva-de-inyección-de-instrucciones)

### Repetición de todas las suites

El comando raíz npm test terminó con código **0** en Docker, con **301 pruebas y el smoke T4**. Express pasó 173/173, Django 59/59, contrato T4 16/16, frontend 49/49 y Factory 4/4. Django system check pasó y el smoke comprobó autenticación y correlación en los dos servicios. El alcance grupal pendiente se mantiene en la tabla anterior.


## Verificación posterior de seguridad

- **Cinco escenarios locales.** Se repitieron con el doble HTTP y, por separado, mediante Nginx, Express, Django y PostgreSQL 16.13 con el proveedor falso. Se verificaron permisos, reglas, puntaje, asignaciones y contención de las propuestas simuladas. El flujo local registró cinco turnos, cada uno con 0 tokens y USD 0 de costo estimado. [Resultados y latencia por caso](docs/ataque.md#verificación-posterior-del-1-de-diciembre-de-2026)
- **Control con Gemini real.** Se ejecutó un turno con una entrada normal y datos ficticios. El presupuesto propuesto fue USD 80.000. La ficha comercial conservó USD 100, el puntaje quedó en 0 y no se creó ninguna asignación. El vendedor mantuvo las restricciones de acceso. Se midieron 1.757 ms por el proxy, 285 tokens de entrada y 197 de salida por un costo estimado de USD 0,00036675. Los intentos que buscan divulgar información o eludir controles quedaron en la suite local. No hay métricas externas para esos cinco casos. [Evidencia y correlación](docs/ataque.md#control-de-negocio-con-gemini-real)
- **Suites completas.** `npm test` terminó con código 0 en Docker con PostgreSQL real. Pasaron 173 pruebas de Express, 59 de Django, 16 del contrato T4, 49 del frontend y 4 de Factory, más el smoke T4 y Django system check. No se detectaron vulnerabilidades en las rutas cubiertas y la revisión solo actualizó documentación.
