import json
from pathlib import Path
import unittest
from unittest.mock import patch
from uuid import UUID, uuid4

from django.test import RequestFactory, override_settings

from backend.app import app


class AppTests(unittest.TestCase):
    def request(self, path="/health", method="GET", **headers):
        captured = []
        headers.setdefault("HTTP_HOST", "localhost")
        request = RequestFactory().generic(method, f"{path}?token=private-query-marker", **headers)
        body = app(
            request.environ,
            lambda status, headers: captured.append((status, dict(headers))),
        )
        try:
            return *captured[0], b"".join(body)
        finally:
            body.close()

    def assert_error(self, response, expected_status, code):
        status, headers, body = response
        self.assertEqual(status, expected_status)
        request_id = headers["X-Request-Id"]
        self.assertEqual(str(UUID(request_id)), request_id)
        self.assertEqual(json.loads(body), {"error": {
            "code": code,
            "message": "No se pudo completar la solicitud.",
            "request_id": request_id,
        }})
        return request_id

    def test_health_is_a_non_cached_liveness_response(self):
        status, headers, body = self.request()
        self.assertEqual(status, "200 OK")
        self.assertEqual(json.loads(body), {"status": "ok"})
        self.assertEqual(headers["Cache-Control"], "no-store")

    def test_unknown_route_returns_json_without_reflecting_query(self):
        response = self.request("/private-path-marker", HTTP_X_REQUEST_ID="private-invalid-id")
        self.assert_error(response, "404 Not Found", "NOT_FOUND")

    def test_health_rejects_writes_with_allow_header(self):
        response = self.request(method="POST")
        self.assert_error(response, "405 Method Not Allowed", "METHOD_NOT_ALLOWED")
        self.assertEqual(response[1]["Allow"], "GET, HEAD")

    def test_head_has_get_headers_but_no_body(self):
        status, headers, body = self.request(method="HEAD")
        self.assertEqual(status, "200 OK")
        self.assertGreater(int(headers["Content-Length"]), 0)
        self.assertEqual(body, b"")

    @override_settings(AI_GATEWAY_PROVIDER="fake")
    def test_ready_loads_both_fake_responses(self):
        status, _, body = self.request("/ready")
        self.assertEqual(status, "200 OK")
        self.assertEqual(json.loads(body), {"status": "ok"})

    @override_settings(AI_GATEWAY_PROVIDER="fake")
    def test_ready_reports_fake_provider_failure_without_affecting_health(self):
        for error in (FileNotFoundError("private path"), ValueError("private content")):
            with self.subTest(error=type(error)):
                with patch("ai_gateway.views.fake_completion", side_effect=[{}, error]) as fake:
                    health_status, _, _ = self.request()
                    fake.assert_not_called()
                    response = self.request("/ready")
                    self.assertEqual(fake.call_count, 2)
                self.assertEqual(health_status, "200 OK")
                self.assert_error(response, "503 Service Unavailable", "SERVICE_UNAVAILABLE")

    @override_settings(AI_GATEWAY_PROVIDER="fake")
    def test_unexpected_failure_has_a_safe_correlated_response_and_json_logs(self):
        request_id = str(uuid4())
        with patch("ai_gateway.views.fake_completion", side_effect=RuntimeError("private-provider-detail")):
            with patch("builtins.print") as log:
                response = self.request("/ready", HTTP_AUTHORIZATION="Bearer private-service-token",
                                        HTTP_X_REQUEST_ID=request_id)
        self.assertEqual(self.assert_error(response, "500 Internal Server Error", "INTERNAL_ERROR"), request_id)
        records = [json.loads(call.args[0]) for call in log.call_args_list]
        self.assertEqual([record["event"] for record in records], ["http.error", "http.request"])
        for record in records:
            self.assertEqual(record["correlationId"], request_id)
            self.assertEqual(record["service"], "django")
            self.assertEqual(record["status"], 500)
        self.assertEqual(records[0]["code"], "INTERNAL_ERROR")
        self.assertNotIn("private-", json.dumps(records))

    def test_bad_host_has_a_safe_correlated_400(self):
        response = self.request(HTTP_HOST="private-unexpected-host.test")
        self.assert_error(response, "400 Bad Request", "INVALID_REQUEST")

    @override_settings(DEMO_ENABLED=True)
    def test_demo_returns_both_t4_examples(self):
        examples = Path(__file__).resolve().parents[2] / "contracts" / "examples" / "valid"
        for scenario, filename in (
            ("complete", "response-complete.json"),
            ("partial", "response-follow-up.json"),
        ):
            with self.subTest(scenario=scenario):
                status, headers, body = self.request(f"/demo/{scenario}")
                expected = json.loads((examples / filename).read_text(encoding="utf-8"))
                self.assertEqual(status, "200 OK")
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertEqual(json.loads(body), expected)

    @override_settings(DEMO_ENABLED=False)
    def test_demo_is_unavailable_outside_development(self):
        with patch("ai_gateway.views.fake_completion") as fake:
            for scenario in ("complete", "partial"):
                with self.subTest(scenario=scenario):
                    status, _, _ = self.request(f"/demo/{scenario}")
                    self.assertEqual(status, "404 Not Found")
            fake.assert_not_called()

    @override_settings(DEMO_ENABLED=True)
    def test_demo_rejects_writes(self):
        status, headers, _ = self.request("/demo/complete", method="POST")
        self.assertEqual(status, "405 Method Not Allowed")
        self.assertEqual(headers["Allow"], "GET, HEAD")
