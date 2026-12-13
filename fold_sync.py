"""Read-only sync from the Fold MCP server (https://mcp.fold.money/mcp).

Stdlib only. The person signs in on Fold's own page (OAuth with PKCE); this
module never sees their phone number or one-time code. It only calls the read
tools listed in READ_TOOLS, and keeps tokens and the snapshot under
``<data-dir>/fold/``, which is gitignored with the rest of the data folder.
Nothing from the app's records is sent to Fold.

It does not write into finances.json.

Fold is an optional add-on and is off until the person turns it on. With it off,
failing or deleted, the rest of the app is unaffected, and a failed sync keeps
the last saved data.
"""

import base64
import hashlib
import json
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from atomic_write import atomic_write_json

BASE_URL = "https://mcp.fold.money"
SCOPE = "mcp:read offline_access"
PROTOCOL_VERSION = "2025-06-18"
TIMEOUT = 30
MAX_PAGES = 40
DAY_SECONDS = 24 * 60 * 60

# Balances, investments and spending. Anything not named here is never called,
# so Fold's write tools are out of reach even though the server offers them.
READ_TOOLS = (
    "get_net_worth", "get_net_worth_history", "get_cash_on_hand", "list_custom_entries",
    "list_bank_accounts", "get_total_balance", "list_credit_cards",
    "list_fixed_deposits", "get_epf", "get_ppf", "get_nps",
    "get_stocks_portfolio_summary", "list_stock_holdings", "list_stock_transactions",
    "get_mf_portfolio_summary", "list_mf_holdings", "list_mf_transactions",
    "list_transactions", "get_spending_summary",
    "list_recurring_expenses", "list_upcoming_recurring_cycles",
)

DATA_DIR = None  # set by server.main()
_lock = threading.RLock()
_pending = {}  # OAuth state -> what the callback needs


class FoldError(Exception):
    """A failure with a message that is safe to show on the page."""


# ---------- storage ----------

def _dir():
    if not DATA_DIR:
        raise FoldError("Fold sync is not set up for this server.")
    path = os.path.join(DATA_DIR, "fold")
    os.makedirs(path, exist_ok=True)
    return path


def _load(name):
    try:
        with open(os.path.join(_dir(), name), "r", encoding="utf-8") as f:
            value = json.load(f)
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _save(name, value):
    path = os.path.join(_dir(), name)
    atomic_write_json(path, value)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def _remove(name):
    try:
        os.remove(os.path.join(_dir(), name))
    except FileNotFoundError:
        pass


# ---------- HTTP ----------

def _http(url, data, headers):
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as res:
            return res.status, res.headers, res.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()
    except (urllib.error.URLError, OSError):
        raise FoldError("Could not reach Fold. Check the connection and try again.")


def _oauth_post(path, fields, as_json=False):
    if as_json:
        body, ctype = json.dumps(fields).encode("utf-8"), "application/json"
    else:
        body, ctype = urllib.parse.urlencode(fields).encode("utf-8"), "application/x-www-form-urlencoded"
    status, _, raw = _http(BASE_URL + path, body, {"Content-Type": ctype, "Accept": "application/json"})
    try:
        reply = json.loads(raw.decode("utf-8"))
    except ValueError:
        reply = {}
    if status >= 300 or not isinstance(reply, dict):
        raise FoldError("Fold refused the sign-in request (HTTP %d)." % status)
    return reply


# ---------- OAuth ----------

def _require_enabled():
    if not _load("status.json").get("enabled"):
        raise FoldError("Fold is turned off.")


def set_enabled(enabled):
    """Off stops every call to Fold. The sign-in and saved data are kept."""
    with _lock:
        saved = _load("status.json")
        saved["enabled"] = bool(enabled)
        if not enabled:
            saved["last_error"] = None
            _pending.clear()
        _save("status.json", saved)
        return status()


