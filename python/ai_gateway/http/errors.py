"""Sobres de error públicos del gateway, sin detalles internos."""

from .responses import json_response


MESSAGE = "No se pudo completar la solicitud."

SERVICE_ERRORS = {
    "RATE_LIMITED": (429, {"Retry-After": "1"}),
    "SERVICE_UNAVAILABLE": (503, {"Retry-After": "1"}),
    "INVALID_PROVIDER_RESPONSE": (502, None),
    "INTERNAL_ERROR": (500, None),
    "DEADLINE_EXCEEDED": (504, None),
}


def error_response(request, status, code, *, extra_headers=None):
    request.error_code = code
    return json_response(
        status,
        {"error": {"code": code, "message": MESSAGE, "request_id": request.correlation_id}},
        extra_headers,
        head=request.method == "HEAD",
    )


def usage_headers(usage):
    if usage is None:
        return {}
    return {"X-AI-Usage": f'{usage["input_tokens"]},{usage["output_tokens"]}'}


def service_error_response(request, failure):
    status, headers = SERVICE_ERRORS[failure.code]
    return error_response(request, status, failure.code, extra_headers={**(headers or {}), **usage_headers(failure.usage)})


def bad_request(request, exception):
    return error_response(request, 400, "INVALID_REQUEST")


def forbidden(request, exception):
    return error_response(request, 403, "FORBIDDEN")


def not_found(request, exception):
    return error_response(request, 404, "NOT_FOUND")


def internal_error(request):
    return error_response(request, 500, "INTERNAL_ERROR")
