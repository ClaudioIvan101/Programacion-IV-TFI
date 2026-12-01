"""Pruebas de requisitos de idempotencia en el AI Gateway (Sección 3.2 y 4.6)."""

import json
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from django.test import Client, SimpleTestCase, override_settings

from ai_gateway.infra.service_jwt import load_service_jwt_verifier
from ai_gateway.services.idempotency import DEFAULT_IDEMPOTENCY_STORE
from backend.app import app  # noqa: F401


EXAMPLES = Path(__file__).resolve().parents[2] / "contracts" / "examples" / "valid"
URL = "/v1/structured-completions"
REQUEST_ID = "8e76b390-b948-4a72-9db7-82af3325c910"


@override_settings(AI_GATEWAY_PROVIDER="fake")
class IdempotencyRequirementTests(SimpleTestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.directory = tempfile.TemporaryDirectory()
        cls.public_file = Path(cls.directory.name) / "service-public.pem"
        cls.public_file.write_bytes(
            cls.private_key.public_key().public_bytes(
                serialization.Encoding.PEM,
                serialization.PublicFormat.SubjectPublicKeyInfo,
            )
        )
        cls.enterClassContext(
            override_settings(SERVICE_JWT_PUBLIC_KEY_FILE=str(cls.public_file))
        )
        load_service_jwt_verifier.cache_clear()

    @classmethod
    def tearDownClass(cls):
        DEFAULT_IDEMPOTENCY_STORE.clear()
        load_service_jwt_verifier.cache_clear()
        cls.directory.cleanup()
        super().tearDownClass()

    def setUp(self):
        super().setUp()
        DEFAULT_IDEMPOTENCY_STORE.clear()

    def _headers(self, key):
        now = int(time.time())
        token = jwt.encode(
            {
                "iss": "core-api",
                "aud": "ai-gateway",
                "sub": "core-api",
                "scope": "ai:structured-completions",
                "iat": now,
                "nbf": now,
                "exp": now + 60,
            },
            self.private_key,
            algorithm="RS256",
            headers={"typ": "JWT"},
        )
        deadline = (datetime.now(timezone.utc) + timedelta(seconds=10)).isoformat().replace("+00:00", "Z")
        return {
            "Authorization": f"Bearer {token}",
            "X-Request-Id": REQUEST_ID,
            "Idempotency-Key": key,
            "X-Deadline": deadline,
        }

    def test_same_idempotency_key_does_not_reinvoke_provider(self):
        body = json.loads((EXAMPLES / "request-partial.json").read_text(encoding="utf-8"))
        canned = json.loads((EXAMPLES / "response-follow-up.json").read_text(encoding="utf-8"))
        headers = self._headers("reintento-gateway-001")
        calls = 0

        def fake_call(payload, *, timeout, retry):
            nonlocal calls
            calls += 1
            return canned

        with patch("ai_gateway.views.fake_provider", side_effect=fake_call):
            r1 = Client().generic("POST", URL, data=json.dumps(body).encode("utf-8"), content_type="application/json", headers=headers, HTTP_HOST="ai-gateway")
            r2 = Client().generic("POST", URL, data=json.dumps(body).encode("utf-8"), content_type="application/json", headers=headers, HTTP_HOST="ai-gateway")

        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r1.json(), r2.json())
        self.assertEqual(calls, 1, "Con la misma Idempotency-Key no se debe volver a llamar al proveedor LLM")

    def test_different_payload_with_same_key_returns_conflict(self):
        body1 = json.loads((EXAMPLES / "request-partial.json").read_text(encoding="utf-8"))
        body2 = json.loads((EXAMPLES / "request-complete.json").read_text(encoding="utf-8"))
        headers = self._headers("reintento-conflicto-001")

        r1 = Client().generic("POST", URL, data=json.dumps(body1).encode("utf-8"), content_type="application/json", headers=headers, HTTP_HOST="ai-gateway")
        r2 = Client().generic("POST", URL, data=json.dumps(body2).encode("utf-8"), content_type="application/json", headers=headers, HTTP_HOST="ai-gateway")

        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r2.status_code, 409)
        self.assertEqual(r2.json()["error"]["code"], "IDEMPOTENCY_CONFLICT")

    def test_provider_failure_releases_key_for_retry(self):
        body = json.loads((EXAMPLES / "request-partial.json").read_text(encoding="utf-8"))
        canned = json.loads((EXAMPLES / "response-follow-up.json").read_text(encoding="utf-8"))
        headers = self._headers("reintento-tras-fallo-001")

        with patch("ai_gateway.views.fake_provider", side_effect=[OSError("provider down"), canned]):
            r1 = Client().generic("POST", URL, data=json.dumps(body).encode("utf-8"), content_type="application/json", headers=headers, HTTP_HOST="ai-gateway")
            r2 = Client().generic("POST", URL, data=json.dumps(body).encode("utf-8"), content_type="application/json", headers=headers, HTTP_HOST="ai-gateway")

        self.assertEqual(r1.status_code, 503)
        self.assertEqual(r2.status_code, 200)
