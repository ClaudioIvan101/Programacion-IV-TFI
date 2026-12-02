"""Isolated benchmark entrypoint: real Django/JWT/T4, controlled 100 ms provider."""

import json
import os
from pathlib import Path
import sys
from time import sleep
from socketserver import ThreadingMixIn
from wsgiref.simple_server import WSGIServer, WSGIRequestHandler, make_server


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    os.environ["DJANGO_SETTINGS_MODULE"] = "backend.settings"
    os.environ["AI_GATEWAY_PROVIDER"] = "fake"
    os.environ.pop("GEMINI_API_KEY", None)
    import django
    django.setup()
    from ai_gateway import views
    from django.core.wsgi import get_wsgi_application

    original = views.fake_provider

    def controlled(payload, *, timeout, retry):
        latency = 0.05 if payload['lane'] == 'batch' else 0.1
        if timeout <= latency:
            raise TimeoutError()
        sleep(latency)
        return original(payload, timeout=timeout - latency, retry=retry)

    views.fake_provider = controlled

    class LocalServer(ThreadingMixIn, WSGIServer):
        daemon_threads = True

    class QuietHandler(WSGIRequestHandler):
        def log_message(self, format, *args):
            pass

    with make_server("127.0.0.1", 0, get_wsgi_application(), LocalServer, QuietHandler) as server:
        print(json.dumps({"port": server.server_port}), flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
