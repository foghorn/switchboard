"""Edit switchboard.yml from the web page without losing its comments or layout.

The page gets the config as JSON with every secret (client keys, block API keys
and header values) replaced by an opaque placeholder, so secrets never reach the
browser. On save, the edited JSON is merged into the file's round-trip YAML tree:
unchanged values keep their formatting, comments stay with the keys they belong
to, and list items (routes, blocks, clients) keep their comments when they move.
The result is validated exactly as a reload would validate it before anything
is written, and the old file is copied to state_dir/config-backups/ first.
"""

from __future__ import annotations

import hashlib
import hmac
import io
import json
import os
import re
import time
from pathlib import Path
from typing import Any

from pydantic import ValidationError
from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap, CommentedSeq

from .config import Block, Client, Config, ConfigError, Cooldown, Pricing, Server, Timeouts, _interpolate

SECRET = "$secret"   # {"$secret": token}: keep the value the file already has
ORIGINAL = "$orig"   # on a route, block or client: the name or id it had when loaded
BACKUPS_KEPT = 20
_ENV_ONLY = re.compile(r"^\s*\$\{[A-Za-z_][A-Za-z0-9_]*\}\s*$")


class EditError(Exception):
    def __init__(self, message: str, status: int = 400, problems: list[dict] | None = None):
        super().__init__(message)
        self.message, self.status, self.problems = message, status, problems or []


def _yaml() -> YAML:
    y = YAML()
    y.preserve_quotes = True
    y.width = 4096
    y.indent(mapping=2, sequence=4, offset=2)
    # ruamel writes None as an empty value; keep the "null" people write (max_context_tokens: null).
    y.representer.add_representer(type(None), lambda r, _: r.represent_scalar("tag:yaml.org,2002:null", "null"))
    return y


def _plain(node: Any) -> Any:
    """A round-trip YAML tree as plain dicts, lists and scalars."""
    if isinstance(node, dict):
        return {str(k): _plain(v) for k, v in node.items()}
    if isinstance(node, list):
        return [_plain(v) for v in node]
    if isinstance(node, bool) or node is None:
        return node
    if isinstance(node, int):
        return int(node)
    if isinstance(node, float):
        return float(node)
    return str(node)


# -- secrets --------------------------------------------------------------------

def _secret_paths(doc: dict) -> list[tuple[list, str]]:
    """(container, key) for every secret in a plain config tree."""
    out: list[tuple[Any, Any]] = []
    for c in doc.get("clients") or []:
        if isinstance(c, dict) and "key" in c:
            out.append((c, "key"))
    for r in doc.get("routes") or []:
        for b in (r or {}).get("blocks") or [] if isinstance(r, dict) else []:
            if not isinstance(b, dict):
                continue
            if "api_key" in b:
                out.append((b, "api_key"))
            if isinstance(b.get("headers"), dict):
                out.extend((b["headers"], k) for k in b["headers"])
    return out


