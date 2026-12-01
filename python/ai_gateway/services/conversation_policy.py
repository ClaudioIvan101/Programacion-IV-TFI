"""Proyecta propuestas T4 a datos declarados y texto controlado por el servidor."""

from decimal import Decimal
from unicodedata import normalize


OPERATIONS = {
    "compra": "Compra",
    "venta": "Venta",
    "alquiler": "Alquiler",
    "asesoramiento inmobiliario": "Asesoramiento inmobiliario",
}
TERMS = {
    "hoy": "Hoy",
    "esta semana": "Esta semana",
    "este mes": "Este mes",
    "próximo mes": "Próximo mes",
    "sin urgencia": "Sin urgencia",
}
QUESTIONS = {
    "necesidades": "Indicá la operación en una línea: Operación: compra, venta, alquiler o asesoramiento inmobiliario.",
    "presupuesto": "Indicá el monto y la moneda en una línea. Por ejemplo: Presupuesto: 80000 USD.",
    "urgencia": "Indicá el plazo en una línea. Por ejemplo: Plazo: este mes.",
    "contacto": "Completá o actualizá tus datos de contacto en el formulario.",
}
CURRENCY_QUESTION = "Indicá la moneda en una línea: Moneda: ARS o Moneda: USD."
ACKNOWLEDGMENT = "Registré tus datos declarados para revisión comercial."
SAFE_SUMMARY = "Los datos declarados quedan sujetos a revisión comercial."


def _normalized(value):
    return " ".join(normalize("NFKC", value).casefold().split())


def latest_lead_message(payload):
    return next((message["content"] for message in reversed(payload["messages"]) if message["role"] == "lead"), "")


def _declarations(payload):
    values = {}
    for line in latest_lead_message(payload).splitlines():
        label, separator, value = _normalized(line).partition(":")
        if separator and label.strip() in ("operación", "presupuesto", "moneda", "plazo") and value.strip():
            values.setdefault(label.strip(), set()).add(value.strip())
    return values


def _one(values, field):
    candidates = values.get(field, set())
    return next(iter(candidates)) if len(candidates) == 1 else None


def _declared_budget(declarations, previous):
    budget = _one(declarations, "presupuesto")
    clarification = _one(declarations, "moneda")
    currencies = {"ars": "ARS", "usd": "USD"}
    if "moneda" in declarations and clarification not in currencies:
        return None
    if "presupuesto" not in declarations:
        if previous is not None and clarification in currencies:
            return {"monto": previous["monto"], "moneda": currencies[clarification]}
        return None
    if budget is None:
        return None

    amount, _, currency = budget.partition(" ")
    digits = amount.replace(".", "", 1)
    if not digits.isascii() or not digits.isdecimal() or len(digits) > 16:
        return None
    if currency and (currency not in currencies or clarification not in (None, currency)):
        return None
    amount = Decimal(amount)
    if not 0 <= amount <= 1_000_000_000_000:
        return None
    return {"monto": float(amount), "moneda": currencies.get(currency or clarification)}


def declared_facts(payload):
    declarations = _declarations(payload)
    return {
        "contacto": None,
        "necesidades": OPERATIONS.get(_one(declarations, "operación")),
        "presupuesto": _declared_budget(declarations, payload["context"]["presupuesto"]),
        "urgencia": TERMS.get(_one(declarations, "plazo")),
    }


def provider_input(payload):
    """Envía solo el último mensaje y los hechos acotados que sirven al proveedor."""
    context = payload["context"]
    message = latest_lead_message(payload)
    return {
        "messages": [{"role": "lead", "content": message}] if message else [],
        "context": {
            "contacto": None,
            "necesidades": context["necesidades"] if context["necesidades"] in OPERATIONS.values() else None,
            "presupuesto": context["presupuesto"],
            "urgencia": context["urgencia"] if context["urgencia"] in TERMS.values() else None,
        },
    }


def project_response(payload, proposal):
    """La salida se construye sin propagar frases ni hechos arbitrarios del modelo."""
    previous = payload["context"]
    declared = declared_facts(payload)
    extracted = {
        "contacto": None,
        "presupuesto": declared["presupuesto"] if proposal["presupuesto"] == declared["presupuesto"] else None,
    }
    for field in ("necesidades", "urgencia"):
        candidate = proposal[field]
        value = declared[field]
        extracted[field] = value if candidate is not None and value is not None and _normalized(candidate) == _normalized(value) else None
    budget = extracted["presupuesto"] or previous["presupuesto"]
    if budget is not None and previous["presupuesto"] is not None and budget["monto"] == previous["presupuesto"]["monto"]:
        budget = {**budget, "moneda": budget["moneda"] or previous["presupuesto"]["moneda"]}
        if extracted["presupuesto"] is not None:
            extracted["presupuesto"] = budget
    currency_missing = budget is not None and budget["moneda"] is None
    contact = previous["contacto"] or {}
    known = {
        "necesidades": extracted["necesidades"] or previous["necesidades"],
        "presupuesto": budget is not None and not currency_missing,
        "urgencia": extracted["urgencia"] or previous["urgencia"],
        "contacto": contact.get("email") or contact.get("telefono"),
    }
    missing = [field for field, value in known.items() if not value]
    question = "presupuesto" if currency_missing else next(iter(missing), None)
    message = CURRENCY_QUESTION if currency_missing else QUESTIONS.get(question, ACKNOWLEDGMENT)
    return {
        "assistant_message": message,
        "extracted_data": extracted,
        "summary": SAFE_SUMMARY,
        "next_question_key": question,
        "missing_fields": missing,
    }
