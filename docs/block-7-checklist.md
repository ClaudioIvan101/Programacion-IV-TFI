# Bloque 7: checklist de trabajo y evidencia

Estado: etapa 1 implementada y probada offline, todavía abierta por la verificación
del destino PostgreSQL aislado. No existen resultados de rendimiento.

## Progreso

- [ ] **Etapa 1 — Definir el experimento:** datos reproducibles, tráfico de conversaciones, métricas y criterios de aceptación confirmados.
- [ ] **Etapa 2 — Instrumentar y medir la referencia:** observar el sistema con conversaciones, sin recalificación masiva.
- [ ] **Etapa 3 — Implementar y medir la versión ingenua:** recalificar al menos 2.000 leads con tráfico de conversaciones simultáneo.
- [ ] **Etapa 4 — Implementar y verificar la versión con cola:** worker separado, concurrencia acotada, progreso, reintentos y recuperación.
- [ ] **Etapa 5 — Comparar y documentar:** repetir los escenarios equivalentes y justificar los resultados con evidencia.

El primer check corresponde a la etapa 1 real, no a redactar su plan.
Su detalle y condiciones de cierre están en el [plan de la etapa 1](block-7-stage-1-plan.md).

## Qué debe demostrar el trabajo

La recalificación es la carga pesada; la evaluación abarca todo el sistema:
conversaciones activas, trabajo masivo, API, worker, PostgreSQL y gateway de IA.
No basta con cronometrar la función de scoring ni con recibir un HTTP de aceptación.

- **Corrección:** entradas contabilizadas, versión de reglas consistente, resultados esperados y ausencia de efectos duplicados indebidos.
- **Experiencia del usuario:** latencias p50/p95/p99, errores y mensajes correctamente guardados durante el trabajo masivo.
- **Capacidad y recursos:** solicitudes/s, leads/s, memoria, CPU, retraso del event loop y esperas de base de datos.
- **Resiliencia:** progreso verificable, fallos clasificados y reintentos limitados sin perder trabajo ni permisos.

## Regla para cerrar cada etapa

1. Ejecutar únicamente el alcance autorizado y reunir su evidencia reproducible.
2. Verificar los criterios de salida; registrar límites y verificaciones pendientes.
3. Marcar la casilla de esa etapa sólo cuando sus criterios estén satisfechos.
4. Crear un commit convencional con implementación, pruebas y documentación de esa unidad; sin atribución de IA.
5. Informar el hash y el resultado antes de avanzar a la siguiente etapa.

No marcar una etapa por la existencia de un plan, por una ejecución parcial o por
un resultado esperado que todavía no se midió. Si queda un criterio obligatorio
pendiente, la casilla permanece abierta. No se autoriza automáticamente continuar,
subir la rama, crear un PR ni hacer merge.

## Evidencia y alcance actual

- Completado: generador determinista de 2.000 snapshots, manifiesto y protocolo ejecutable; seis pruebas nuevas y ocho existentes de scoring aprobadas.
- Pendiente de etapa 1: conexión y restauración comprobadas en PostgreSQL aislado; Docker no está disponible.
- Etapas 2–5: instrumentación, datos persistidos, carga, versiones de procesamiento y comparación sin ejecutar.
- No hubo llamadas pagas, escrituras en bases, resultados de rendimiento ni commit de cierre.
- Reversión de esta unidad: retirar generador, prueba específica y estos dos documentos; no cambia producción ni datos.

Las mediciones reales se incorporarán a [mediciones](mediciones.md) cuando existan.
Ese documento sigue pendiente y no constituye evidencia de una corrida.

## Próximo paso

Habilitar un destino PostgreSQL de prueba explícitamente aislado y verificar su
identidad, marca de propiedad y restauración. Sólo después cerrar la etapa 1.