class Editor:
    def __init__(self, path: str | Path, state_dir: str | Path, secret: bytes):
        self.path = Path(path)
        self.backups = Path(state_dir) / "config-backups"
        self.secret = secret

    def _token(self, value: str) -> str:
        return hmac.new(self.secret, value.encode(), hashlib.sha256).hexdigest()[:24]

    def writable(self) -> tuple[bool, str | None]:
        if not self.path.exists():
            return False, f"{self.path} doesn't exist."
        if not os.access(self.path, os.W_OK):
            return False, (f"{self.path} is read-only for Switchboard. Mount the config folder read-write and "
                           "make the file writable by the container's user (uid 10001) to save from this page.")
        return True, None

    def _read(self) -> tuple[str, Any]:
        try:
            text = self.path.read_text()
        except OSError as e:
            raise EditError(f"Can't read {self.path}: {e}", 500) from e
        try:
            tree = _yaml().load(text)
        except Exception as e:  # noqa: BLE001 - ruamel raises many kinds
            raise EditError(f"{self.path} isn't valid YAML: {e}", 500) from e
        if not isinstance(tree, CommentedMap):
            raise EditError(f"{self.path}: the top level must be a mapping.", 500)
        return text, tree

    @staticmethod
    def version(text: str) -> str:
        return hashlib.sha256(text.encode()).hexdigest()[:16]

    def load(self) -> dict:
        """The config for the page: secrets masked, list items tagged with their original names."""
        text, tree = self._read()
        doc = _plain(tree)
        for holder, key in _secret_paths(doc):
            v = holder[key]
            if isinstance(v, str) and v and not _ENV_ONLY.match(v):
                holder[key] = {SECRET: self._token(v)}
        for r in doc.get("routes") or []:
            if isinstance(r, dict):
                r[ORIGINAL] = r.get("name")
                for b in r.get("blocks") or []:
                    if isinstance(b, dict):
                        b[ORIGINAL] = b.get("id")
        for c in doc.get("clients") or []:
            if isinstance(c, dict):
                c[ORIGINAL] = c.get("name")
        ok, why = self.writable()
        return {"version": self.version(text), "config": doc, "writable": ok, "read_only_reason": why,
                "path": str(self.path), "defaults": DEFAULTS}

    # -- saving ------------------------------------------------------------------

    def _unmask(self, new: Any, old_plain: dict) -> None:
        by_token = {}
        for holder, key in _secret_paths(old_plain):
            v = holder[key]
            if isinstance(v, str) and v:
                by_token[self._token(v)] = v

        def walk(node: Any) -> Any:
            if isinstance(node, dict):
                if set(node) == {SECRET}:
                    if node[SECRET] not in by_token:
                        raise EditError("A key or secret this page was showing is no longer in the file. "
                                        "Reload the page and make the change again.", 409)
                    return by_token[node[SECRET]]
                return {k: walk(v) for k, v in node.items()}
            if isinstance(node, list):
                return [walk(v) for v in node]
            return node

        return walk(new)

    def validate(self, plain: dict) -> Config:
        try:
            return Config.model_validate(_interpolate(plain))
        except ConfigError as e:
            raise EditError(str(e), problems=[{"path": "", "message": str(e)}]) from e
        except ValidationError as e:
            problems = [{"path": _loc(plain, err["loc"]), "message": err["msg"]} for err in e.errors()]
            raise EditError("The settings aren't valid: " + "; ".join(
                f"{p['path']}: {p['message']}" if p["path"] else p["message"] for p in problems), problems=problems) from e

    def save(self, new: dict, version: str, by: str) -> dict:
        ok, why = self.writable()
        if not ok:
            raise EditError(why or "The config file can't be written.", 409)
        text, tree = self._read()
        if self.version(text) != version:
            raise EditError("switchboard.yml changed since this page loaded it (edited by hand, or saved from "
                            "another tab). Reload the page to see the current settings, then make your change again.", 409)
        if not isinstance(new, dict):
            raise EditError("Send the whole config as a JSON object.")
        new = self._unmask(new, _plain(tree))
        merged = _merge(tree, new)
        plain = _plain(merged)
        cfg = self.validate(plain)
        if not any(c.admin for c in cfg.clients):
            raise EditError("At least one client must stay an admin, or nobody could sign in to this page again.",
                            problems=[{"path": "clients", "message": "no admin client left"}])
        buf = io.StringIO()
        _yaml().dump(merged, buf)
        out = buf.getvalue()
        if out == text:
            return {"changed": False, "version": version}
        self._backup(text)
        # Rewrite in place (same file, same owner and permissions) so the config
        # folder itself doesn't need to be writable.
        with open(self.path, "r+") as f:
            f.seek(0)
            f.write(out)
            f.truncate()
            f.flush()
            os.fsync(f.fileno())
        return {"changed": True, "version": self.version(out), "by": by}

    def _backup(self, text: str) -> None:
        try:
            self.backups.mkdir(parents=True, exist_ok=True)
            name = self.backups / f"switchboard-{time.strftime('%Y%m%d-%H%M%S')}.yml"
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(text)
            for old in sorted(self.backups.glob("switchboard-*.yml"))[:-BACKUPS_KEPT]:
                old.unlink(missing_ok=True)
        except OSError as e:
            raise EditError(f"Couldn't back up the current config to {self.backups}: {e}. Nothing was saved.", 500) from e


