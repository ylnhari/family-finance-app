"""Fold sync against a fake Fold server on loopback. Nothing leaves the machine."""

import json
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import fold_sync  # noqa: E402

SECRET_VALUE = "Sample Bank 4321"


class FakeFold(BaseHTTPRequestHandler):
    calls = []
    tokens = []
    expire_next = False

    def log_message(self, *args):
        pass

    def _reply(self, status, body, ctype="application/json", extra=None):
        raw = body.encode("utf-8") if isinstance(body, str) else json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode("utf-8")
        if self.path == "/oauth/register":
            return self._reply(201, {"client_id": "client-1"})
        if self.path == "/oauth/token":
            form = dict(urllib.parse.parse_qsl(raw))
            FakeFold.tokens.append(form)
            return self._reply(200, {"access_token": "access-%d" % len(FakeFold.tokens),
                                     "refresh_token": "refresh-1", "expires_in": 3600})
        if self.path == "/oauth/revoke":
            return self._reply(200, {})
        if FakeFold.expire_next:
            FakeFold.expire_next = False
            return self._reply(401, {})
        message = json.loads(raw)
        if "id" not in message:
            return self._reply(202, "")
        method, params = message["method"], message.get("params") or {}
        if method == "initialize":
            result = {}
        elif method == "tools/list":
            result = {"tools": [
                {"name": "list_bank_accounts", "inputSchema": {"properties": {"cursor": {}}}},
                {"name": "get_epf", "inputSchema": {}},
                {"name": "get_nps", "inputSchema": {"required": ["year"]}},
                {"name": "delete_transaction", "inputSchema": {}},
            ]}
        else:
            FakeFold.calls.append((params["name"], params["arguments"]))
            value = {"accounts": [{"name": SECRET_VALUE, "balance": 12}]}
            if params["name"] == "list_bank_accounts" and not params["arguments"]:
                value["next_cursor"] = "page-2"
            if params["name"] == "get_epf":
                value = {"UAN 1001": {"balance": 5}}
            result = {"content": [{"type": "text", "text": json.dumps(value)}]}
        body = "event: message\ndata: %s\n\n" % json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result})
        self._reply(200, body, "text/event-stream", {"Mcp-Session-Id": "s1"})


class FoldSyncTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), FakeFold)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.real_base = fold_sync.BASE_URL
        fold_sync.BASE_URL = "http://127.0.0.1:%d" % cls.server.server_port

    @classmethod
    def tearDownClass(cls):
        fold_sync.BASE_URL = cls.real_base
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="fft-fold-")
        fold_sync.DATA_DIR = self.dir
        FakeFold.calls, FakeFold.tokens, FakeFold.expire_next = [], [], False

    def tearDown(self):
        fold_sync.DATA_DIR = None
        shutil.rmtree(self.dir, ignore_errors=True)

    def sign_in(self):
        fold_sync.set_enabled(True)
        url = fold_sync.start_sign_in("http://127.0.0.1:1/auth/fold/callback")
        query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
        self.assertEqual(query["code_challenge_method"], "S256")
        fold_sync.finish_sign_in("code-1", query["state"])
        return query

    def test_sign_in_uses_pkce_and_a_one_time_state(self):
        query = self.sign_in()
        self.assertTrue(FakeFold.tokens[0]["code_verifier"])
        self.assertTrue(fold_sync.status()["connected"])
        with self.assertRaises(fold_sync.FoldError):
            fold_sync.finish_sign_in("code-1", query["state"])

    def test_wrong_state_is_refused(self):
        fold_sync.set_enabled(True)
        fold_sync.start_sign_in("http://127.0.0.1:1/auth/fold/callback")
        with self.assertRaises(fold_sync.FoldError):
            fold_sync.finish_sign_in("code-1", "not-the-state")
        self.assertFalse(fold_sync.status()["connected"])

    def test_sync_calls_only_read_tools_and_follows_pages(self):
        self.sign_in()
        result = fold_sync.sync()
        self.assertEqual([c[0] for c in FakeFold.calls],
                         ["list_bank_accounts", "list_bank_accounts", "get_epf"])
        self.assertEqual(FakeFold.calls[1][1], {"cursor": "page-2"})
        self.assertEqual(result["skipped"]["get_nps"], "needs arguments")
        self.assertNotIn("delete_transaction", fold_sync.READ_TOOLS)
        self.assertTrue((Path(self.dir) / "fold" / "snapshot.json").is_file())
        self.assertFalse((Path(self.dir) / "finances.json").exists())

    def test_no_write_tool_is_on_the_list(self):
        for name in fold_sync.READ_TOOLS:
            self.assertTrue(name.startswith(("get_", "list_")), name)

    def test_expired_access_is_refreshed_once(self):
        self.sign_in()
        FakeFold.expire_next = True
        fold_sync.sync()
        self.assertEqual(FakeFold.tokens[-1]["grant_type"], "refresh_token")

    def test_field_names_carry_no_values_or_identifiers(self):
        self.sign_in()
        fold_sync.sync()
        text = json.dumps(fold_sync.shape_report())
        self.assertIn("balance", text)
        for leak in (SECRET_VALUE, "1001", "page-2", "12"):
            self.assertNotIn(leak, text)

    def test_daily_refresh_runs_only_when_due(self):
        self.sign_in()
        self.assertFalse(fold_sync.refresh_if_due())
        fold_sync.set_daily(True)
        self.assertTrue(fold_sync.refresh_if_due())
        self.assertFalse(fold_sync.refresh_if_due())

    def test_off_by_default_and_off_means_no_calls(self):
        self.assertFalse(fold_sync.status()["enabled"])
        with self.assertRaises(fold_sync.FoldError):
            fold_sync.start_sign_in("http://127.0.0.1:1/auth/fold/callback")
        self.sign_in()
        fold_sync.set_daily(True)
        fold_sync.set_enabled(False)
        self.assertFalse(fold_sync.refresh_if_due())
        with self.assertRaises(fold_sync.FoldError):
            fold_sync.sync()
        self.assertEqual(FakeFold.calls, [])

    def test_a_failed_sync_keeps_the_last_saved_data(self):
        self.sign_in()
        fold_sync.sync()
        snapshot = Path(self.dir) / "fold" / "snapshot.json"
        before = snapshot.read_bytes()
        working, fold_sync.BASE_URL = fold_sync.BASE_URL, "http://127.0.0.1:1"
        try:
            with self.assertRaises(fold_sync.FoldError):
                fold_sync.sync()
        finally:
            fold_sync.BASE_URL = working
        self.assertEqual(snapshot.read_bytes(), before)
        self.assertTrue(fold_sync.status()["lastError"])

    def test_disconnect_removes_tokens_and_data(self):
        self.sign_in()
        fold_sync.sync()
        fold_sync.disconnect()
        self.assertFalse(fold_sync.status()["connected"])
        self.assertFalse((Path(self.dir) / "fold" / "snapshot.json").exists())


if __name__ == "__main__":
    unittest.main()
