"""Correlación y registro con metadatos permitidos de cada solicitud WSGI."""

from datetime import datetime, timezone
import json
from time import monotonic
from uuid import uuid4

from .preconditions import request_identifier


METHODS = {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"}


def observe_request(get_response):
    def middleware(request):
        started = monotonic()
        request.correlation_id = request_identifier(request) or str(uuid4())
        response = get_response(request)
        response["X-Request-Id"] = request.correlation_id

        def log(event, level, **fields):
            print(json.dumps({
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "service": "django",
                "correlationId": request.correlation_id,
                "method": request.method if request.method in METHODS else "OTHER",
                "status": response.status_code,
                "event": event,
                "level": level,
                **fields,
            }), flush=True)

        if response.status_code >= 400:
            server_error = response.status_code >= 500
            default_code = "INTERNAL_ERROR" if server_error else "INVALID_REQUEST"
            log("http.error", "error" if server_error else "warn",
                code=getattr(request, "error_code", default_code))
        log("http.request", "info", durationMs=round((monotonic() - started) * 1000))
        return response

    return middleware