def _loc(plain: dict, loc: tuple) -> str:
    """A validation error location with names instead of list indexes where possible."""
    parts: list[str] = []
    node: Any = plain
    for p in loc:
        if isinstance(p, int) and isinstance(node, list) and p < len(node):
            item = node[p]
            label = item.get("id") or item.get("name") if isinstance(item, dict) else None
            parts.append(f"[{label}]" if label else f"[{p}]")
            node = item
        else:
            parts.append(f".{p}" if parts else str(p))
            node = node.get(p) if isinstance(node, dict) else None
    return "".join(parts)


# -- merging into the commented tree ------------------------------------------------

def _identity(item: Any) -> Any:
    if not isinstance(item, dict):
        return None
    if ORIGINAL in item:
        return item[ORIGINAL]
    return item.get("id", item.get("name"))


def _fresh(v: Any) -> Any:
    if isinstance(v, dict):
        m = CommentedMap()
        for k, x in v.items():
            if k != ORIGINAL:
                m[k] = _fresh(x)
        return m
    if isinstance(v, list):
        return CommentedSeq([_fresh(x) for x in v])
    return v


def _same_scalar(a: Any, b: Any) -> bool:
    if isinstance(a, (dict, list)) or isinstance(b, (dict, list)):
        return False
    if isinstance(a, bool) or isinstance(b, bool) or a is None or b is None:
        return a is b or (a is not None and b is not None and type(a) is type(b) and a == b)
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return float(a) == float(b)
    return isinstance(a, str) and isinstance(b, str) and str(a) == str(b)


def _merge(old: Any, new: Any) -> Any:
    if isinstance(old, CommentedMap) and isinstance(new, dict):
        for k in [k for k in old if k not in new]:
            del old[k]
        for k, v in new.items():
            if k == ORIGINAL:
                continue
            if k in old and isinstance(old[k], (CommentedMap, CommentedSeq)) and isinstance(v, (dict, list)):
                old[k] = _merge(old[k], v)
                if hasattr(old[k], "_sb_head"):
                    slot = old.ca.items.setdefault(k, [None, None, None, None])
                    while len(slot) < 4:
                        slot.append(None)
                    slot[3] = old[k]._sb_head
                    del old[k]._sb_head
            elif k in old and _same_scalar(old[k], v):
                continue  # keep the original formatting (quotes, 5.00, ...)
            else:
                old[k] = _fresh(v)
        return old
    if isinstance(old, CommentedSeq) and isinstance(new, list):
        if new and all(isinstance(x, dict) for x in new) and any(_identity(x) is not None for x in new):
            pool = {}
            for i, item in enumerate(old):
                if isinstance(item, CommentedMap):
                    pool.setdefault(_identity(item), (i, item))
            ordered_old = [k for k in (_identity(x) for x in old)]
            new_ids = [_identity(x) for x in new]
            if ordered_old == new_ids:
                # Same items in the same order: update each one in place, comments and all.
                for i, x in enumerate(new):
                    old[i] = _merge(old[i], x)
                return old
            leading, tail, head = _take_item_comments(old)
            seq = CommentedSeq()
            heads: list[str] = []
            for x in new:
                hit = pool.pop(_identity(x), None)
                seq.append(_merge(hit[1], x) if hit else _fresh(x))
                heads.append(leading.get(id(hit[1]), "") if hit else "")
            _put_item_comments(seq, heads, tail, _dash_col(old), head)
            return seq
        if all(_same_scalar(a, b) for a, b in zip(old, new)) and len(old) == len(new):
            return old
        return _fresh(new)
    return _fresh(new)


# Comments between list items (such as "# 2 ── the Mac" above a block) describe the
# item below them, but ruamel stores them on the item above: on the deepest last key
# of the previous item, or in the list's own comment slots. When a list is
# reordered they're taken off and put back in front of the item they belong to.
# Whatever follows the last item (often commented-out examples) stays at the end.

def _deepest_last(m: Any) -> tuple[Any, Any] | None:
    if not isinstance(m, CommentedMap) or not m:
        return None
    k = list(m.keys())[-1]
    v = m[k]
    if isinstance(v, CommentedMap) and v and not v.fa.flow_style():
        return _deepest_last(v)
    return m, k


def _dash_col(seq: CommentedSeq) -> int:
    for item in seq:
        if isinstance(item, CommentedMap) and hasattr(item, "lc"):
            return max(item.lc.col - 2, 0)
    return 0


