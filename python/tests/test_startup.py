import os
import signal
import socket
import subprocess
import sys
import unittest
from pathlib import Path

from backend.__main__ import create_server
from backend.request_handler import PrivateRequestHandler


class StartupTests(unittest.TestCase):
    def run_backend(self, port, **overrides):
        return subprocess.run(
            [sys.executable, "-m", "backend"],
            cwd=Path(__file__).resolve().parents[1],
            env={**os.environ, "HOST": "127.0.0.1", "PORT": str(port), **overrides},
            capture_output=True,
            text=True,
            # Dejamos margen para el arranque en frío del intérprete y Django en Windows.
            timeout=30,
        )

    def assert_safe_failure(self, result):
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr, "Unable to start development server; check HOST and PORT.\n")

    def test_invalid_settings_fail_without_a_traceback(self):
        self.assert_safe_failure(self.run_backend("not-a-port"))

    def test_invalid_provider_configuration_identifies_variable(self):
        result = self.run_backend(0, AI_GATEWAY_PROVIDER="invalid")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("AI_GATEWAY_PROVIDER", result.stderr)

    @unittest.skipUnless(os.name == "posix", "Windows terminate() no entrega SIGTERM al intérprete")
    def test_sigterm_stops_gateway_cleanly(self):
        with subprocess.Popen(
            [sys.executable, "-m", "backend"],
            cwd=Path(__file__).resolve().parents[1],
            env={**os.environ, "HOST": "127.0.0.1", "PORT": "0", "AI_GATEWAY_PROVIDER": "fake"},
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        ) as server:
            try:
                self.assertIn("listening on port", server.stdout.readline())
                server.send_signal(signal.SIGTERM)
                self.assertEqual(server.wait(timeout=5), 0)
            finally:
                if server.poll() is None:
                    server.kill()

    def test_occupied_port_fails_without_a_traceback(self):
        with socket.create_server(("127.0.0.1", 0)) as blocker:
            self.assert_safe_failure(self.run_backend(blocker.getsockname()[1]))

    def test_server_uses_the_private_request_handler(self):
        with create_server({"PORT": "0"}) as server:
            self.assertIs(server.RequestHandlerClass, PrivateRequestHandler)
