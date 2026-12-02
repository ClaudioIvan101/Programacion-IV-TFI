"""Ejecuta únicamente el servidor de desarrollo local."""

import json
import os
import signal
import sys
from threading import Event, Thread, Timer
from socketserver import ThreadingMixIn
from wsgiref.simple_server import WSGIServer, make_server

from .app import app
from .config import load_settings
from .request_handler import PrivateRequestHandler


class ThreadedWSGIServer(ThreadingMixIn, WSGIServer):
    daemon_threads = False


def create_server(environ):
    host, port = load_settings(environ)
    return make_server(host, port, app, server_class=ThreadedWSGIServer, handler_class=PrivateRequestHandler)


def main():
    try:
        server = create_server(os.environ)
    except (ValueError, OSError):
        # Evita mostrar rutas internas o valores de configuración en fallos esperados.
        print("Unable to start development server; check HOST and PORT.", file=sys.stderr)
        return 1
    stopping = Event()

    def shutdown_timeout():
        print(json.dumps({"event": "gateway.shutdown_timeout"}), file=sys.stderr, flush=True)
        os._exit(1)

    deadline = Timer(17, shutdown_timeout)
    deadline.daemon = True

    def request_shutdown(_signum, _frame):
        if stopping.is_set():
            return
        stopping.set()
        deadline.start()
        # shutdown() waits for serve_forever(), so call it off the signal handler's thread.
        Thread(target=server.shutdown, daemon=True).start()

    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, request_shutdown)
    with server:
        print(f"Development server listening on port {server.server_port}", flush=True)
        server.serve_forever()
    deadline.cancel()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