def start_sign_in(redirect_uri):
    """Register this install with Fold if needed and return the sign-in URL."""
    with _lock:
        _require_enabled()
        client = _load("client.json")
        if client.get("redirect_uri") != redirect_uri or not client.get("client_id"):
            reply = _oauth_post("/oauth/register", {
                "client_name": "Family Finance (local)",
                "redirect_uris": [redirect_uri],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
                "scope": SCOPE,
            }, as_json=True)
            if not reply.get("client_id"):
                raise FoldError("Fold did not return a client id.")
            client = {"client_id": reply["client_id"], "redirect_uri": redirect_uri}
            _save("client.json", client)
        verifier = secrets.token_urlsafe(64)
        challenge = base64.urlsafe_b64encode(
            hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
        state = secrets.token_urlsafe(24)
        _pending.clear()
        _pending[state] = {"verifier": verifier, "client": client, "at": time.time()}
        return BASE_URL + "/oauth/authorize?" + urllib.parse.urlencode({
            "response_type": "code", "client_id": client["client_id"],
            "redirect_uri": redirect_uri, "scope": SCOPE, "state": state,
            "code_challenge": challenge, "code_challenge_method": "S256",
            "resource": BASE_URL,
        })


def _store_tokens(reply, client_id, previous_refresh=None):
    if not reply.get("access_token"):
        raise FoldError("Fold did not return an access token.")
    _save("auth.json", {
        "client_id": client_id,
        "access_token": reply["access_token"],
        "refresh_token": reply.get("refresh_token") or previous_refresh,
        "expires_at": time.time() + float(reply.get("expires_in") or 3600),
    })


def finish_sign_in(code, state):
    with _lock:
        pending = _pending.pop(state or "", None)
        if not pending or not code or time.time() - pending["at"] > 900:
            raise FoldError("This sign-in link is no longer valid. Start again from the app.")
        client = pending["client"]
        reply = _oauth_post("/oauth/token", {
            "grant_type": "authorization_code", "code": code,
            "redirect_uri": client["redirect_uri"], "client_id": client["client_id"],
            "code_verifier": pending["verifier"], "resource": BASE_URL,
        })
        _store_tokens(reply, client["client_id"])


def _access_token(force_refresh=False):
    auth = _load("auth.json")
    if not auth.get("access_token"):
        raise FoldError("Not signed in to Fold.")
    if not force_refresh and auth.get("expires_at", 0) - time.time() > 60:
        return auth["access_token"]
    if not auth.get("refresh_token"):
        raise FoldError("The Fold sign-in expired. Connect again.")
    reply = _oauth_post("/oauth/token", {
        "grant_type": "refresh_token", "refresh_token": auth["refresh_token"],
        "client_id": auth.get("client_id", ""), "resource": BASE_URL,
    })
    _store_tokens(reply, auth.get("client_id", ""), auth["refresh_token"])
    return reply["access_token"]


def disconnect(delete_data=True):
    with _lock:
        auth = _load("auth.json")
        token = auth.get("refresh_token") or auth.get("access_token")
        revoked = False
        if token:
            try:
                _oauth_post("/oauth/revoke", {"token": token, "client_id": auth.get("client_id", "")})
                revoked = True
            except FoldError:
                pass
        _remove("auth.json")
        if delete_data:
            enabled = bool(_load("status.json").get("enabled"))
            _remove("snapshot.json")
            _save("status.json", {"enabled": enabled})
        _pending.clear()
        return {"revoked": revoked}


# ---------- MCP ----------

def _read_message(headers, raw, request_id):
    """A Streamable HTTP reply is either one JSON object or an SSE stream."""
    text = raw.decode("utf-8", "replace")
    if "text/event-stream" in (headers.get("Content-Type") or ""):
        chunks, data = [], []
        for line in text.split("\n"):
            line = line.rstrip("\r")
            if line.startswith("data:"):
                data.append(line[5:].lstrip(" "))
            elif not line and data:
                chunks.append("\n".join(data))
                data = []
        if data:
            chunks.append("\n".join(data))
    else:
        chunks = [text]
    for chunk in chunks:
        try:
            message = json.loads(chunk)
        except ValueError:
            continue
        if isinstance(message, dict) and message.get("id") == request_id:
            return message
    raise FoldError("Fold sent a reply this app could not read.")


class _Session:
    def __init__(self):
        self.session_id = None
        self.next_id = 0
        self.refreshed = False

    def _post(self, payload):
        while True:
            headers = {
                "Authorization": "Bearer " + _access_token(),
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                "MCP-Protocol-Version": PROTOCOL_VERSION,
            }
            if self.session_id:
                headers["Mcp-Session-Id"] = self.session_id
            status, res_headers, raw = _http(BASE_URL + "/mcp", json.dumps(payload).encode("utf-8"), headers)
            if status == 401 and not self.refreshed:
                self.refreshed = True
                _access_token(force_refresh=True)
                continue
            if status == 401:
                raise FoldError("Fold rejected the sign-in. Connect again.")
            if status == 403:
                raise FoldError("Fold refused access. Fold MCP needs a Fold Plus or Believer plan.")
            if status >= 300:
                raise FoldError("Fold returned HTTP %d." % status)
            if res_headers.get("Mcp-Session-Id"):
                self.session_id = res_headers.get("Mcp-Session-Id")
            return res_headers, raw

    def request(self, method, params=None):
        self.next_id += 1
        payload = {"jsonrpc": "2.0", "id": self.next_id, "method": method}
        if params is not None:
            payload["params"] = params
        headers, raw = self._post(payload)
        message = _read_message(headers, raw, self.next_id)
        if message.get("error"):
            raise FoldError("Fold could not complete %s." % method)
        return message.get("result") or {}

    def open(self):
        self.request("initialize", {
            "protocolVersion": PROTOCOL_VERSION, "capabilities": {},
            "clientInfo": {"name": "family-finance-app", "version": "1"},
        })
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})


