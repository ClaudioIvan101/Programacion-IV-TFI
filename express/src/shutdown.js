// Mantiene el plazo activo hasta que se cierren tanto HTTP como PostgreSQL.
export function createShutdown({ server, closePool, timeoutMs = 10_000, exit = (code) => process.exit(code), log = console.error }) {
  let started = false;
  return function shutdown() {
    if (started) return;
    started = true;
    const timer = setTimeout(() => {
      log('Se alcanzó el tiempo máximo de apagado ordenado.');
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
        clearTimeout(timer);
      }
    });
  };
}
