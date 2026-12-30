"""Server API + persistence tests. Zero dependencies (stdlib unittest).

Run from the project root:
    python -m unittest discover -s tests -p "test_*.py" -v

Boots a real server on a throwaway port + temp data dir, hits it over HTTP.
Gemini endpoints are NOT exercised (no quota burn / no network) — they're only
checked for graceful "key missing" behaviour.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from collections import deque
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.join(ROOT, "server.py")
SAMPLE = os.path.join(ROOT, "samples", "demo-finances.json")


def _free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def _req(method, url, body=None, headers=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = dict(headers or {})
    if data:
        headers.setdefault("Content-Type", "application/json")
    r = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8"))


def _data_etag(url):
    """Read the current optimistic-concurrency token without exposing the body."""
    with urllib.request.urlopen(url, timeout=10) as response:
        etag = response.headers.get("ETag")
        response.read()  # drain the response before closing the socket
        return etag


def _put_data(url, body, etag=None):
    """Normal whole-document client save with a current revision token."""
    return _req("PUT", url, body, headers={"If-Match": etag or _data_etag(url)})


def _raw(method, url, body=None, ctype="application/octet-stream", headers=None):
    """Request returning (status, raw_bytes, content_type) — for non-JSON responses."""
    request_headers = dict(headers or {})
    if body:
        request_headers.setdefault("Content-Type", ctype)
    r = urllib.request.Request(url, data=body, method=method,
                               headers=request_headers)
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, resp.read(), resp.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers.get("Content-Type", "")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Blocks urllib's automatic redirect-following so OAuth login/callback
    tests can inspect a 302's Location header directly. The mocked broker
    URLs used in those tests are fake and must never actually be fetched."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _req_no_redirect(url):
    """GET url without following a 3xx. Returns (status, location_or_None, json_or_None)."""
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(url, timeout=10) as resp:
            return resp.status, resp.headers.get("Location"), None
    except urllib.error.HTTPError as e:
        try:
            raw = e.read()
        finally:
            e.close()
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception:
            payload = None
        return e.code, e.headers.get("Location"), payload


def _boot_inprocess_server(data_dir, port):
    """Boot the real server INSIDE this test process (not a subprocess) so
    investlib.brokers' network-calling functions can be replaced with
    unittest.mock.patch.object — the only way to exercise the OAuth/sync HTTP
    handlers without ever touching a real broker network. Mirrors what
    server.main() wires up, minus argv parsing / browser-opening / sys.exit.

    NOTE: unlike the subprocess-booted classes above, this process may
    already have a real .env loaded into os.environ (config._load_env() runs
    once, the first time any test module imports `config`/`investlib`, and
    neither test.bat/test.sh nor `python -m unittest discover` set
    FF_NO_DOTENV for the top-level run) — so every account id used against a
    server booted this way MUST be an obviously-fake id that cannot collide
    with a real "<ID>_API_KEY" style env var name.
    """
    if ROOT not in sys.path:
        sys.path.insert(0, ROOT)
    import server as srv
    import invest_api as iapi
    import config as invest_config
    srv.DATA_DIR = os.path.abspath(data_dir)
    srv.ensure_data()
    iapi.set_finances_hooks(srv._finances_persons, srv._finances_add_person, srv._finances_gold)
    invest_config.DATA_DIR = Path(srv.DATA_DIR) / "invest"
    invest_config.IMPORTS_DIR = Path(srv.DATA_DIR) / "imports"
    invest_config.RUNTIME_PORT = port
    httpd = srv.FFServer(("127.0.0.1", port), srv.Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    return srv, httpd, thread


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="fft-")
        cls.port = _free_port()
        cls.base = "http://127.0.0.1:%d" % cls.port
        # run without GEMINI_API_KEY so AI endpoints take the graceful-degrade path
        env = dict(os.environ)
        env.pop("GEMINI_API_KEY", None)
        env["FF_NO_DOTENV"] = "1"  # a real .env must not re-inject keys
        cls.proc = subprocess.Popen(
            [sys.executable, SERVER, "--port", str(cls.port),
             "--data-dir", cls.tmp, "--no-browser"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env,
            text=True, encoding="utf-8", errors="replace")
        # Keep the child's pipe draining during concurrent HTTP tests. Otherwise
        # expected client disconnect tracebacks can fill the pipe and block its
        # request threads; retain a small tail for startup diagnostics.
        cls._server_output = deque(maxlen=200)

        def drain_server_output():
            for line in cls.proc.stdout:
                cls._server_output.append(line.rstrip())

        cls._log_reader = threading.Thread(target=drain_server_output, daemon=True)
        cls._log_reader.start()
        cls._wait_ready()
        # The registry ships empty now (accounts are user data) — create the
        # accounts these tests exercise. kite-1 = stocks (manual/summary tests),
        # wint-2 = a bond scratch account (owner + live-row bridge tests).
        for spec in ({"id": "kite-1", "broker_type": "kite"},
                     {"id": "wint-2", "broker_type": "wint"}):
            _req("POST", cls.base + "/api/invest/accounts", spec)

    @classmethod
    def _wait_ready(cls):
        for _ in range(50):
            try:
                with urllib.request.urlopen(cls.base + "/api/data", timeout=1):
                    return
            except Exception:
                time.sleep(0.2)
        raise RuntimeError("server did not start:\n" + "\n".join(cls._server_output))

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except Exception:
            cls.proc.kill()
            cls.proc.wait(timeout=5)
        cls._log_reader.join(timeout=2)
        cls.proc.stdout.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_get_data_returns_json_object(self):
        st, body = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        self.assertIsInstance(body, dict)
        self.assertIn("settings", body)  # always written on save

    def test_ping_reports_app_and_data_dir(self):
        st, body = _req("GET", self.base + "/api/ping")
        self.assertEqual(st, 200)
        self.assertEqual(body["app"], "family-finance-app")
        self.assertEqual(body["dataDir"], os.path.abspath(self.tmp))

    def test_app_already_running_matches_only_same_data_dir(self):
        if ROOT not in sys.path:
            sys.path.insert(0, ROOT)
        import server as srv
        # same app + same data dir -> reuse
        self.assertTrue(srv.app_already_running(self.port, self.tmp))
        # same app, different data dir (a --demo / --data-dir instance) -> NOT reuse
        self.assertFalse(srv.app_already_running(self.port, self.tmp + "_other"))
        # nothing listening -> False
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        free = s.getsockname()[1]
        s.close()
        self.assertFalse(srv.app_already_running(free, self.tmp))

    def test_file_lock_is_exclusive(self):
        if ROOT not in sys.path:
            sys.path.insert(0, ROOT)
        import server as srv
        base = os.path.join(self.tmp, "lk")
        held = srv.file_lock(base, timeout=10)
        held.__enter__()
        try:
            with self.assertRaises(TimeoutError):
                srv.file_lock(base, timeout=0.3).__enter__()
        finally:
            held.__exit__(None, None, None)

    def test_shared_document_read_waits_for_atomic_replace_lock(self):
        # Import with dotenv disabled: test fixtures and this boundary check must
        # never consult a developer's local configuration.
        with mock.patch.dict(os.environ, {"FF_NO_DOTENV": "1"}):
            import server as srv

        before = {"marker": "before"}
        after = {"marker": "after", "complete": [1, 2, 3]}
        target = os.path.join(self.tmp, "finances.json")
        with open(target, "w", encoding="utf-8") as f:
            json.dump(before, f)

        attempted = threading.Event()
        finished = threading.Event()
        result = {}
        reader = None
        real_file_lock = srv.file_lock

        def track_read_lock(path, timeout=10.0):
            attempted.set()
            return real_file_lock(path, timeout)

        with mock.patch.object(srv, "DATA_DIR", self.tmp):
            held = real_file_lock(target)
            held.__enter__()
            try:
                # This is the same atomic target replacement used by PUT, while
                # the writer owns the sidecar lock.
                srv.atomic_write_json(target, after)

                def read_document():
                    try:
                        with mock.patch.object(srv, "file_lock", track_read_lock):
                            result["document"] = srv.read_data()
                    except Exception as exc:  # noqa: BLE001
                        result["error"] = repr(exc)
                    finally:
                        finished.set()

                reader = threading.Thread(target=read_document)
                reader.start()
                self.assertTrue(attempted.wait(2), "reader never attempted the sidecar lock")
                self.assertFalse(finished.wait(0.2), "reader bypassed the writer lock")
            finally:
                held.__exit__(None, None, None)
                if reader is not None:
                    reader.join(2)
        self.assertIsNotNone(reader)
        self.assertFalse(reader.is_alive(), "reader did not finish after lock release")
        self.assertNotIn("error", result)
        self.assertEqual(result.get("document"), after)

    def test_occupied_port_fails_without_hopping(self):
        blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        blocker.bind(("127.0.0.1", 0))
        blocker.listen(1)
        busy = blocker.getsockname()[1]
        try:
            env = dict(os.environ)
            env.pop("GEMINI_API_KEY", None)
            env["FF_NO_DOTENV"] = "1"  # a real .env must not re-inject keys
            proc = subprocess.run(
                [sys.executable, SERVER, "--port", str(busy),
                 "--data-dir", tempfile.mkdtemp(prefix="fft-busy-"), "--no-browser"],
                capture_output=True, text=True, timeout=20, env=env)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("unavailable", (proc.stdout + proc.stderr).lower())
        finally:
            blocker.close()

    def test_full_document_roundtrip_preserves_all_sections(self):
        doc = {k: [] for k in ("expenses", "monthlyInvestments", "portfolio",
                               "gold", "loans", "goals", "cards", "documents")}
        doc["settings"] = {"appName": "RT"}
        doc["income"] = {"persons": []}
        st, _ = _put_data(self.base + "/api/data", doc)
        self.assertEqual(st, 200)
        st, got = _req("GET", self.base + "/api/data")
        for key in ("settings", "income", "expenses", "loans", "portfolio", "gold", "goals", "cards"):
            self.assertIn(key, got)

    def test_put_roundtrip_persists(self):
        payload = {"settings": {}, "loans": [], "expenses": [], "marker": "hello-123"}
        st, body = _put_data(self.base + "/api/data", payload)
        self.assertEqual(st, 200)
        self.assertTrue(body["ok"])
        st, got = _req("GET", self.base + "/api/data")
        self.assertEqual(got.get("marker"), "hello-123")
        self.assertIn("lastUpdated", got["settings"])

    def test_concurrent_puts_no_permission_error(self):
        """Regression: ThreadingHTTPServer used to collide on finances.json.tmp (Errno 13)."""
        errors = []

        def writer(n):
            try:
                st, _ = _put_data(self.base + "/api/data",
                                  {"settings": {}, "loans": [], "n": n})
                if st not in (200, 409):
                    errors.append(st)
            except Exception as e:  # noqa: BLE001
                errors.append(repr(e))

        threads = [threading.Thread(target=writer, args=(i,)) for i in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [], "concurrent PUTs should save or reject as stale")
        # file must still be valid JSON after the storm
        st, got = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        self.assertIn("n", got)

    def test_sample_data_is_valid_and_loadable(self):
        """The committed demo file must be valid and accepted by the server."""
        self.assertTrue(os.path.isfile(SAMPLE), "samples/demo-finances.json missing")
        with open(SAMPLE, "r", encoding="utf-8") as f:
            sample = json.load(f)
        st, body = _put_data(self.base + "/api/data", sample)
        self.assertEqual(st, 200)
        st, got = _req("GET", self.base + "/api/data")
        self.assertTrue(got["income"]["persons"], "sample should have earners")
        self.assertTrue(got["loans"], "sample should have loans")
        self.assertTrue(any(L.get("prepayments") for L in got["loans"]),
                        "sample should demo a loan prepayment")

    def test_backup_and_list(self):
        _put_data(self.base + "/api/data", {"settings": {}, "loans": []})
        st, body = _req("POST", self.base + "/api/backup")
        self.assertEqual(st, 200)
        self.assertTrue(body["name"].endswith(".json"))
        st, items = _req("GET", self.base + "/api/backups")
        self.assertTrue(any(b["name"] == body["name"] for b in items))

    def test_gemini_status_degrades_without_key(self):
        st, body = _req("GET", self.base + "/api/gemini-status")
        self.assertEqual(st, 200)
        self.assertFalse(body["available"])  # key was stripped from env

    def test_extract_payslip_without_key_is_503(self):
        st, body = _req("POST", self.base + "/api/extract-payslip", {"filename": "x.pdf"})
        self.assertEqual(st, 503)
        self.assertIn("error", body)

    def test_fetch_goal_price_without_key_is_503(self):
        st, body = _req("POST", self.base + "/api/fetch-goal-price", {"name": "Honda City"})
        self.assertEqual(st, 503)

    def test_fetch_gold_price_without_key_is_503(self):
        st, body = _req("POST", self.base + "/api/fetch-gold-price", {})
        self.assertEqual(st, 503)

    # ---- static serving --------------------------------------------------

    def test_serves_index_html(self):
        st, body, ctype = _raw("GET", self.base + "/")
        self.assertEqual(st, 200)
        self.assertIn(b"<div id=\"app\">", body)
        self.assertIn("text/html", ctype)

    def test_serves_finance_math_js(self):
        st, body, ctype = _raw("GET", self.base + "/finance-math.js")
        self.assertEqual(st, 200)
        self.assertIn(b"function loanState", body)
        self.assertIn("javascript", ctype)

    def test_serves_expense_filter_helpers(self):
        st, body, ctype = _raw("GET", self.base + "/filter-utils.js")
        self.assertEqual(st, 200)
        self.assertIn(b"function expenseMatchesQuery", body)
        self.assertIn("javascript", ctype)

    def test_serves_home_insights_helpers(self):
        st, body, ctype = _raw("GET", self.base + "/insights.js")
        self.assertEqual(st, 200)
        self.assertIn(b"function computeHomeInsights", body)
        self.assertIn(b"function recordMonthlySnapshot", body)
        self.assertIn("javascript", ctype)

    def test_put_roundtrip_preserves_snapshots_and_home_widgets(self):
        doc = {
            "settings": {"homeWidgets": [{"id": "goalsProgress", "visible": True}, {"id": "netWorthTrend", "visible": False}]},
            "loans": [],
            "snapshots": [{"month": "2026-11", "netWorth": 1000, "assets": 1000, "liabilities": 0,
                           "inHand": 500, "outflow": 200, "investments": 100, "byGroup": {"Food": 100}}],
        }
        st, _ = _put_data(self.base + "/api/data", doc)
        self.assertEqual(st, 200)
        st, got = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        self.assertEqual(got["settings"]["homeWidgets"], doc["settings"]["homeWidgets"])
        self.assertEqual(got["snapshots"], doc["snapshots"])

    def test_shared_theme_controller_wired_into_both_pages(self):
        # D11: one theme source of truth — theme.js served + referenced by both pages
        st, body, ctype = _raw("GET", self.base + "/theme.js")
        self.assertEqual(st, 200)
        self.assertIn("javascript", ctype)
        self.assertIn(b"ffa_theme", body)          # the single shared key
        for page in ("/", "/invest"):
            _, html, _ = _raw("GET", self.base + page)
            self.assertIn(b"theme.js", html)

    # ---- file upload lifecycle ------------------------------------------

    def test_upload_list_download_delete_file(self):
        content = b"hello statement pdf bytes"
        st, body, _ = _raw("POST", self.base + "/api/upload?name=stmt.txt", content)
        self.assertEqual(st, 200)
        name = json.loads(body)["name"]
        # appears in listing
        st, files = _req("GET", self.base + "/api/files")
        self.assertTrue(any(f["name"] == name for f in files))
        # downloadable with same bytes
        st, got, _ = _raw("GET", self.base + "/files/" + name)
        self.assertEqual(got, content)
        # deletable
        st, _ = _req("DELETE", self.base + "/api/files/" + name)
        self.assertEqual(st, 200)
        st, files = _req("GET", self.base + "/api/files")
        self.assertFalse(any(f["name"] == name for f in files))

    def test_upload_dedupes_repeated_names(self):
        _raw("POST", self.base + "/api/upload?name=dup.txt", b"one")
        st, body, _ = _raw("POST", self.base + "/api/upload?name=dup.txt", b"two")
        self.assertNotEqual(json.loads(body)["name"], "dup.txt")  # second gets a suffix

    def test_empty_upload_rejected(self):
        st, body, _ = _raw("POST", self.base + "/api/upload?name=empty.txt", b"")
        self.assertEqual(st, 400)

    # ---- security / error paths -----------------------------------------

    def test_path_traversal_on_file_get_is_blocked(self):
        # safe_name() should neutralise the traversal — never leak finances.json
        st, body, _ = _raw("GET", self.base + "/files/..%2f..%2ffinances.json")
        self.assertIn(st, (400, 403, 404))
        self.assertNotIn(b"schemaVersion", body)

    def test_host_gate_requires_exact_loopback_authority_for_get_and_head(self):
        port = str(self.port)
        st, _, _ = _raw("GET", self.base + "/api/data", headers={"Host": "attacker.invalid:" + port})
        self.assertEqual(st, 403)
        st, _, _ = _raw("GET", self.base + "/api/data", headers={"Host": "127.0.0.1:bad"})
        self.assertEqual(st, 403)
        st, body, _ = _raw("GET", self.base + "/api/data", headers={"Host": "localhost:" + port})
        self.assertEqual(st, 200)
        st, body, _ = _raw("HEAD", self.base + "/api/data", headers={"Host": "127.0.0.1:" + port})
        self.assertEqual(st, 405)
        self.assertEqual(body, b"")

    def test_cross_origin_and_non_same_origin_fetch_metadata_cannot_mutate(self):
        url = self.base + "/api/data"
        original_etag = _data_etag(url)
        replacement = {"settings": {}, "loans": [], "marker": "blocked"}
        for headers in (
                {"Origin": "https://attacker.invalid"},
                {"Origin": "null"},
                {"Origin": "http://user@127.0.0.1:" + str(self.port)},
                {"Sec-Fetch-Site": "cross-site"},
                {"Sec-Fetch-Site": "same-site"}):
            st, _ = _req("PUT", url, replacement,
                         headers={"If-Match": original_etag, **headers})
            self.assertEqual(st, 403, headers)
        st, data = _req("GET", url)
        self.assertNotEqual(data.get("marker"), "blocked")
        self.assertEqual(_data_etag(url), original_etag)

        # Provider actions are rejected at the boundary before key/provider checks.
        st, _ = _req("POST", self.base + "/api/fetch-gold-price", {},
                     headers={"Origin": "https://attacker.invalid"})
        self.assertEqual(st, 403)

    def test_same_origin_and_rover_proxy_contract_are_accepted(self):
        url = self.base + "/api/data"
        etag = _data_etag(url)
        st, _ = _req("PUT", url, {"settings": {}, "loans": [], "marker": "same-origin"},
                     headers={"If-Match": etag, "Origin": self.base})
        self.assertEqual(st, 200)

        # Rover rewrites Host, strips Origin, preserves Fetch Metadata. Forwarded
        # headers are deliberately ignored and do not define the request origin.
        st, body = _req("POST", self.base + "/api/backup", {}, headers={
            "Sec-Fetch-Site": "same-origin",
            "Referer": "https://gateway.example/session/",
            "X-Forwarded-Host": "attacker.invalid",
            "X-Forwarded-Proto": "https",
        })
        self.assertEqual(st, 200)
        self.assertTrue(body.get("name"))

    def test_head_wrong_host_is_rejected(self):
        st, body, _ = _raw("HEAD", self.base + "/api/data", headers={"Host": "attacker.invalid"})
        self.assertEqual(st, 403)
        self.assertEqual(body, b"")

    def test_default_port_and_malformed_authorities_without_binding_port_80(self):
        import server as finance_server

        def handler_for(host, origin=None):
            headers = Message()
            headers["Host"] = host
            if origin is not None:
                headers["Origin"] = origin
            handler = SimpleNamespace(headers=headers, server=SimpleNamespace(server_port=80))
            handler._loopback_authority = lambda: finance_server.Handler._loopback_authority(handler)
            return handler

        for host in ("localhost", "localhost:80", "127.0.0.1:80"):
            handler = handler_for(host)
            self.assertIsNotNone(finance_server.Handler._loopback_authority(handler), host)
        for host in ("localhost:", "localhost:bad", "localhost:81", "user@localhost:80"):
            handler = handler_for(host)
            self.assertIsNone(finance_server.Handler._loopback_authority(handler), host)

        self.assertTrue(finance_server.Handler._same_origin_write(handler_for("localhost", "http://localhost")))
        self.assertFalse(finance_server.Handler._same_origin_write(handler_for("localhost", "http://localhost:")))

    def test_rejected_body_drain_observes_total_deadline(self):
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=3)
        sock.settimeout(3)
        started = time.monotonic()
        try:
            sock.sendall((
                "POST /api/backup HTTP/1.1\r\n"
                "Host: 127.0.0.1:%d\r\n" % self.port
                + "Origin: https://attacker.invalid\r\n"
                + "Content-Length: 10\r\n\r\n"
                + "x"
            ).encode("ascii"))
            response = sock.recv(4096)
        finally:
            sock.close()
        elapsed = time.monotonic() - started
        self.assertTrue(response.startswith(b"HTTP/1.0 403"), response[:100])
        self.assertGreaterEqual(elapsed, 0.4)
        self.assertLess(elapsed, 2.0)

    def test_unknown_api_route_404(self):
        st, body = _req("GET", self.base + "/api/does-not-exist")
        self.assertEqual(st, 404)

    def test_put_invalid_json_rejected(self):
        st, body, _ = _raw("PUT", self.base + "/api/data", b"{not valid json", "application/json")
        self.assertEqual(st, 400)

    def test_put_requires_matching_document_revision(self):
        url = self.base + "/api/data"
        original_etag = _data_etag(url)
        stale_doc = {"settings": {}, "loans": [], "marker": "stale"}
        st, body = _req("PUT", url, stale_doc)
        self.assertEqual(st, 428)
        self.assertIn("version", body["error"])

        st, body = _put_data(url, {"settings": {}, "loans": [], "marker": "fresh"}, original_etag)
        self.assertEqual(st, 200)
        st, body = _req("PUT", url, stale_doc, headers={"If-Match": original_etag})
        self.assertEqual(st, 409)
        self.assertIn("changed", body["error"])

    def test_delete_missing_file_404(self):
        st, body = _req("DELETE", self.base + "/api/files/nope-not-here.txt")
        self.assertEqual(st, 404)

    # ---- backup / restore ------------------------------------------------

    def test_restore_roundtrip(self):
        _put_data(self.base + "/api/data", {"settings": {}, "loans": [], "tag": "before"})
        st, b = _req("POST", self.base + "/api/backup")
        snap = b["name"]
        _put_data(self.base + "/api/data", {"settings": {}, "loans": [], "tag": "after"})
        st, _ = _req("POST", self.base + "/api/restore?name=" + snap)
        self.assertEqual(st, 200)
        st, got = _req("GET", self.base + "/api/data")
        self.assertEqual(got.get("tag"), "before")

    def test_restore_missing_backup_404(self):
        st, body = _req("POST", self.base + "/api/restore?name=finances-nope.json")
        self.assertEqual(st, 404)

    # ---- investments module ------------------------------------------------

    def test_fire_page_serves_html(self):
        st, body, ctype = _raw("GET", self.base + "/fire")
        self.assertEqual(st, 200)
        self.assertIn("text/html", ctype)
        self.assertIn(b"fire-model.js", body)

    def test_invest_page_serves_html(self):
        st, body, ctype = _raw("GET", self.base + "/invest")
        self.assertEqual(st, 200)
        self.assertIn("text/html", ctype)
        self.assertIn(b"Investments", body)

    def test_invest_accounts_lists_created_accounts(self):
        st, body = _req("GET", self.base + "/api/invest/accounts")
        self.assertEqual(st, 200)
        self.assertIsInstance(body, list)
        self.assertTrue(any(a["id"] == "kite-1" for a in body))  # created in setUpClass

    def test_invest_manual_then_summary_reflects_total(self):
        st, body = _req("POST", self.base + "/api/invest/manual", {
            "account": "kite-1",
            "rows": [{"symbol": "TESTCO", "quantity": 10, "avg_price": 100, "last_price": 110}],
        })
        self.assertEqual(st, 200)
        st, summary = _req("GET", self.base + "/api/invest/summary")
        self.assertEqual(st, 200)
        self.assertIn("total", summary)
        self.assertGreater(summary["total"], 0)
        self.assertIn("kite-1", summary["per_account"])
        self.assertEqual(summary["per_account"]["kite-1"]["value"], 1100)  # 10 * 110
        self.assertEqual(summary["per_asset_class"]["stocks"], summary["per_account"]["kite-1"]["value"])

    def test_invest_manual_unknown_account_400(self):
        st, body = _req("POST", self.base + "/api/invest/manual", {
            "account": "not-a-real-account",
            "rows": [{"symbol": "X", "quantity": 1, "avg_price": 1, "last_price": 1}],
        })
        self.assertEqual(st, 400)
        self.assertIn("error", body)

    def test_invest_holdings_endpoint_returns_stored_rows(self):
        # JOB-5 fix 2: the manual-holdings editor pre-fills existing rows via this
        # GET endpoint before add/edit/remove + POST /api/invest/manual.
        _req("POST", self.base + "/api/invest/manual", {
            "account": "kite-1",
            "rows": [{"symbol": "HOLDCO", "quantity": 3, "avg_price": 100, "last_price": 130}],
        })
        st, body = _req("GET", self.base + "/api/invest/holdings/kite-1")
        self.assertEqual(st, 200)
        self.assertEqual(body["account"], "kite-1")
        self.assertEqual(body["source"], "manual")
        syms = {r["symbol"] for r in body["rows"]}
        self.assertIn("HOLDCO", syms)

    def test_invest_holdings_endpoint_empty_for_unknown_account(self):
        st, body = _req("GET", self.base + "/api/invest/holdings/no-such-acct")
        self.assertEqual(st, 200)     # not an error — just an empty snapshot
        self.assertEqual(body["rows"], [])

    def test_invest_page_escapes_dynamic_values(self):
        # JOB-5 fix 1 (stored-XSS guard): invest.html must define the esc() helper
        # and apply it at the dynamic interpolation sites (account labels, IPO/company
        # names, symbols, owners, filenames). Rendering is client-side, so this
        # asserts the escaping is present in the served source, mirroring app.js.
        st, body, _ = _raw("GET", self.base + "/invest")
        self.assertEqual(st, 200)
        text = body.decode("utf-8")
        self.assertIn("const esc =", text)                 # helper exists
        for used in ("esc(i.name)", "esc(s.symbol)", "esc(a.label)",
                     "esc(a.broker)", "esc(b.symbol)", "esc(r.name)"):
            self.assertIn(used, text)                       # applied at each site
        # the previously-vulnerable raw interpolations must be gone
        self.assertNotIn("<td class=\"sym\">${i.name}", text)
        self.assertNotIn("<td class=\"sym\">${s.symbol}", text)

    def test_cards_page_keeps_core_actions(self):
        st, body, _ = _raw("GET", self.base + "/app.js")
        self.assertEqual(st, 200)
        text = body.decode("utf-8")
        cards_start = text.index("PAGES.cards = () =>")
        cards_end = text.index("function toggleReveal", cards_start)
        cards_page = text[cards_start:cards_end]
        self.assertIn('onclick="addCard()"', cards_page)
        self.assertIn('onclick="editCard(${i})"', cards_page)
        self.assertIn('onclick="toggleCardStatus(${i})"', cards_page)
        self.assertIn('onclick="delCard(${i})"', cards_page)
        self.assertIn("function toggleReveal", text)
        st, body, _ = _raw("GET", self.base + "/")
        self.assertEqual(st, 200)
        page = body.decode("utf-8")
        self.assertIn('src="finance-math.js"', page)
        self.assertIn('src="filter-utils.js"', page)
        self.assertIn('src="app.js"', page)

    def test_invest_page_has_manual_holdings_editor(self):
        # JOB-5 fix 2: the "Track manually" path now has a real add/edit/remove
        # holdings UI wired to POST /api/invest/manual.
        st, body, _ = _raw("GET", self.base + "/invest")
        self.assertEqual(st, 200)
        text = body.decode("utf-8")
        self.assertIn('id="holdings-modal"', text)
        self.assertIn("function openHoldings", text)
        self.assertIn("function saveHoldings", text)
        self.assertIn('post("/api/invest/manual"', text)
        self.assertIn("MANUAL_TYPES", text)

    def test_invest_unknown_route_404(self):
        st, body = _req("GET", self.base + "/api/invest/nope")
        self.assertEqual(st, 404)

    def test_invest_imports_lists_csv_and_xlsx_keys(self):
        st, body = _req("GET", self.base + "/api/invest/imports")
        self.assertEqual(st, 200)
        self.assertIn("csv", body)
        self.assertIn("xlsx", body)

    def test_invest_data_lands_under_tmp_data_dir(self):
        _req("POST", self.base + "/api/invest/manual", {
            "account": "kite-1",
            "rows": [{"symbol": "ISOCO", "quantity": 5, "avg_price": 50, "last_price": 55}],
        })
        invest_dir = os.path.join(self.tmp, "invest")
        self.assertTrue(os.path.isdir(invest_dir))
        self.assertTrue(os.path.isfile(os.path.join(invest_dir, "holdings.json")))

    # ---- owners + live values -> Portfolio bridge -------------------------
    # These use "wint-2" as a scratch account (untouched by the manual/
    # summary tests above, which live on kite-1) so owner + holdings state
    # set here can't race with other tests in this shared-server class.

    def test_invest_owner_set_happy_then_400_then_404(self):
        st, body = _req("POST", self.base + "/api/invest/accounts/wint-2/owner",
                        {"owner": "TestOwner"})
        self.assertEqual(st, 200)
        self.assertEqual(body["owner"], "TestOwner")

        st, body = _req("POST", self.base + "/api/invest/accounts/wint-2/owner",
                        {"owner": 123})
        self.assertEqual(st, 400)
        self.assertIn("error", body)

        st, body = _req("POST", self.base + "/api/invest/accounts/not-a-real-account/owner",
                        {"owner": "X"})
        self.assertEqual(st, 404)
        self.assertIn("error", body)

    def test_invest_owner_set_appends_new_name_to_finances_persons(self):
        _req("POST", self.base + "/api/invest/accounts/wint-2/owner",
             {"owner": "BrandNewInvestPerson"})
        st, data = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        self.assertIn("BrandNewInvestPerson", data["settings"]["persons"])

    def test_invest_persons_union_endpoint(self):
        _req("POST", self.base + "/api/invest/accounts/wint-2/owner",
             {"owner": "UnionEndpointPerson"})
        st, body = _req("GET", self.base + "/api/invest/persons")
        self.assertEqual(st, 200)
        self.assertIn("UnionEndpointPerson", body["persons"])

    def test_get_data_includes_live_sync_row_for_owned_account_with_holdings(self):
        _req("POST", self.base + "/api/invest/accounts/wint-2/owner", {"owner": "LiveRowOwner"})
        _req("POST", self.base + "/api/invest/manual", {
            "account": "wint-2",
            "rows": [{"symbol": "BOND1", "quantity": 1, "avg_price": 1000, "last_price": 1000}],
        })
        st, data = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        live = [r for r in data["portfolio"] if r.get("id") == "live-wint-2"]
        self.assertEqual(len(live), 1)
        self.assertTrue(live[0]["liveSync"])
        self.assertEqual(live[0]["owner"], "LiveRowOwner")
        self.assertEqual(live[0]["subCategory"], "Debt")
        self.assertEqual(live[0]["invested"], 1000.0)
        self.assertEqual(live[0]["currentValue"], 1000.0)

    def test_put_with_tampered_live_row_is_overwritten_by_authoritative_values(self):
        _req("POST", self.base + "/api/invest/accounts/wint-2/owner", {"owner": "LiveRowOwner2"})
        _req("POST", self.base + "/api/invest/manual", {
            "account": "wint-2",
            "rows": [{"symbol": "BOND2", "quantity": 1, "avg_price": 2000, "last_price": 2500}],
        })
        st, data = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        tampered_portfolio = [r for r in data["portfolio"] if r.get("id") != "live-wint-2"]
        tampered_portfolio.append({
            "id": "live-wint-2", "liveSync": True, "investAccountId": "wint-2",
            "category": "hacked", "subCategory": "hacked", "owner": "LiveRowOwner2",
            "invested": 1, "currentValue": 999999, "lastSynced": "1970-01-01T00:00:00",
        })
        data["portfolio"] = tampered_portfolio
        st, _ = _put_data(self.base + "/api/data", data)
        self.assertEqual(st, 200)

        st, got = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        live = [r for r in got["portfolio"] if r.get("id") == "live-wint-2"]
        self.assertEqual(len(live), 1)
        self.assertEqual(live[0]["currentValue"], 2500.0)  # authoritative, not the tampered 999999
        self.assertEqual(live[0]["invested"], 2000.0)


class DemoModeTests(unittest.TestCase):
    """--demo seeds the sample into an ISOLATED dir and never touches real data/."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="fft-demo-")
        cls.port = _free_port()
        cls.base = "http://127.0.0.1:%d" % cls.port
        env = dict(os.environ)
        env.pop("GEMINI_API_KEY", None)
        env["FF_NO_DOTENV"] = "1"  # a real .env must not re-inject keys
        # --demo with an explicit --data-dir keeps everything inside our temp sandbox
        cls.proc = subprocess.Popen(
            [sys.executable, SERVER, "--demo", "--port", str(cls.port),
             "--data-dir", cls.tmp, "--no-browser"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
        for _ in range(50):
            try:
                with urllib.request.urlopen(cls.base + "/api/data", timeout=1):
                    break
            except Exception:
                time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except Exception:
            cls.proc.kill()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_demo_seeds_sample_dataset(self):
        st, got = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        self.assertTrue(got["income"]["persons"], "demo should be seeded with sample earners")
        self.assertEqual(got["settings"]["appName"], "Sharma Family Finance")

    def test_demo_writes_stay_in_sandbox_not_real_data(self):
        # the seeded finances.json + a backup must land in the temp sandbox
        self.assertTrue(os.path.isfile(os.path.join(self.tmp, "finances.json")))
        _req("POST", self.base + "/api/backup")
        baks = os.listdir(os.path.join(self.tmp, "backups"))
        self.assertTrue(baks, "backup written into sandbox")
        # and the real project data/finances.json was never created by this test run
        # (we only assert the sandbox is self-contained — real data/ is a separate path)
        self.assertNotEqual(os.path.abspath(self.tmp), os.path.join(ROOT, "data"))

    def test_demo_seeds_invest_holdings(self):
        st, summary = _req("GET", self.base + "/api/invest/summary")
        self.assertEqual(st, 200)
        self.assertGreater(summary["total"], 0)
        self.assertIn("kite-1", summary["per_account"])
        self.assertIn("wint-1", summary["per_account"])
        st, bonds = _req("GET", self.base + "/api/invest/bonds")
        self.assertEqual(st, 200)
        self.assertEqual([b["account"] for b in bonds], ["wint-1"])
        self.assertTrue(bonds[0].get("maturity_date"))

    def test_demo_ipo_close_date_is_relative_not_absurd(self):
        # JOB-5 fix 11: the demo IPO's close date is seeded ~2 weeks out from the
        # seed time, so it reads as a realistic "days left" instead of the old
        # fixed 2099-01-02 ("26461d left").
        st, ipos = _req("GET", self.base + "/api/invest/ipos")
        self.assertEqual(st, 200)
        demo = next((i for i in ipos if i["name"] == "Demo Foods"), None)
        self.assertIsNotNone(demo, "demo IPO 'Demo Foods' should be tracked")
        self.assertLessEqual(demo["days_to_close"], 21)   # weeks, not centuries
        self.assertGreaterEqual(demo["days_to_close"], 0)

    def test_demo_data_includes_live_portfolio_rows(self):
        """The live->Portfolio bridge must be visibly demoable: demo invest
        accounts are seeded with owners matching the demo finances persons."""
        st, got = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        live = [r for r in got["portfolio"] if r.get("liveSync")]
        self.assertTrue(live, "demo Portfolio should show at least one live-synced invest account")
        owners = {r["owner"] for r in live}
        self.assertTrue(owners & set(got["settings"]["persons"]),
                        "live row owners should already be known demo persons")

    def test_demo_data_shows_the_double_count_warning_and_honest_freshness(self):
        """The Portfolio double-count warning (public/finance-math.js
        findLikelyDuplicateRows) must be demoable: the committed sample has a hand-typed
        Equity row that mirrors the seeded demo broker account. Same rule as the JS:
        same owner + asset class, and both invested and current within 15%. Also: live
        rows carry the snapshot's own date (never 'now') and a fresh demo sync is not stale."""
        st, got = _req("GET", self.base + "/api/data")
        self.assertEqual(st, 200)
        live = [r for r in got["portfolio"] if r.get("liveSync")]
        manual = [r for r in got["portfolio"] if not r.get("liveSync")]

        def close(a, b):
            return a > 0 and b > 0 and abs(a / b - 1) <= 0.15

        pairs = [(m["id"], l["id"]) for m in manual for l in live
                 if m["owner"].strip().lower() == l["owner"].strip().lower()
                 and m["subCategory"] == l["subCategory"]
                 and close(m["invested"], l["invested"]) and close(m["currentValue"], l["currentValue"])]
        self.assertEqual(pairs, [("pf09", "live-kite-1")],
                         "the demo duplicate is flagged and nothing else is")
        kite = next(r for r in live if r["id"] == "live-kite-1")
        self.assertEqual(kite["lastSynced"], time.strftime("%Y-%m-%d"))
        self.assertFalse(kite["stale"])

    def test_demo_overview_shows_people_unassigned_and_out_of_date_cues(self):
        """The dashboard front page (GET /api/invest/overview): whose money, what needs a look.
        The demo is seeded so every cue is visible: three owners, one account with no owner,
        a 40-day-old statement import and one open IPO."""
        st, ov = _req("GET", self.base + "/api/invest/overview")
        self.assertEqual(st, 200)
        owners = [p["owner"] for p in ov["people"]]
        self.assertEqual(sorted(o for o in owners if o), ["Arjun", "Priya", "Rohan"])
        self.assertEqual(owners[-1], "", "money with no owner is listed last, as Unassigned")
        st, summary = _req("GET", self.base + "/api/invest/summary")
        self.assertAlmostEqual(ov["total"]["value"], summary["total"], places=2)
        self.assertAlmostEqual(sum(p["value"] for p in ov["people"]), ov["total"]["value"], places=2)
        att = ov["attention"]
        self.assertEqual([s["account"] for s in att["stale"]], ["wint-1"])
        self.assertEqual([u["account"] for u in att["unassigned"]], ["manual-1"])
        self.assertEqual(att["ipos"]["to_decide"], 1)
        self.assertEqual(att["sync_failing"], [])
        # Demo finances.json includes physical gold (priced + estimated + unpriced);
        # /api/invest/overview and /api/invest/summary include it with estimate metadata
        # and exclude it from `accounts` so the dashboard Live widget never double-counts it.
        self.assertIn("gold", ov)
        self.assertGreater(ov["gold"]["current"], 0)
        self.assertEqual(ov["total"]["estimated_count"], 1)
        self.assertEqual(ov["total"]["unpriced_gold_count"], 1)
        self.assertFalse(any(a["asset_class"] == "gold" for a in ov["accounts"]))
        self.assertEqual(summary["per_asset_class"]["gold"], ov["gold"]["current"])

    def test_invest_page_has_the_front_page_sections_and_keeps_the_management_ui(self):
        with urllib.request.urlopen(self.base + "/invest") as resp:
            html = resp.read().decode("utf-8")
        for needle in ('id="attention"', 'id="people"', 'id="acct-overview"', 'id="valueHero"',
                       'id="fold-ipos"', 'id="fold-bonds"', 'id="fold-flagged"', 'id="fold-data"',
                       'id="add-account-section"', 'id="tokens"', 'id="accounts"'):
            self.assertIn(needle, html)
        # long reference sections are collapsed by default (no `open` attribute in the markup)
        for fold in ("fold-ipos", "fold-bonds", "fold-flagged", "fold-data"):
            self.assertRegex(html, r'<details class="fold" id="%s">' % fold)

    def test_demo_invest_files_stay_in_sandbox(self):
        invest_dir = os.path.join(self.tmp, "invest")
        self.assertTrue(os.path.isfile(os.path.join(invest_dir, "holdings.json")))
        # same isolation guarantee as test_demo_writes_stay_in_sandbox_not_real_data:
        # we only assert the sandbox path is distinct from the real data/ path —
        # we never inspect or touch the real data/ dir itself.
        real_invest_dir = os.path.join(ROOT, "data", "invest")
        self.assertNotEqual(os.path.abspath(invest_dir), os.path.abspath(real_invest_dir))


class BlankSlateInvestTests(unittest.TestCase):
    """A fresh data dir starts with ZERO accounts, shows the onboarding UI, and
    isolates imports/ to the data dir (D1 / D4 / D8)."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="fft-blank-")
        # a marker file in THIS data dir's imports/ proves isolation below
        os.makedirs(os.path.join(cls.tmp, "imports"), exist_ok=True)
        with open(os.path.join(cls.tmp, "imports", "only-here.csv"), "w", encoding="utf-8") as f:
            f.write("Symbol,Qty\nX,1\n")
        cls.port = _free_port()
        cls.base = "http://127.0.0.1:%d" % cls.port
        env = dict(os.environ)
        env.pop("GEMINI_API_KEY", None)
        env["FF_NO_DOTENV"] = "1"
        cls.proc = subprocess.Popen(
            [sys.executable, SERVER, "--port", str(cls.port),
             "--data-dir", cls.tmp, "--no-browser"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
        for _ in range(50):
            try:
                with urllib.request.urlopen(cls.base + "/api/data", timeout=1):
                    break
            except Exception:
                time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except Exception:
            cls.proc.kill()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_accounts_start_empty(self):
        st, body = _req("GET", self.base + "/api/invest/accounts")
        self.assertEqual(st, 200)
        self.assertEqual(body, [])  # no seeded example/personal accounts

    def test_persons_start_empty(self):
        st, body = _req("GET", self.base + "/api/invest/persons")
        self.assertEqual(st, 200)
        self.assertEqual(body["persons"], [])

    def test_summary_is_zero(self):
        st, body = _req("GET", self.base + "/api/invest/summary")
        self.assertEqual(st, 200)
        self.assertEqual(body["total"], 0.0)
        self.assertEqual(body["per_account"], {})

    def test_tokens_empty_without_accounts(self):
        st, body = _req("GET", self.base + "/api/invest/tokens")
        self.assertEqual(st, 200)
        self.assertEqual(body, {})

    def test_invest_page_has_onboarding_hero(self):
        st, body, ctype = _raw("GET", self.base + "/invest")
        self.assertEqual(st, 200)
        self.assertIn(b'id="onboarding"', body)
        self.assertIn(b"Set up your investments", body)
        self.assertIn(b"Connect a broker", body)

    def test_imports_isolated_to_data_dir(self):
        st, body = _req("GET", self.base + "/api/invest/imports")
        self.assertEqual(st, 200)
        # sees ONLY the file in <data-dir>/imports — never the real repo imports/
        self.assertEqual(body["csv"], ["only-here.csv"])


class AccountCrudTests(unittest.TestCase):
    """Create / edit / delete accounts over HTTP, including the holdings-block
    on delete and the ?force=1 override (D2)."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="fft-crud-")
        cls.port = _free_port()
        cls.base = "http://127.0.0.1:%d" % cls.port
        env = dict(os.environ)
        env.pop("GEMINI_API_KEY", None)
        env["FF_NO_DOTENV"] = "1"
        cls.proc = subprocess.Popen(
            [sys.executable, SERVER, "--port", str(cls.port),
             "--data-dir", cls.tmp, "--no-browser"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
        for _ in range(50):
            try:
                with urllib.request.urlopen(cls.base + "/api/data", timeout=1):
                    break
            except Exception:
                time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except Exception:
            cls.proc.kill()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_crud_lifecycle(self):
        # create
        st, acct = _req("POST", self.base + "/api/invest/accounts",
                        {"id": "kite-1", "broker_type": "kite", "label": "My Kite", "owner": "Jordan"})
        self.assertEqual(st, 200)
        self.assertEqual(acct["broker_type"], "kite")
        self.assertEqual(acct["asset_class"], "stocks")
        # appears in the registry
        st, accts = _req("GET", self.base + "/api/invest/accounts")
        self.assertTrue(any(a["id"] == "kite-1" for a in accts))
        # a new owner propagates to finances persons + the persons union
        st, data = _req("GET", self.base + "/api/data")
        self.assertIn("Jordan", data["settings"]["persons"])
        st, p = _req("GET", self.base + "/api/invest/persons")
        self.assertIn("Jordan", p["persons"])
        # edit label + owner
        st, upd = _req("POST", self.base + "/api/invest/accounts/kite-1",
                       {"label": "Renamed", "owner": "Sam"})
        self.assertEqual(st, 200)
        self.assertEqual(upd["label"], "Renamed")
        self.assertEqual(upd["owner"], "Sam")
        # duplicate id / bad broker type / bad id all 400
        st, _ = _req("POST", self.base + "/api/invest/accounts", {"id": "kite-1", "broker_type": "kite"})
        self.assertEqual(st, 400)
        st, _ = _req("POST", self.base + "/api/invest/accounts", {"id": "x-1", "broker_type": "nope"})
        self.assertEqual(st, 400)
        st, _ = _req("POST", self.base + "/api/invest/accounts", {"id": "Bad Id", "broker_type": "kite"})
        self.assertEqual(st, 400)
        # holdings block delete unless forced
        _req("POST", self.base + "/api/invest/manual",
             {"account": "kite-1", "rows": [{"symbol": "A", "quantity": 1, "avg_price": 10, "last_price": 10}]})
        st, e = _req("DELETE", self.base + "/api/invest/accounts/kite-1")
        self.assertEqual(st, 400)
        self.assertIn("holding", e["error"].lower())
        # force delete removes the account (and its holdings)
        st, r = _req("DELETE", self.base + "/api/invest/accounts/kite-1?force=1")
        self.assertEqual(st, 200)
        st, accts = _req("GET", self.base + "/api/invest/accounts")
        self.assertFalse(any(a["id"] == "kite-1" for a in accts))

    def test_delete_unknown_account_400(self):
        st, e = _req("DELETE", self.base + "/api/invest/accounts/ghost-1")
        self.assertEqual(st, 400)
        self.assertIn("error", e)

    def test_overlong_account_id_rejected(self):
        # JOB-5 fix: an id over 40 chars is refused server-side with a clear message
        # (previously accepted, blowing out the Accounts-table width). A 40-char id
        # is still fine.
        long_id = "m" + "a" * 40  # 41 chars
        st, e = _req("POST", self.base + "/api/invest/accounts",
                     {"id": long_id, "broker_type": "manual"})
        self.assertEqual(st, 400)
        self.assertIn("40", e["error"])
        st, ok = _req("POST", self.base + "/api/invest/accounts",
                      {"id": "m" + "a" * 39, "broker_type": "manual"})  # exactly 40
        self.assertEqual(st, 200)


class InvestTokensHttpTests(unittest.TestCase):
    """GET /api/invest/tokens over HTTP — unconfigured / configured-but-stale /
    Upstox long-lived Analytics Token branches (findings/d-demo-tests.md: this
    route was never hit over HTTP before). All env values below are obviously
    fake and only ever compared, never sent anywhere."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="fft-tokens-")
        cls.port = _free_port()
        cls.base = "http://127.0.0.1:%d" % cls.port
        env = dict(os.environ)
        env.pop("GEMINI_API_KEY", None)
        env["FF_NO_DOTENV"] = "1"
        env["KITE_TOK_CONF_API_KEY"] = "fake-kite-key"
        env["UPSTOX_TOK_LONGLIVED_API_KEY"] = "fake-upstox-key"
        env["UPSTOX_TOK_LONGLIVED_ANALYTICS_TOKEN"] = "fake-analytics-token"
        cls.proc = subprocess.Popen(
            [sys.executable, SERVER, "--port", str(cls.port),
             "--data-dir", cls.tmp, "--no-browser"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
        for _ in range(50):
            try:
                with urllib.request.urlopen(cls.base + "/api/data", timeout=1):
                    break
            except Exception:
                time.sleep(0.2)
        for spec in ({"id": "kite-tok-unconf", "broker_type": "kite"},
                     {"id": "kite-tok-conf", "broker_type": "kite"},
                     {"id": "upstox-tok-longlived", "broker_type": "upstox"}):
            _req("POST", cls.base + "/api/invest/accounts", spec)

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except Exception:
            cls.proc.kill()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_tokens_unconfigured_account(self):
        st, body = _req("GET", self.base + "/api/invest/tokens")
        self.assertEqual(st, 200)
        self.assertEqual(body["kite-tok-unconf"],
                         {"kind": "kite", "configured": False,
                          "token_fresh": False, "long_lived": False})

    def test_tokens_configured_without_fresh_token(self):
        st, body = _req("GET", self.base + "/api/invest/tokens")
        self.assertEqual(st, 200)
        self.assertEqual(body["kite-tok-conf"],
                         {"kind": "kite", "configured": True,
                          "token_fresh": False, "long_lived": False})

    def test_tokens_upstox_long_lived_analytics_token_counts_as_fresh(self):
        st, body = _req("GET", self.base + "/api/invest/tokens")
        self.assertEqual(st, 200)
        self.assertEqual(body["upstox-tok-longlived"],
                         {"kind": "upstox", "configured": True,
                          "token_fresh": True, "long_lived": True})


class OAuthAndSyncTests(unittest.TestCase):
    """OAuth login/callback (/auth/<kite|upstox>/<account>/<login|callback>)
    and the broker-pull sync endpoint (POST /api/invest/sync/<account>),
    exercised over real HTTP against an IN-PROCESS server (see
    _boot_inprocess_server above) so investlib.brokers' network-calling
    functions can be mocked — findings/d-demo-tests.md flagged both routes as
    having zero test coverage at any layer. This class must never make a real
    broker/NSE network call; every "success" path replaces the actual
    network-touching brokers function with a mock."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="fft-oauth-")
        cls.port = _free_port()
        cls.base = "http://127.0.0.1:%d" % cls.port
        cls.srv, cls.httpd, cls.thread = _boot_inprocess_server(cls.tmp, cls.port)
        for _ in range(50):
            try:
                with urllib.request.urlopen(cls.base + "/api/data", timeout=1):
                    break
            except Exception:
                time.sleep(0.1)
        from investlib import brokers
        cls.brokers = brokers
        # One fake account per scenario so tests can never collide with each other.
        for spec in ({"id": "kite-oauth-a", "broker_type": "kite"},
                     {"id": "kite-oauth-b", "broker_type": "kite"},
                     {"id": "upstox-oauth-a", "broker_type": "upstox"},
                     {"id": "upstox-oauth-noenv", "broker_type": "upstox"},
                     {"id": "kite-sync-a", "broker_type": "kite"},
                     {"id": "kite-sync-extras", "broker_type": "kite"}):
            _req("POST", cls.base + "/api/invest/accounts", spec)

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)
        cls.srv.DATA_DIR = None  # restore the module global server.py sets in main()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    # ---- GET /auth/<kind>/<account>/login ---------------------------------

    def test_login_success_redirects_to_mocked_broker_url(self):
        with mock.patch.object(self.brokers, "login_url",
                               return_value="https://kite.example.invalid/connect/login?fake=1"):
            st, loc, _ = _req_no_redirect(self.base + "/auth/kite/kite-oauth-a/login")
        self.assertEqual(st, 302)
        self.assertEqual(loc, "https://kite.example.invalid/connect/login?fake=1")

    def test_login_unknown_account_is_a_guided_error(self):
        st, loc, body = _req_no_redirect(self.base + "/auth/kite/kite-oauth-ghost/login")
        self.assertIsNone(loc)
        # invest_api._auth has no ValueError->400 narrowing like the POST routes do
        # (falls into handle_get's generic except -> 500) — see report, not fixed here.
        self.assertEqual(st, 500)
        self.assertIn("kite-oauth-ghost", body["error"])

    def test_login_missing_env_keys_is_a_guided_error(self):
        # Upstox only needs _env() to build the login URL (no optional-extras
        # import in the way), so this cleanly isolates the "missing .env keys"
        # message from the separate "missing kiteconnect/pyotp extras" message
        # covered by the sync test below.
        st, loc, body = _req_no_redirect(self.base + "/auth/upstox/upstox-oauth-noenv/login")
        self.assertIsNone(loc)
        self.assertEqual(st, 500)
        self.assertIn("UPSTOX_OAUTH_NOENV_API_KEY", body["error"])
        self.assertIn(".env", body["error"])

    def test_auth_malformed_path_404(self):
        st, body = _req("GET", self.base + "/auth/kite/onlyone")
        self.assertEqual(st, 404)
        self.assertIn("bad auth path", body["error"])

    def test_auth_unknown_step_404(self):
        st, body = _req("GET", self.base + "/auth/kite/kite-oauth-a/frobnicate")
        self.assertEqual(st, 404)

    # ---- GET /auth/<kind>/<account>/callback -------------------------------

    def test_callback_success_kite_saves_token_and_redirects(self):
        def fake_exchange(account_id, request_token):
            self.assertEqual(request_token, "faketoken123")
            self.brokers.save_token(account_id, "fake-access-token")

        with mock.patch.object(self.brokers, "kite_exchange", side_effect=fake_exchange) as m_ex, \
                mock.patch.object(self.brokers, "sync", return_value={}) as m_sync:
            st, loc, _ = _req_no_redirect(
                self.base + "/auth/kite/kite-oauth-b/callback?request_token=faketoken123")
        self.assertEqual(st, 302)
        self.assertEqual(loc, "/invest")
        m_ex.assert_called_once_with("kite-oauth-b", "faketoken123")
        m_sync.assert_called_once_with("kite-oauth-b")
        # the token really landed in the store, not just a mock call record
        st, body = _req("GET", self.base + "/api/invest/tokens")
        self.assertTrue(body["kite-oauth-b"]["token_fresh"])

    def test_callback_success_upstox_saves_token_and_redirects(self):
        def fake_exchange(account_id, code):
            self.assertEqual(code, "fakecode456")
            self.brokers.save_token(account_id, "fake-access-token")

        with mock.patch.object(self.brokers, "upstox_exchange", side_effect=fake_exchange) as m_ex, \
                mock.patch.object(self.brokers, "sync", return_value={}) as m_sync:
            st, loc, _ = _req_no_redirect(
                self.base + "/auth/upstox/upstox-oauth-a/callback?code=fakecode456")
        self.assertEqual(st, 302)
        self.assertEqual(loc, "/invest")
        m_ex.assert_called_once_with("upstox-oauth-a", "fakecode456")
        m_sync.assert_called_once_with("upstox-oauth-a")

    def test_callback_unknown_broker_kind_404(self):
        st, loc, body = _req_no_redirect(
            self.base + "/auth/robinhood/kite-oauth-a/callback?code=x")
        self.assertIsNone(loc)
        self.assertEqual(st, 404)
        self.assertIn("robinhood", body["error"])

    def test_callback_missing_request_token_is_a_guided_error(self):
        # kite_exchange is deliberately NOT mocked here: query["request_token"]
        # raises KeyError before brokers.kite_exchange is ever called, so this
        # is real behaviour, not a mock artifact.
        st, loc, body = _req_no_redirect(self.base + "/auth/kite/kite-oauth-a/callback")
        self.assertIsNone(loc)
        self.assertEqual(st, 500)
        self.assertIn("error", body)

    def test_callback_missing_code_is_a_guided_error(self):
        st, loc, body = _req_no_redirect(self.base + "/auth/upstox/upstox-oauth-a/callback")
        self.assertIsNone(loc)
        self.assertEqual(st, 500)
        self.assertIn("error", body)

    def test_callback_bad_request_token_surfaces_broker_rejection(self):
        with mock.patch.object(self.brokers, "kite_exchange",
                               side_effect=ValueError("invalid request_token")):
            st, loc, body = _req_no_redirect(
                self.base + "/auth/kite/kite-oauth-a/callback?request_token=bad")
        self.assertIsNone(loc)
        self.assertEqual(st, 500)
        self.assertIn("invalid request_token", body["error"])

    def test_callback_unknown_account_surfaces_sync_error_after_exchange(self):
        # kite_exchange itself doesn't check the account registry; the
        # follow-up brokers.sync(account_id) call does — sync is real
        # (unmocked) here on purpose to prove that path.
        with mock.patch.object(self.brokers, "kite_exchange", return_value=None):
            st, loc, body = _req_no_redirect(
                self.base + "/auth/kite/kite-oauth-ghost/callback?request_token=x")
        self.assertIsNone(loc)
        self.assertEqual(st, 500)
        self.assertIn("kite-oauth-ghost", body["error"])

    # ---- POST /api/invest/sync/<account> -----------------------------------

    def test_sync_success_mocked_broker_layer(self):
        with mock.patch.object(self.brokers, "sync", return_value={"kite-sync-a": 3}) as m:
            st, body = _req("POST", self.base + "/api/invest/sync/kite-sync-a")
        self.assertEqual(st, 200)
        self.assertEqual(body, {"kite-sync-a": 3})
        m.assert_called_once_with("kite-sync-a")

    def test_sync_unknown_account_400(self):
        st, body = _req("POST", self.base + "/api/invest/sync/ghost-no-such-account")
        self.assertEqual(st, 400)
        self.assertIn("ghost-no-such-account", body["error"])

    def test_sync_missing_extras_degrades_with_guided_error(self):
        # A fresh token must exist first, or kite_sync fails on the (unrelated)
        # "no token" check before ever reaching the kiteconnect import. Forcing
        # kiteconnect "absent" via sys.modules keeps this deterministic
        # regardless of whether the host actually has it installed (mirrors
        # tests/test_investlib.py::TestMissingExtras).
        self.brokers.save_token("kite-sync-extras", "fake-access-token")
        with mock.patch.dict(sys.modules, {"kiteconnect": None}):
            st, body = _req("POST", self.base + "/api/invest/sync/kite-sync-extras")
        self.assertEqual(st, 500)
        self.assertIn("requirements-invest.txt", body["error"])


class FoldEndpointTests(unittest.TestCase):
    """The HTTP surface only; the sync itself is covered in test_fold_sync.py."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="fft-fold-http-")
        cls.srv, cls.httpd, cls.thread = _boot_inprocess_server(cls.tmp, _free_port())
        cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
        cls.srv.fold_sync.DATA_DIR = cls.tmp

    @classmethod
    def tearDownClass(cls):
        cls.srv.fold_sync.DATA_DIR = None
        cls.httpd.shutdown()
        cls.httpd.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_records_load_and_save_with_fold_off_or_broken(self):
        folder = os.path.join(self.tmp, "fold")
        os.makedirs(folder, exist_ok=True)
        with open(os.path.join(folder, "status.json"), "w", encoding="utf-8") as f:
            f.write("not json")
        status, doc = _req("GET", self.base + "/api/data")
        self.assertEqual(status, 200)
        doc.setdefault("settings", {})["currency"] = "INR"
        self.assertEqual(_put_data(self.base + "/api/data", doc)[0], 200)
        self.assertFalse(_req("GET", self.base + "/api/fold/status")[1]["enabled"])

    def test_app_runs_when_fold_support_is_missing(self):
        real, self.srv.fold_sync = self.srv.fold_sync, None
        try:
            self.assertEqual(_req("GET", self.base + "/api/data")[0], 200)
            self.assertEqual(_req("GET", self.base + "/api/fold/status")[0], 404)
        finally:
            self.srv.fold_sync = real

    def test_import_reads_the_saved_snapshot_without_a_fold_sign_in(self):
        folder = os.path.join(self.tmp, "fold")
        os.makedirs(folder, exist_ok=True)
        with open(os.path.join(folder, "import.json"), "w", encoding="utf-8") as f:
            json.dump({"asOf": "2030-01-31", "owner": "Asha", "items": [
                {"id": "b1", "kind": "bank", "label": "Demo Bank", "value": 10}]}, f)
        _req("POST", self.base + "/api/fold/enabled", {"enabled": False})
        status, info = _req("GET", self.base + "/api/fold/snapshot")
        self.assertEqual((status, info["present"], info["asOf"], info["stale"]), (200, True, "2030-01-31", False))
        status, report = _req("POST", self.base + "/api/fold/import", {})
        self.assertEqual((status, len(report["added"])), (200, 1))
        rows = _req("GET", self.base + "/api/data")[1]["portfolio"]
        self.assertEqual([r["source"] for r in rows if r["category"] == "Demo Bank"], ["fold"])
        # Repeating it, as a scheduled refresh would, changes nothing.
        status, again = self.srv.import_fold_snapshot()
        self.assertEqual((status, again["added"], again["updated"]), (200, [], []))
        # The command a scheduler runs prints counts and succeeds.
        out = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server.py"),
                              "--data-dir", self.tmp, "--import-fold-snapshot"], capture_output=True, text=True, timeout=60)
        self.assertEqual((out.returncode, out.stderr), (0, ""))
        self.assertIn("unchanged", out.stdout)
        os.remove(os.path.join(folder, "import.json"))
        self.assertEqual(_req("GET", self.base + "/api/fold/snapshot")[1], {"present": False})
        self.assertEqual(_req("POST", self.base + "/api/fold/import", {})[0], 404)

    def test_import_does_not_need_the_sync_module(self):
        folder = os.path.join(self.tmp, "fold")
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, "import.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"asOf": "2030-01-31", "owner": "Asha", "items": []}, f)
        real, self.srv.fold_sync = self.srv.fold_sync, None
        try:
            self.assertEqual(_req("POST", self.base + "/api/fold/import", {})[0], 200)
        finally:
            self.srv.fold_sync = real
            os.remove(path)

    def test_uploaded_page_is_downloaded_sandboxed(self):
        _raw("POST", self.base + "/api/upload?name=page.html", body=b"<script>1</script>")
        with urllib.request.urlopen(self.base + "/files/page.html", timeout=10) as resp:
            self.assertTrue(resp.headers["Content-Disposition"].startswith("attachment"))
            self.assertEqual(resp.headers["Content-Security-Policy"], "sandbox")

    def test_malformed_body_is_a_400(self):
        status, _, _ = _raw("POST", self.base + "/api/fetch-goal-price", body=b"{nope", ctype="application/json")
        self.assertIn(status, (400, 503))   # 503 when no Gemini key is configured

    def test_blank_install_is_not_connected(self):
        status, body = _req("GET", self.base + "/api/fold/status")
        self.assertEqual((status, body["connected"], body["daily"], body["lastSync"]), (200, False, False, None))

    def test_sync_without_sign_in_explains(self):
        _req("POST", self.base + "/api/fold/enabled", {"enabled": True})
        status, body = _req("POST", self.base + "/api/fold/sync", {})
        self.assertEqual(status, 502)
        self.assertIn("Not signed in", body["error"])

    def test_cross_origin_post_is_rejected(self):
        status, _ = _req("POST", self.base + "/api/fold/disconnect", {},
                         headers={"Origin": "http://example.invalid"})
        self.assertEqual(status, 403)

    def test_callback_with_unknown_state_fails_closed(self):
        status, location = _req_no_redirect(self.base + "/auth/fold/callback?code=x&state=y")[:2]
        self.assertEqual(status, 302)
        self.assertIn("fold=failed", location)


class InvestLockTests(unittest.TestCase):
    """Writes under /api/invest and broker callbacks rewrite whole files, one at a time."""

    def test_a_delete_waits_while_another_write_holds_the_lock(self):
        import server
        httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        done = threading.Event()
        url = "http://127.0.0.1:%d/api/invest/nothing-here" % httpd.server_address[1]

        def delete():
            _req("DELETE", url)
            done.set()

        try:
            with server.INVEST_LOCK:
                threading.Thread(target=delete, daemon=True).start()
                self.assertFalse(done.wait(0.5))
            self.assertTrue(done.wait(5))
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_delete_and_callback_wait_for_the_lock(self):
        import server
        source = open(server.__file__, encoding="utf-8").read()
        for call in ("invest_api.handle_post(", "invest_api.handle_delete("):
            before = source[:source.index(call)]
            self.assertIn("with INVEST_LOCK", before[-200:], call)
        auth = source[source.index('if path.startswith("/auth/"):'):]
        self.assertIn("with INVEST_LOCK", auth[:200])


if __name__ == "__main__":
    unittest.main(verbosity=2)
