"""Proyecta propuestas T4 a datos declarados y texto controlado por el servidor."""

import re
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
OPERATION_VERBS = {"comprar": "compra", "vender": "venta", "alquilar": "alquiler"}
CURRENCIES = {"ars": "ARS", "usd": "USD", "dólares": "USD", "pesos argentinos": "ARS"}
CURRENCY_PATTERN = "|".join(CURRENCIES)
TERM_PATTERN = "|".join(TERMS)
NATURAL_OPERATION = re.compile(
    r"(?:quiero|necesito|busco) (comprar|vender|alquilar)"
    r"(?: (?:un|una|mi) (?:casa|vivienda|departamento|terreno|inmueble|propiedad))?"
)
NATURAL_BUDGET = re.compile(r"(?:mi presupuesto es(?: de)?|tengo un presupuesto de) (.+)")
NATURAL_CURRENCY = re.compile(rf"(?:(?:en|son) )?({CURRENCY_PATTERN})")
NATURAL_TERM = re.compile(rf"(?:(?:lo necesito|me gustaría mudarme) )?({TERM_PATTERN})")
NATURAL_AMOUNT = re.compile(
    rf"([0-9]+(?:\.[0-9]{{3}})*(?:,[0-9]{{1,2}})?|[0-9]+\.[0-9]{{1,2}})"
    rf"( mil)?(?: ({CURRENCY_PATTERN}))?"
)
SENTENCE = re.compile(r"(.*?)([.!?;]+(?=\s|$)|$)")
AMOUNT = re.compile(rf"([0-9]{{1,16}}(?:\.[0-9]{{1,15}})?)( mil)?(?: ({CURRENCY_PATTERN}))?")
QUESTIONS = {
    "necesidades": "¿Querés comprar, vender o alquilar? También podés pedir asesoramiento inmobiliario.",
    "presupuesto": "¿Con qué presupuesto contás? Incluí el monto y la moneda.",
    "urgencia": "¿Para cuándo lo necesitás? Por ejemplo, este mes.",
    "contacto": "Completá o actualizá tus datos de contacto en el formulario.",
}
CURRENCY_QUESTION = "¿Tu presupuesto está en pesos argentinos o en dólares?"
ACKNOWLEDGMENT = "Registré tus datos declarados para revisión comercial."
SAFE_SUMMARY = "Los datos declarados quedan sujetos a revisión comercial."


def _normalized(value):
    return " ".join(normalize("NFKC", value).casefold().split())


def latest_lead_message(payload):
    return next((message["content"] for message in reversed(payload["messages"]) if message["role"] == "lead"), "")


def _declarations(payload):
    values = {}
    for line in latest_lead_message(payload).splitlines():
        line = _normalized(line)
        label, separator, value = line.partition(":")
        label = label.strip()
        if separator and label in ("operación", "presupuesto", "moneda", "plazo"):
            if value.strip():
                values.setdefault(label, set()).add(value.strip())
            continue
        for sentence, punctuation in SENTENCE.findall(line):
            sentence = sentence.strip()
            if "?" in punctuation:
                continue
            operation = NATURAL_OPERATION.fullmatch(sentence)
            if operation:
                values.setdefault("operación", set()).add(OPERATION_VERBS[operation[1]])
                continue
            for field, pattern in (
                ("presupuesto", NATURAL_BUDGET),
                ("moneda", NATURAL_CURRENCY),
                ("plazo", NATURAL_TERM),
            ):
                match = pattern.fullmatch(sentence)
                if match:
                    value = match[1]
                    if field == "presupuesto":
                        amount = NATURAL_AMOUNT.fullmatch(value)
                        if amount:
                            number, thousands, currency = amount.groups()
                            if "," in number or re.search(r"\.[0-9]{3}$", number):
                                number = number.replace(".", "").replace(",", ".")
                            value = number + (thousands or "") + (" " + currency if currency else "")
                    values.setdefault(field, set()).add(value)
                    break
    return values


def _one(values, field):
    candidates = values.get(field, set())
    return next(iter(candidates)) if len(candidates) == 1 else None


def _declared_budget(declarations, previous):
    budget = _one(declarations, "presupuesto")
    clarification = CURRENCIES.get(_one(declarations, "moneda"))
    if "moneda" in declarations and clarification is None:
        return None
    if "presupuesto" not in declarations:
        if previous is not None and clarification:
            return {"monto": previous["monto"], "moneda": clarification}
        return None
    match = AMOUNT.fullmatch(budget or "")
    if match is None:
        return None
    raw_amount, thousands, explicit_currency = match.groups()
    if len(raw_amount.replace(".", "")) > 16:
        return None
    currency = CURRENCIES.get(explicit_currency)
    if currency and clarification not in (None, currency):
        return None
    amount = Decimal(raw_amount) * (1000 if thousands else 1)
    if not 0 <= amount <= 1_000_000_000_000:
        return None
    return {"monto": float(amount), "moneda": currency or clarification}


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
    declared_budget = declared["presupuesto"]
    previous_budget = previous["presupuesto"]
    # Una declaración explícita permite guardar el monto pendiente y resolver su moneda sin depender del modelo.
    resolving_currency = declared_budget is not None and (
        declared_budget["moneda"] is None
        or (previous_budget is not None and previous_budget["moneda"] is None
            and declared_budget["monto"] == previous_budget["monto"])
    )
    extracted = {
        "contacto": None,
        "presupuesto": declared_budget if resolving_currency or proposal["presupuesto"] == declared_budget else None,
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


def proposal_record(proposal):
    """Conserva hechos comerciales acotados y marca los demás valores sensibles."""
    return {
        "contacto": None if proposal["contacto"] is None else "redacted",
        "necesidades": _audit_catalog_value(proposal["necesidades"], OPERATIONS),
        "presupuesto": proposal["presupuesto"],
        "urgencia": _audit_catalog_value(proposal["urgencia"], TERMS),
    }


def _audit_catalog_value(value, catalog):
    return None if value is None else catalog.get(_normalized(value), "redacted")


def proposal_summary(proposal, accepted):
    """Estados en orden T4 para auditoría interna, sin copiar ningún valor del modelo."""
    states = []
    for field in ("contacto", "necesidades", "presupuesto", "urgencia"):
        value = proposal[field]
        safe_value = accepted[field]
        if isinstance(value, str) and safe_value is not None:
            value, safe_value = _normalized(value), _normalized(safe_value)
        states.append("omitted" if value is None else "matched" if value == safe_value else "redacted")
    return ",".join(states)