def _tool_value(result):
    """The data a tool returned: structured content, else its text parsed as JSON."""
    if result.get("structuredContent") is not None:
        return result["structuredContent"]
    texts = [c.get("text", "") for c in result.get("content") or [] if c.get("type") == "text"]
    joined = "\n".join(texts)
    try:
        return json.loads(joined)
    except ValueError:
        return joined


def _next_cursor(value):
    if isinstance(value, dict):
        for key in ("next_cursor", "nextCursor"):
            if value.get(key):
                return value[key]
    return None


def _call(session, tool):
    """All pages of one read tool."""
    takes_cursor = "cursor" in ((tool.get("inputSchema") or {}).get("properties") or {})
    pages, arguments = [], {}
    for _ in range(MAX_PAGES):
        result = session.request("tools/call", {"name": tool["name"], "arguments": arguments})
        if result.get("isError"):
            return {"error": "Fold reported an error for this tool."}
        value = _tool_value(result)
        pages.append(value)
        cursor = _next_cursor(value) if takes_cursor else None
        if not cursor:
            return {"pages": pages}
        arguments = {"cursor": cursor}
    return {"pages": pages, "truncated": True}


def sync():
    """Pull every available read tool into the local snapshot."""
    with _lock:
        _require_enabled()
        try:
            session = _Session()
            session.open()
            listed, params = [], None
            for _ in range(MAX_PAGES):
                result = session.request("tools/list", params)
                listed += result.get("tools") or []
                if not result.get("nextCursor"):
                    break
                params = {"cursor": result["nextCursor"]}
            offered = {t.get("name"): t for t in listed}
            tools, skipped = {}, {}
            for name in READ_TOOLS:
                tool = offered.get(name)
                if not tool:
                    skipped[name] = "not offered by Fold"
                elif (tool.get("annotations") or {}).get("readOnlyHint") is False:
                    skipped[name] = "not marked read-only"
                elif (tool.get("inputSchema") or {}).get("required"):
                    skipped[name] = "needs arguments"
                else:
                    reply = _call(session, tool)
                    if "error" in reply:
                        skipped[name] = reply["error"]
                    else:
                        tools[name] = reply
            if not tools:
                raise FoldError("Fold returned no data.")
        except Exception as raised:
            # Anything unexpected from a remote reply is reported like any other failure.
            e = raised if isinstance(raised, FoldError) else FoldError("Fold sent a reply this app could not read.")
            status_now = _load("status.json")
            status_now["last_error"] = str(e)
            status_now["last_attempt"] = time.time()
            _save("status.json", status_now)
            raise e
        now = time.time()
        # A tool that failed this time keeps the values saved last time.
        previous = _load("snapshot.json").get("tools") or {}
        kept = {name: previous[name] for name in skipped if name in previous}
        _save("snapshot.json", {"synced_at": now, "tools": {**kept, **tools}})
        status_now = _load("status.json")
        status_now.update({"last_sync": now, "last_attempt": now, "last_error": None,
                           "synced_tools": sorted(tools), "skipped": skipped})
        _save("status.json", status_now)
        return status()


