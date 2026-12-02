"""Vistas HTTP del gateway.

Cada vista es un adaptador fino: traduce HTTP a una entrada del caso de uso y
vuelve a traducir el resultado. Las precondiciones viven en
`http/preconditions` y el sobre de error en `http/errors`, para que acá no haya
ni reglas de negocio ni políticas de autenticación.
"""

from base64 import urlsafe_b64encode
from functools import partial
import json
from threading import BoundedSemaphore
from time import monotonic

from django.conf import settings
from django.http import Http404

from .http.errors import error_response, service_error_response, usage_headers
from .http.preconditions import RequestRejected, open_request
from .http.responses import json_response
from .infra.fake_provider import fake_completion
from .infra.gemini_provider import MODEL, gemini_completion
from .services.idempotency import DEFAULT_IDEMPOTENCY_STORE, hash_payload
from .services.structured_completions import CompletionFailure, ZERO_USAGE, complete, fake_provider


PROVIDER_SLOTS = BoundedSemaphore(settings.AI_GATEWAY_MAX_CONCURRENCY)
BATCH_SLOTS = BoundedSemaphore(max(0, settings.AI_GATEWAY_MAX_CONCURRENCY - 1))


def _completion_headers(usage, states, record):
    encoded = urlsafe_b64encode(json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode()).decode()
    return {**usage_headers(usage), "X-AI-Proposal": states, "X-AI-Proposal-Record": encoded.rstrip("=")}


def structured_completions(request):
    """POST /v1/structured-completions: valida el contrato T4 y delega el caso de uso."""
    # 1. Valida el pedido de Express antes de iniciar el caso de uso.
    try:
        gateway_request = open_request(request)
    except RequestRejected as rejected:
        return error_response(
            request, rejected.status, rejected.code, extra_headers={**(rejected.headers or {}), **usage_headers(ZERO_USAGE)},
        )

    payload_hash = hash_payload({
        "payload": gateway_request.payload, "input_token_limit": gateway_request.input_token_limit,
    })
    outcome, cached = DEFAULT_IDEMPOTENCY_STORE.begin(
        gateway_request.idempotency_key,
        payload_hash,
        timeout_seconds=gateway_request.deadline_at - monotonic(),
    )
    if outcome == "conflict":
        return error_response(request, 409, "IDEMPOTENCY_CONFLICT")
    if outcome == "timeout":
        return error_response(request, 504, "DEADLINE_EXCEEDED")
    if outcome == "saturated":
        return service_error_response(request, CompletionFailure("RATE_LIMITED", usage=ZERO_USAGE))

    if outcome == "replay":
        response, reported, proposal, record = cached
        return json_response(200, response, _completion_headers(reported, proposal, record))

    try:
        # 2. Elige Gemini o el proveedor simulado según la configuración.
        use_gemini = settings.AI_GATEWAY_PROVIDER == "gemini"
        if use_gemini and settings.GEMINI_API_KEY:
            provider = partial(
                gemini_completion, api_key=settings.GEMINI_API_KEY, input_token_limit=gateway_request.input_token_limit,
            )
        elif settings.AI_GATEWAY_PROVIDER == "fake":
            provider = fake_provider
        else:
            raise CompletionFailure("SERVICE_UNAVAILABLE", usage=ZERO_USAGE)
        # 3. Pasa el pedido al caso de uso y recibe la respuesta ya validada.
        batch = gateway_request.payload["lane"] == "batch"
        if batch and not BATCH_SLOTS.acquire(blocking=False):
            raise CompletionFailure("RATE_LIMITED", usage=ZERO_USAGE)
        try:
            if not PROVIDER_SLOTS.acquire(blocking=False):
                raise CompletionFailure("RATE_LIMITED", usage=ZERO_USAGE)
            try:
                response, reported, proposal, record = complete(
                    gateway_request.payload,
                    deadline_seconds=gateway_request.deadline_at - monotonic(),
                    provider=provider,
                    model=MODEL if use_gemini else "contract-example-not-a-provider",
                    retry_invalid=use_gemini,
                    input_token_limit=gateway_request.input_token_limit,
                )
            finally:
                PROVIDER_SLOTS.release()
        finally:
            if batch:
                BATCH_SLOTS.release()
        DEFAULT_IDEMPOTENCY_STORE.complete(
            gateway_request.idempotency_key, payload_hash, (response, reported, proposal, record)
        )
    except CompletionFailure as failure:
        DEFAULT_IDEMPOTENCY_STORE.release(gateway_request.idempotency_key)
        return service_error_response(request, failure)
    except Exception:
        DEFAULT_IDEMPOTENCY_STORE.release(gateway_request.idempotency_key)
        raise

    # 4. Envía a Express el JSON por HTTP con estado 200.
    return json_response(200, response, _completion_headers(reported, proposal, record))


def probe(request, *, check_provider=False):
    """GET /health y /ready: liveness y readiness sin exponer datos internos."""
    if request.method not in ("GET", "HEAD"):
        return error_response(request, 405, "METHOD_NOT_ALLOWED", extra_headers={"Allow": "GET, HEAD"})

    head = request.method == "HEAD"
    # /ready no genera texto ni consume cuota de Gemini.
    if check_provider:
        try:
            if settings.AI_GATEWAY_PROVIDER == "fake":
                fake_completion()
                fake_completion(partial=True)
            elif settings.AI_GATEWAY_PROVIDER != "gemini" or not settings.GEMINI_API_KEY:
                return error_response(request, 503, "SERVICE_UNAVAILABLE")
        except (OSError, ValueError):
            return error_response(request, 503, "SERVICE_UNAVAILABLE")

    return json_response(200, {"status": "ok"}, head=head)


def demo(request, *, partial):
    """Muestra los ejemplos T4 en desarrollo; fuera de ahí se comporta como 404."""
    # Fuera de desarrollo, se responde igual que si la ruta no existiera.
    if not settings.DEMO_ENABLED:
        raise Http404

    # GET devuelve el JSON y HEAD devuelve solo los encabezados.
    if request.method not in ("GET", "HEAD"):
        return error_response(request, 405, "METHOD_NOT_ALLOWED", extra_headers={"Allow": "GET, HEAD"})

    # El adaptador carga el ejemplo T4 y json_response lo envía con estado 200.
    return json_response(200, fake_completion(partial=partial), head=request.method == "HEAD")
