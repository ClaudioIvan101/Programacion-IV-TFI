"""Configuración del gateway Django para desarrollo local y Compose."""

import os
from secrets import token_urlsafe


SECRET_KEY = token_urlsafe(50)
ALLOWED_HOSTS = ["127.0.0.1", "localhost", "[::1]", "ai-gateway"]
ROOT_URLCONF = "backend.urls"
INSTALLED_APPS = ["ai_gateway.apps.AiGatewayConfig"]
MIDDLEWARE = [
    "ai_gateway.http.observability.observe_request",
    "django.middleware.common.CommonMiddleware",
]
# El middleware ya registra los fallos HTTP. Los registros de Django pueden incluir
# rutas, encabezados inválidos o el stack original de la excepción.
LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "handlers": {"discard": {"class": "logging.NullHandler"}},
    "loggers": {
        "django": {"handlers": ["discard"], "propagate": False},
        "django.server": {"handlers": ["discard"], "propagate": False},
    },
}
APPEND_SLASH = False
GATEWAY_ENV = os.environ.get("AI_GATEWAY_ENV", "production")
if GATEWAY_ENV not in {"development", "production", "test"}:
    raise ValueError("AI_GATEWAY_ENV debe ser development, production o test.")
DEMO_ENABLED = GATEWAY_ENV == "development"
try:
    AI_GATEWAY_MAX_CONCURRENCY = int(os.environ.get("AI_GATEWAY_MAX_CONCURRENCY", "4"))
    if not 1 <= AI_GATEWAY_MAX_CONCURRENCY <= 64:
        raise ValueError
except ValueError:
    raise ValueError("AI_GATEWAY_MAX_CONCURRENCY debe ser un entero entre 1 y 64.") from None
AI_GATEWAY_PROVIDER = os.environ.get("AI_GATEWAY_PROVIDER", "fake")
if AI_GATEWAY_PROVIDER not in {"fake", "gemini"}:
    raise ValueError("AI_GATEWAY_PROVIDER debe ser fake o gemini.")
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
if AI_GATEWAY_PROVIDER == "gemini" and not GEMINI_API_KEY:
    raise ValueError("GEMINI_API_KEY es obligatoria con AI_GATEWAY_PROVIDER=gemini.")
# Ruta al archivo PEM público que Django usa para verificar los tokens de Express.
SERVICE_JWT_PUBLIC_KEY_FILE = os.environ.get("AI_GATEWAY_SERVICE_JWT_PUBLIC_KEY_FILE")