def status():
    saved = _load("status.json")
    return {
        "enabled": bool(saved.get("enabled")),
        "connected": bool(_load("auth.json").get("access_token")),
        "daily": bool(saved.get("daily")),
        "lastSync": saved.get("last_sync"),
        "lastError": saved.get("last_error"),
        "syncedTools": saved.get("synced_tools") or [],
        "skipped": saved.get("skipped") or {},
    }


def set_daily(enabled):
    with _lock:
        saved = _load("status.json")
        saved["daily"] = bool(enabled)
        _save("status.json", saved)
        return status()


# ---------- shape report ----------

_FIELD_NAME = re.compile(r"(?=.{1,40}$)[A-Za-z_]+[0-9]{0,2}[A-Za-z_]*$")


def _shape(value):
    """Field names and types only. No values, and keys that could be data
    (anything with digits, spaces or punctuation) are folded into ``*``."""
    if isinstance(value, dict):
        out = {}
        for key, item in value.items():
            out[key if _FIELD_NAME.match(key) else "*"] = _shape(item)
        return out
    if isinstance(value, list):
        merged = None
        for item in value[:50]:
            merged = _merge(merged, _shape(item))
        return [] if merged is None else [merged]
    if isinstance(value, bool):
        return "true/false"
    if isinstance(value, (int, float)):
        return "number"
    if value is None:
        return "empty"
    return "text"


def _merge(a, b):
    if a is None or a == "empty":
        return b
    if isinstance(a, dict) and isinstance(b, dict):
        return {k: _merge(a.get(k), b[k]) if k in b else a[k] for k in list(a) + [k for k in b if k not in a]}
    if isinstance(a, list) and isinstance(b, list):
        return [_merge(a[0] if a else None, b[0])] if b else a
    return a


def shape_report():
    tools = _load("snapshot.json").get("tools") or {}
    return {name: _shape(reply.get("pages") or []) for name, reply in tools.items()}


# ---------- daily refresh ----------

def refresh_if_due(now=None):
    saved = _load("status.json")
    now = time.time() if now is None else now
    if not saved.get("enabled") or not saved.get("daily") or not _load("auth.json").get("access_token"):
        return False
    if now - (saved.get("last_attempt") or 0) < DAY_SECONDS:
        return False
    try:
        sync()
    except FoldError:
        pass  # recorded in status.json and shown on the page
    return True


def start_daily_thread(interval=900):
    """Refresh at most once a day, while the app is running."""
    def loop():
        while True:
            try:
                refresh_if_due()
            except Exception as e:  # never take the server down
                print("  (Fold daily refresh failed: %s)" % type(e).__name__)
            time.sleep(interval)

    threading.Thread(target=loop, daemon=True, name="fold-daily").start()
