"""Almacén en memoria seguro para hilos de claves `Idempotency-Key`.

Evita invocar nuevamente al proveedor LLM cuando Express reintenta una misma
solicitud tras un corte de red o cuando dos llamadas idénticas concurren.
"""

from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass, field
import hashlib
import json
import threading
from time import monotonic


def hash_payload(payload):
    """Genera un resumen SHA-256 determinista del cuerpo T4 validado."""
    canonical = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass
class _Entry:
    payload_hash: str
    status: str = "in_progress"
    response: dict | None = None
    event: threading.Event = field(default_factory=threading.Event)


class IdempotencyStore:
    """Almacén acotado con exclusión por clave y espera para solicitudes en curso."""

    def __init__(self, *, max_entries=2048):
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._entries: OrderedDict[str, _Entry] = OrderedDict()

    def begin(self, key, payload_hash, *, timeout_seconds):
        """Adquiere la clave o devuelve un resultado guardado/conflicto."""
        expires_at = monotonic() + timeout_seconds
        while True:
            with self._lock:
                if monotonic() >= expires_at:
                    return "timeout", None
                existing = self._entries.get(key)
                if existing is None:
                    if len(self._entries) >= self._max_entries:
                        oldest = next((stored_key for stored_key, entry in self._entries.items()
                                       if entry.status == "completed"), None)
                        if oldest is None:
                            return "saturated", None
                        del self._entries[oldest]
                    self._entries[key] = _Entry(payload_hash=payload_hash)
                    return "acquired", None

                if existing.payload_hash != payload_hash:
                    return "conflict", None

                if existing.status == "completed":
                    self._entries.move_to_end(key)
                    return "replay", deepcopy(existing.response)

                wait_event = existing.event

            if not wait_event.wait(timeout=max(expires_at - monotonic(), 0.0)):
                return "timeout", None

    def complete(self, key, payload_hash, response):
        """Guarda la respuesta validada para futuras repeticiones."""
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None and entry.payload_hash == payload_hash:
                entry.status = "completed"
                entry.response = deepcopy(response)
                self._entries.move_to_end(key)
                entry.event.set()

    def release(self, key):
        """Libera la clave si la invocación falló sin respuesta definitiva."""
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None and entry.status == "in_progress":
                self._entries.pop(key, None)
                entry.event.set()

    def clear(self):
        """Limpia todas las entradas almacenadas (útil para aislar pruebas)."""
        with self._lock:
            for entry in self._entries.values():
                entry.event.set()
            self._entries.clear()


DEFAULT_IDEMPOTENCY_STORE = IdempotencyStore()
