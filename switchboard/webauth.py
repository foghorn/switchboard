"""Sign-in for the web pages: an admin client key, then a signed session cookie.

The cookie holds the client's name, an expiry and a fingerprint of its key,
signed with a secret kept in state_dir/session.key (so sessions survive a
restart). It stops working when it expires, when the client is removed or
loses admin, or when its key changes. Scripts can keep sending the key itself
as a bearer token instead.

Cookie-authenticated requests that change something must carry the
X-Switchboard-UI header. A cross-site form can't add a custom header, and the
cookie is SameSite=Strict as well.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import time
from pathlib import Path

from starlette.requests import Request

from .config import Client

log = logging.getLogger("switchboard")

COOKIE = "switchboard_session"
LIFETIME = 30 * 24 * 3600
UI_HEADER = "x-switchboard-ui"


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _fingerprint(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()[:16]


class Auth:
    def __init__(self, engine) -> None:
        self.engine = engine
        self.secret = self._load_secret(Path(engine.cfg.server.state_dir) / "session.key")

    @staticmethod
    def _load_secret(path: Path) -> bytes:
        try:
            data = path.read_bytes()
            if len(data) >= 32:
                return data
        except OSError:
            pass
        data = secrets.token_bytes(32)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(data)
        except OSError as e:
            log.warning("could not save %s (%s); web sessions end when Switchboard restarts", path, e)
        return data

    def _client_for_key(self, token: str) -> Client | None:
        found = None
        for c in self.engine.cfg.clients:
            if token and hmac.compare_digest(c.key.encode(), token.encode()):
                found = c
        return found

    # -- cookies ---------------------------------------------------------------

    def issue(self, client: Client) -> str:
        payload = json.dumps({"c": client.name, "f": _fingerprint(client.key), "e": int(time.time()) + LIFETIME},
                             separators=(",", ":")).encode()
        sig = hmac.new(self.secret, payload, hashlib.sha256).digest()
        return f"{_b64(payload)}.{_b64(sig)}"

    def _from_cookie(self, value: str) -> Client | None:
        try:
            p, s = value.split(".", 1)
            payload, sig = _unb64(p), _unb64(s)
        except (ValueError, TypeError):
            return None
        if not hmac.compare_digest(hmac.new(self.secret, payload, hashlib.sha256).digest(), sig):
            return None
        try:
            data = json.loads(payload)
        except ValueError:
            return None
        if not isinstance(data, dict) or data.get("e", 0) < time.time():
            return None
        for c in self.engine.cfg.clients:
            if c.name == data.get("c"):
                if c.admin and hmac.compare_digest(_fingerprint(c.key), str(data.get("f", ""))):
                    return c
                return None
        return None

    def cookie_header(self, request: Request, value: str, max_age: int = LIFETIME) -> str:
        secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
        return (f"{COOKIE}={value}; Max-Age={max_age}; Path=/; HttpOnly; SameSite=Strict"
                + ("; Secure" if secure else ""))

    # -- who is asking -----------------------------------------------------------

    def login(self, key: str) -> tuple[Client | None, str | None]:
        client = self._client_for_key(key.strip())
        if client is None:
            return None, "That key isn't in switchboard.yml."
        if not client.admin:
            return None, "That key works, but it isn't an admin key."
        return client, None

    def who(self, request: Request) -> tuple[Client | None, str, str | None]:
        """(admin client, how they signed in, problem). The problem is a message for 401/403."""
        auth = request.headers.get("authorization", "")
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else request.headers.get("x-api-key", "")
        if token:
            client = self._client_for_key(token)
            if client is None:
                return None, "key", "Enter an admin key."
            if not client.admin:
                return None, "key", "That key works, but it isn't an admin key."
            return client, "key", None
        cookie = request.cookies.get(COOKIE)
        if cookie:
            client = self._from_cookie(cookie)
            if client is not None:
                if request.method not in ("GET", "HEAD") and request.headers.get(UI_HEADER) != "1":
                    return None, "cookie", "This request didn't come from the Switchboard pages."
                return client, "cookie", None
        return None, "none", "Sign in with an admin key."


def auth_for(engine) -> Auth:
    a = getattr(engine, "_web_auth", None)
    if a is None:
        a = engine._web_auth = Auth(engine)
    return a
