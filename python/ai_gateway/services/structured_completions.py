"""Ejecuta un turno de IA con plazo, validación y contabilidad de intentos."""

from math import isfinite
from time import monotonic

from ..infra.fake_provider import fake_completion
from ..validators.t4 import RESPONSE_VALIDATOR
from .conversation_policy import declared_facts, project_response, proposal_record, proposal_summary


ZERO_USAGE = {"input_tokens": 0, "output_tokens": 0}


class InputBudgetExceeded(Exception):
    """El adaptador comprobó el presupuesto antes de despachar al proveedor."""


class CompletionFailure(Exception):
    def __init__(self, code, *, usage=None):
        super().__init__(code)
        self.code = code
        self.usage = usage


def fake_provider(payload, *, timeout, retry):
    context = payload["context"]
    partial = not (
        all(value is not None for value in context.values())
        and all(value is not None for value in context["contacto"].values())
        and context["presupuesto"]["moneda"] is not None
    )
    response = fake_completion(partial=partial)
    if _valid_response(response):
        return {**response, "data": project_response(payload, declared_facts(payload))}
    return response


def complete(payload, *, deadline_seconds, provider, model, retry_invalid=False, input_token_limit=None):
    """Devuelve T4, el uso medido y una descripción sin valores de la propuesta."""
    started = monotonic()
    usage = ZERO_USAGE.copy()
    measured = True

    def failure(code):
        return CompletionFailure(code, usage=usage if measured else None)

    for attempt in range(2 if retry_invalid else 1):
        remaining = deadline_seconds - (monotonic() - started)
        if remaining <= 0:
            raise failure("DEADLINE_EXCEEDED")
        try:
            response = provider(payload, timeout=remaining, retry=bool(attempt))
        except CompletionFailure:
            raise
        except InputBudgetExceeded:
            raise failure("RATE_LIMITED") from None
        except (TimeoutError, OSError) as error:
            code = "DEADLINE_EXCEEDED" if isinstance(error, TimeoutError) else "SERVICE_UNAVAILABLE"
            raise CompletionFailure(code) from None
        except ValueError:
            measured = False
            continue
        except Exception:
            raise CompletionFailure("INTERNAL_ERROR") from None

        attempt_usage = response.get("usage") if isinstance(response, dict) else None
        if isinstance(attempt_usage, dict) and all(
            type(attempt_usage.get(key)) is int and attempt_usage[key] >= 0 for key in usage
        ):
            if input_token_limit is not None and (
                attempt_usage["input_tokens"] > input_token_limit
                or attempt_usage["output_tokens"] > payload["max_tokens"]
            ):
                # Mantener la reserva ante telemetría fuera del presupuesto y frenar el reintento.
                raise CompletionFailure("INVALID_PROVIDER_RESPONSE")
            for key in usage:
                usage[key] += attempt_usage[key]
        else:
            measured = False

        if _valid_response(response):
            elapsed = monotonic() - started
            if elapsed > deadline_seconds:
                raise failure("DEADLINE_EXCEEDED")
            proposal = response["data"]["extracted_data"]
            projected = project_response(payload, proposal)
            result = {
                "data": projected,
                "usage": usage,
                "model": model,
                "latency_ms": int(elapsed * 1000),
            }
            if not RESPONSE_VALIDATOR.is_valid(result):
                raise failure("INTERNAL_ERROR")
            return (result, usage if measured else None,
                    proposal_summary(proposal, projected["extracted_data"]), proposal_record(proposal))

    if monotonic() - started > deadline_seconds:
        raise failure("DEADLINE_EXCEEDED")
    raise failure("INVALID_PROVIDER_RESPONSE")


def _valid_response(response):
    if not RESPONSE_VALIDATOR.is_valid(response):
        return False
    data = response["data"]
    budget = data["extracted_data"]["presupuesto"]
    if data["next_question_key"] is not None and data["next_question_key"] not in data["missing_fields"]:
        return False
    return budget is None or (
        isfinite(budget["monto"]) and (budget["moneda"] is not None or "presupuesto" in data["missing_fields"])
    )
