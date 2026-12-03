"""The web pages: status (/), requests (/inspector) and settings (/settings).

Everything is off unless server.inspector.enabled is true (every route then
answers 404) and needs an admin client: a page asked for without a session
shows the sign-in form instead. Scripts and stylesheets are served without a
session; they hold no data.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime
from importlib import resources
from typing import Any, Callable
from urllib.parse import urlsplit

from pydantic import ValidationError
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from . import __version__
from .config import Block, ConfigError, _interpolate
from .configedit import Editor, EditError, _plain
from .engine import Engine
from .inspector import _SECURITY, _public, guard
from .webauth import COOKIE, auth_for

_PAGES = {"/": "status.html", "/inspector": "inspector.html", "/settings": "settings.html"}
_ASSETS = {
    "app.css": ("app.css", "text/css; charset=utf-8"),
    "common.js": ("common.js", "text/javascript; charset=utf-8"),
    "login.js": ("login.js", "text/javascript; charset=utf-8"),
    "status.js": ("status.js", "text/javascript; charset=utf-8"),
    "inspector.js": ("inspector.js", "text/javascript; charset=utf-8"),
    "settings.js": ("settings.js", "text/javascript; charset=utf-8"),
}


def _ts(s: str) -> float | None:
    try:
        return datetime.strptime(s, "%Y-%m-%dT%H:%M:%S%z").timestamp()
    except (TypeError, ValueError):
        return None


def web_routes(engine: Engine, reload: Callable[[str], bool]) -> list[Route]:
    files: dict[str, bytes] = {}
    auth = auth_for(engine)

    def editor() -> Editor:
        return Editor(engine.config_path or "", engine.cfg.server.state_dir, auth.secret)

    def enabled() -> bool:
        return engine.cfg.server.inspector.enabled

    def not_found() -> Response:
        return Response("Not Found", status_code=404, media_type="text/plain")

    def static(name: str) -> bytes:
        if name not in files:
            files[name] = resources.files("switchboard").joinpath("static", name).read_bytes()
        return files[name]

    def ok(data: Any, status: int = 200, headers: dict | None = None) -> JSONResponse:
        return JSONResponse(data, status_code=status, headers={**_SECURITY, **(headers or {})})

    async def page(request: Request) -> Response:
        if not enabled():
            return not_found()
        client, _, _ = auth.who(request)
        name = _PAGES[request.url.path] if client is not None else "login.html"
        return Response(static(name), media_type="text/html; charset=utf-8", headers=_SECURITY)

    async def asset(request: Request) -> Response:
        if not enabled():
            return not_found()
        name = request.path_params["file"]
        if name not in _ASSETS:
            return not_found()
        fname, ctype = _ASSETS[name]
        return Response(static(fname), media_type=ctype, headers=_SECURITY)

    # -- sign in / out -------------------------------------------------------------

    async def login(request: Request) -> Response:
        if not enabled():
            return not_found()
        try:
            body = await request.json()
        except ValueError:
            body = None
        key = body.get("key") if isinstance(body, dict) else None
        if not isinstance(key, str) or not key.strip():
            return ok({"error": "Enter an admin key."}, 400)
        client, problem = auth.login(key)
        if client is None:
            await asyncio.sleep(0.5)  # slows down guessing
            return ok({"error": problem}, 401)
        return ok({"client": client.name}, headers={"set-cookie": auth.cookie_header(request, auth.issue(client))})

    async def logout(request: Request) -> Response:
        if not enabled():
            return not_found()
        return ok({"signed_out": True}, headers={"set-cookie": auth.cookie_header(request, "", max_age=0)})

    # -- status --------------------------------------------------------------------

    async def status(request: Request) -> Response:
        if denied := guard(engine, request):
            return denied
        me, _, _ = auth.who(request)
        now = time.time()
        hour = [e for e in engine.recent if (t := _ts(e.get("ts", ""))) and now - t <= 3600]
        served: dict[str, int] = {}
        failed: dict[str, int] = {}
        for e in hour:
            if e.get("served_by"):
                served[e["served_by"]] = served.get(e["served_by"], 0) + 1
            for a in e.get("attempts", []):
                if a.get("error") and a.get("error") != "client disconnected":
                    failed[a["block"]] = failed.get(a["block"], 0) + 1
        routes = []
        for r in engine.cfg.routes:
            blocks = []
            for i, b in enumerate(r.blocks):
                snap = engine.state.snapshot(b)
                if not b.enabled:
                    health = "disabled"
                elif engine.state.over_cap(b):
                    health = "over_cap"
                elif snap["cooling_down"]:
                    health = "cooling"
                elif snap["last_error_at"] and (snap["last_ok_at"] or 0) < snap["last_error_at"]:
                    health = "erroring"
                elif snap["last_ok_at"]:
                    health = "ok"
                else:
                    health = "unused"
                blocks.append({"position": i + 1, "id": b.id, "provider": b.provider, "model": b.model,
                               "host": urlsplit(b.base_url).netloc or b.base_url, "enabled": b.enabled,
                               "health": health, "spend_cap": b.spend_cap_usd_per_day,
                               "priced": b.pricing is not None, "served_1h": served.get(b.id, 0),
                               "failed_1h": failed.get(b.id, 0), **snap})
            routes.append({"name": r.name, "context_tokens": engine.route_context(r), "blocks": blocks})
        by_client: dict[str, dict] = {}
        for e in hour:
            d = by_client.setdefault(e.get("client"), {"requests_1h": 0})
            d["requests_1h"] += 1
        last_seen: dict[str, str] = {}
        for e in engine.recent:
            last_seen[e.get("client")] = e.get("ts")
        s = engine.cfg.server
        ed = editor()
        writable, why = ed.writable() if engine.config_path else (False, "Switchboard was started without a config file.")
        return ok({
            "version": __version__,
            "you": me.name if me else None,
            "uptime_s": int(now - engine.started),
            "config": {"path": engine.config_path, "writable": writable, "read_only_reason": why,
                       "last_reload": engine.last_reload},
            "routes": routes,
            "active": [_public(v) for v in sorted(engine.active.values(), key=lambda v: v["started"])],
            "totals": {"requests_1h": len(hour), "errors_1h": sum(1 for e in hour if e.get("status", 200) >= 500),
                       "spend_today": round(sum(engine.state.spend_today(b) for b in engine.cfg.all_blocks()), 4),
                       "history_kept": len(engine.recent)},
            "clients": [{"name": c.name, "admin": c.admin, "capture": engine.capture_for(c), "config": c.capture,
                         "override": engine.capture_overrides["clients"].get(c.name),
                         "requests_1h": by_client.get(c.name, {}).get("requests_1h", 0),
                         "last_seen": last_seen.get(c.name)} for c in engine.cfg.clients],
            "logging": {"capture_all": engine.capture_overrides["all"],
                        "request_log_days": s.request_log.retention_days,
                        "capture_days": s.capture.retention_days, "capture_max_mb": s.capture.max_mb,
                        "inspector_history": s.inspector.history},
        })

    # -- settings ------------------------------------------------------------------

    async def config_get(request: Request) -> Response:
        if denied := guard(engine, request):
            return denied
        if not engine.config_path:
            return ok({"error": "Switchboard was started without a config file, so there's nothing to edit."}, 404)
        try:
            data = await asyncio.to_thread(editor().load)
        except EditError as e:
            return ok({"error": e.message}, e.status)
        return ok(data)

    async def config_put(request: Request) -> Response:
        if denied := guard(engine, request):
            return denied
        me, _, _ = auth.who(request)
        if not engine.config_path:
            return ok({"error": "Switchboard was started without a config file."}, 404)
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict) or not isinstance(body.get("config"), dict) or not body.get("version"):
            return ok({"error": 'Send {"version": ..., "config": {...}}.'}, 400)
        try:
            result = await asyncio.to_thread(editor().save, body["config"], body["version"], me.name if me else "?")
        except EditError as e:
            return ok({"error": e.message, "problems": e.problems}, e.status)
        if result["changed"]:
            reloaded = reload(f"saved from the settings page by {me.name if me else '?'}")
            result["reloaded"] = reloaded
            result["last_reload"] = engine.last_reload
            # Did this save end the signed-in session (own key changed or admin removed)?
            result["signed_out"] = me is not None and auth.who(request)[0] is None
        return ok(result)

    async def test_block(request: Request) -> Response:
        """Probe a block as edited on the page (saved or not): reachable? context window?"""
        if denied := guard(engine, request):
            return denied
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict) or not isinstance(body.get("block"), dict):
            return ok({"error": 'Send {"block": {...}}.'}, 400)
        raw = {k: v for k, v in body["block"].items() if k != "$orig"}
        try:
            ed = editor()
            if engine.config_path:
                _, tree = await asyncio.to_thread(ed._read)
                raw = ed._unmask(raw, _plain(tree))
            block = Block.model_validate(_interpolate(raw))
        except EditError as e:
            return ok({"ok": False, "error": e.message})
        except (ConfigError, ValidationError) as e:
            msg = "; ".join(f"{'.'.join(map(str, x['loc']))}: {x['msg']}" for x in e.errors()) \
                if isinstance(e, ValidationError) else str(e)
            return ok({"ok": False, "error": msg})
        t0 = time.monotonic()
        reachable, detail = await engine.probe(block)
        ms = int((time.monotonic() - t0) * 1000)
        ctx, source = await engine.detect_context(block) if reachable else (None, None)
        return ok({"ok": reachable, "error": None if reachable else detail, "ms": ms,
                   "context_tokens": ctx, "context_source": source})

    return [
        Route("/", page),
        Route("/inspector", page),
        Route("/settings", page),
        Route("/ui/{file}", asset),
        Route("/ui/api/login", login, methods=["POST"]),
        Route("/ui/api/logout", logout, methods=["POST"]),
        Route("/ui/api/status", status),
        Route("/ui/api/config", config_get),
        Route("/ui/api/config", config_put, methods=["PUT"]),
        Route("/ui/api/test-block", test_block, methods=["POST"]),
    ]


__all__ = ["web_routes", "COOKIE"]