def _lines(tokens: Any) -> str:
    if not tokens:
        return ""
    if not isinstance(tokens, list):
        tokens = [tokens]
    out = []
    for t in tokens:
        if t is None:
            continue
        col = getattr(getattr(t, "start_mark", None), "column", 0) or 0
        v = t.value
        out.append(v if v.startswith("\n") or col == 0 else " " * col + v)
    return "".join(out)


def _split_trailing(value: str, dash: int) -> tuple[str, str]:
    """Split a comment that follows a value into (its own part, the part for what comes next)."""
    lines = value.split("\n")
    for i in range(1, len(lines)):
        line = lines[i]
        if line.strip().startswith("#") and len(line) - len(line.lstrip()) <= dash:
            j = i
            while j > 1 and lines[j - 1].strip() == "":
                j -= 1
            return "\n".join(lines[:j]) + "\n", "\n".join(lines[j:])
    return value, ""


def _take_item_comments(seq: CommentedSeq) -> tuple[dict[int, str], str, list | None]:
    from ruamel.yaml.tokens import CommentToken

    dash = _dash_col(seq)
    leading: dict[int, str] = {}
    # Before the first item: the list's leading comment. The parent key holds the same
    # list object, and that's the copy that gets written, so it's emptied in place.
    head = None
    if seq.ca.comment and len(seq.ca.comment) > 1 and isinstance(seq.ca.comment[1], list):
        head = seq.ca.comment[1]
        if seq and isinstance(seq[0], CommentedMap):
            leading[id(seq[0])] = _lines(head)
        head.clear()
    for i, item in enumerate(seq):
        if i in seq.ca.items and seq.ca.items[i] and len(seq.ca.items[i]) > 1 and seq.ca.items[i][1]:
            leading[id(item)] = leading.get(id(item), "") + _lines(seq.ca.items[i][1])
    seq.ca.items.clear()
    tail = ""
    for i, item in enumerate(seq):
        spot = _deepest_last(item)
        if spot is None:
            continue
        m, k = spot
        slot = m.ca.items.get(k)
        if not slot or len(slot) < 3 or not isinstance(slot[2], CommentToken):
            continue
        own, nxt = _split_trailing(slot[2].value, dash)
        slot[2].value = own
        if nxt:
            if i + 1 < len(seq):
                leading[id(seq[i + 1])] = nxt + leading.get(id(seq[i + 1]), "")
            else:
                tail = nxt
    return leading, tail, head


def _put_item_comments(seq: CommentedSeq, heads: list[str], tail: str, dash: int, head: list | None) -> None:
    from ruamel.yaml.error import CommentMark
    from ruamel.yaml.tokens import CommentToken

    def tokens(text: str) -> list:
        out = []
        for line in text.split("\n"):
            if line.strip() == "":
                out.append(CommentToken("\n", CommentMark(0), None))
            else:
                out.append(CommentToken(line.strip() + "\n", CommentMark(len(line) - len(line.lstrip())), None))
        while out and out[-1].value == "\n" and text.endswith("\n"):
            out.pop()  # the split left one empty string after the final newline
            break
        return out

    for i, text in enumerate(heads):
        if not text.strip():
            continue
        if i == 0:
            if head is not None:
                head.extend(tokens(text))
            else:
                seq._sb_head = tokens(text)  # placed on the parent key by _merge
        else:
            seq.ca.items[i] = [None, tokens(text), None, None]
    if tail and seq:
        spot = _deepest_last(seq[-1])
        if spot is not None:
            m, k = spot
            slot = m.ca.items.get(k)
            if slot and len(slot) > 2 and isinstance(slot[2], CommentToken):
                slot[2].value = slot[2].value.rstrip("\n") + "\n" + tail
            else:
                m.ca.items[k] = [None, None, CommentToken("\n" + tail, CommentMark(0), None), None]


def _defaults() -> dict:
    def fields(model: type) -> dict:
        out = {}
        for name, f in model.model_fields.items():
            if f.is_required():
                continue
            d = f.get_default(call_default_factory=True)
            out[name] = d.model_dump() if hasattr(d, "model_dump") else d
        return out

    return {"server": fields(Server), "client": fields(Client), "block": fields(Block),
            "timeouts": fields(Timeouts), "cooldown": fields(Cooldown), "pricing": fields(Pricing)}


DEFAULTS = json.loads(json.dumps(_defaults(), default=str))
