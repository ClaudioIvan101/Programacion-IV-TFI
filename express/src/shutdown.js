// Mantiene el plazo activo hasta que se cierren tanto HTTP como PostgreSQL.
export function createShutdown({ server, closePool, timeoutMs = 10_000, exit = (code) => process.exit(code), log = console.error }) {
  let started = false;
  return function shutdown() {
    if (started) return;
    started = true;
    // Una conexión activa puede quedar inactiva después de iniciar close().
    // Se cierran conexiones ociosas sin interrumpir solicitudes en curso.
    const idleReaper = setInterval(() => server.closeIdleConnections?.(), 100);
    const timer = setTimeout(() => {
      log('Se alcanzó el tiempo máximo de apagado ordenado.');
      clearInterval(idleReaper);
      server.closeAllConnections?.();
      exit(1);
    }, timeoutMs);
    server.close(async (error) => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') {
        log('No se pudo cerrar el servidor HTTP.');
        process.exitCode = 1;
      }
      try {
        await closePool();
      } catch {
        log('No se pudo cerrar el pool de PostgreSQL.');
        process.exitCode = 1;
      } finally {
        clearInterval(idleReaper);
        clearTimeout(timer);
      }
    });
  };
}
