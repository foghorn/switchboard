// Settings page: edits switchboard.yml. The server sends the config with every secret
// replaced by {"$secret": token}; sending that back unchanged keeps the stored value.
"use strict";

const S = { version: null, config: null, orig: "", defaults: {}, writable: true, reason: null, path: "",
  open: new WeakSet(), tests: new WeakMap(), saving: false, flash: null };

const isSecret = (v) => v && typeof v === "object" && "$secret" in v;
const clone = (x) => JSON.parse(JSON.stringify(x));
const dirty = () => S.config && JSON.stringify(S.config) !== S.orig;

// --- loading and saving --------------------------------------------------------

async function load(flash) {
  try {
    const d = await api("/ui/api/config");
    S.version = d.version; S.config = d.config; S.orig = JSON.stringify(d.config);
    S.defaults = d.defaults; S.writable = d.writable; S.reason = d.read_only_reason; S.path = d.path;
    S.flash = flash || null;
    render();
  } catch (e) {
    $("page").replaceChildren(h("div", { class: "notice warn" }, h("strong", null, "Can't load the settings. "), e.message));
  }
}

async function save() {
  if (S.saving) return;
  S.saving = true;
  updateBar("Saving…");
  try {
    const r = await api("/ui/api/config", { version: S.version, config: S.config }, "PUT");
    if (r.signed_out) { location.reload(); return; }
    if (!r.changed) { await load({ kind: "ok", text: "Nothing to save: the file already has these settings." }); return; }
    const rl = r.last_reload;
    await load(r.reloaded
      ? { kind: "ok", text: "Saved. Switchboard is using the new settings now. The previous file is in the state volume under config-backups/." }
      : { kind: "warn", text: `Saved, but Switchboard couldn't load the new file and is still running the old settings: ${rl && rl.error}` });
  } catch (e) {
    const problems = (e.body && e.body.problems) || [];
    S.flash = { kind: "bad", text: e.message, problems: problems.length > 1 ? problems : [] };
    renderFlash();
    updateBar();
    $("flash").scrollIntoView({ behavior: "smooth", block: "center" });
  } finally {
    S.saving = false;
  }
}

function updateBar(text) {
  const bar = $("savebar");
  bar.hidden = !dirty() && !S.saving;
  $("save-msg").textContent = text || (S.writable ? "You have unsaved changes." : "You have unsaved changes, but this file can't be saved from here.");
  $("save").disabled = !S.writable || S.saving;
  $("discard").disabled = S.saving;
}

function changed() { updateBar(); }

// --- small field builders ----------------------------------------------------------

let uid = 0;
const nextId = () => `f${++uid}`;

// Reads and writes obj[...path], creating parents on write and pruning empty ones on delete.
function getPath(obj, path) { return path.reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj); }
function setPath(obj, path, value) {
  if (value === undefined) {
    const chain = [obj];
    for (const k of path.slice(0, -1)) {
      const next = chain[chain.length - 1][k];
      if (!next || typeof next !== "object") return;
      chain.push(next);
    }
    delete chain[chain.length - 1][path[path.length - 1]];
    // Drop parents left empty, like a timeouts: block with nothing in it.
    for (let i = chain.length - 1; i > 0; i--) {
      if (Array.isArray(chain[i]) || Object.keys(chain[i]).length) break;
      delete chain[i - 1][path[i - 1]];
    }
    return;
  }
  let o = obj;
  for (const k of path.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== "object") o[k] = {};
    o = o[k];
  }
  o[path[path.length - 1]] = value;
}

function wrap(label, input, help, id) {
  return h("div", { class: "fld" }, h("label", { for: id }, label), input, help ? h("div", { class: "help" }, help) : null);
}

function text(obj, path, label, opts = {}) {
  const id = nextId();
  const v = getPath(obj, path);
  const inp = h("input", { id, type: "text", placeholder: opts.placeholder ?? "", spellcheck: "false", autocomplete: "off" });
  inp.value = v === undefined || v === null ? "" : String(v);
  inp.addEventListener("input", () => {
    const val = inp.value.trim();
    setPath(obj, path, val === "" && !opts.keepEmpty ? undefined : inp.value);
    if (opts.onInput) opts.onInput();
    changed();
  });
  return wrap(label, inp, opts.help, id);
}

function num(obj, path, label, opts = {}) {
  const id = nextId();
  const v = getPath(obj, path);
  const inp = h("input", { id, type: "number", step: "any", inputmode: "decimal",
    placeholder: opts.placeholder !== undefined && opts.placeholder !== null ? String(opts.placeholder) : "" });
  inp.value = v === undefined || v === null ? "" : String(v);
  inp.addEventListener("input", () => {
    const raw = inp.value.trim();
    if (raw === "") setPath(obj, path, undefined);
    else if (Number.isFinite(Number(raw))) setPath(obj, path, opts.int ? Math.round(Number(raw)) : Number(raw));
    changed();
  });
  return wrap(label, inp, opts.help, id);
}

function check(obj, path, label, opts = {}) {
  const id = nextId();
  const v = getPath(obj, path);
  const box = h("input", { id, type: "checkbox" });
  box.checked = v === undefined ? !!opts.default : !!v;
  box.addEventListener("change", () => {
    // A key that wasn't in the file stays out while it matches the default.
    setPath(obj, path, v === undefined && box.checked === !!opts.default ? undefined : box.checked);
    if (opts.onChange) opts.onChange();
    changed();
  });
  return h("div", { class: "fld chk" }, h("label", { for: id }, box, h("span", null, label)), opts.help ? h("div", { class: "help" }, opts.help) : null);
}

function select(obj, path, label, choices, opts = {}) {
  const id = nextId();
  const v = getPath(obj, path);
  const sel = h("select", { id }, choices.map(([val, txt]) => h("option", { value: val }, txt)));
  sel.value = v === undefined ? (opts.default ?? choices[0][0]) : String(v);
  sel.addEventListener("change", () => {
    setPath(obj, path, sel.value === opts.default && v === undefined ? undefined : sel.value);
    if (opts.onChange) opts.onChange();
    changed();
  });
  return wrap(label, sel, opts.help, id);
}

// A context-window style value: one of a few words, a number, or null.
function windowField(obj, path, label, words, opts = {}) {
  const id = nextId();
  const v = getPath(obj, path);
  const mode = v === undefined ? (opts.default ?? "auto") : v === null ? "null" : typeof v === "number" ? "number" : String(v);
  const sel = h("select", { id }, [...words.map(([w, t]) => h("option", { value: w }, t)),
    h("option", { value: "number" }, "a fixed number"), h("option", { value: "null" }, opts.nullLabel || "unknown")]);
  sel.value = mode;
  const n = h("input", { type: "number", step: "1", placeholder: "tokens", "aria-label": `${label} in tokens` });
  n.hidden = mode !== "number";
  if (typeof v === "number") n.value = String(v);
  const apply = () => {
    if (sel.value === "number") setPath(obj, path, n.value.trim() === "" ? 0 : Math.round(Number(n.value)));
    else if (sel.value === "null") setPath(obj, path, null);
    else setPath(obj, path, v === undefined && sel.value === (opts.default ?? "auto") ? undefined : sel.value);
    n.hidden = sel.value !== "number";
    changed();
  };
  sel.addEventListener("change", apply);
  n.addEventListener("input", apply);
  return wrap(label, h("div", { class: "pair" }, sel, n), opts.help, id);
}

function json(obj, path, label, opts = {}) {
  const id = nextId();
  const v = getPath(obj, path);
  const ta = h("textarea", { id, rows: "3", spellcheck: "false", placeholder: opts.placeholder || "" });
  ta.value = v === undefined ? "" : JSON.stringify(v, null, 2);
  const err = h("div", { class: "error small", hidden: true });
  ta.addEventListener("input", () => {
    const raw = ta.value.trim();
    if (raw === "") { setPath(obj, path, undefined); err.hidden = true; changed(); return; }
    try {
      const parsed = JSON.parse(raw);
      if (opts.kind === "array" ? !Array.isArray(parsed) : (typeof parsed !== "object" || Array.isArray(parsed) || parsed === null)) {
        throw new Error(opts.kind === "array" ? "Must be a JSON list, like [\"temperature\"]." : "Must be a JSON object, like {\"key\": \"value\"}.");
      }
      setPath(obj, path, parsed);
      err.hidden = true;
    } catch (e) {
      err.textContent = e.message.startsWith("Must") ? e.message : `Not valid JSON yet: ${e.message}`;
      err.hidden = false;
    }
    changed();
  });
  return h("div", { class: "fld wide" }, h("label", { for: id }, label), ta, err, opts.help ? h("div", { class: "help" }, opts.help) : null);
}

function randomKey() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// A key or other secret: shows "stored" for a value the browser never sees, or an input.
function secret(obj, path, label, opts = {}) {
  const id = nextId();
  const box = h("div", { class: "secret" });
  const draw = (editing) => {
    const v = getPath(obj, path);
    box.replaceChildren();
    if (isSecret(v) && !editing) {
      box.append(h("span", { class: "stored" }, "•••••••• stored in switchboard.yml"),
        h("button", { type: "button", class: "btn small", onclick: () => draw(true) }, "Replace"));
      return;
    }
    const inp = h("input", { id, type: "text", spellcheck: "false", autocomplete: "off",
      placeholder: opts.placeholder || "the key, or ${ENV_VAR}" });
    inp.value = typeof v === "string" ? v : "";
    inp.addEventListener("input", () => { setPath(obj, path, inp.value === "" ? (opts.required ? "" : undefined) : inp.value); changed(); });
    box.append(inp);
    if (opts.generate) {
      box.append(h("button", { type: "button", class: "btn small", onclick: () => {
        inp.value = randomKey(); setPath(obj, path, inp.value); changed();
      } }, "Generate"));
    }
    if (isSecret(v)) {
      const orig = v;
      box.append(h("button", { type: "button", class: "btn small ghost", onclick: () => { setPath(obj, path, orig); changed(); draw(false); } }, "Keep stored"));
      setPath(obj, path, opts.required ? "" : undefined);
      changed();
      inp.focus();
    }
  };
  draw(false);
  return wrap(label, box, opts.help, id);
}

// --- sections -----------------------------------------------------------------------

function render() {
  uid = 0;
  const c = S.config;
  const root = h("div");
  root.append(h("div", { id: "flash" }));
  if (!S.writable) {
    root.append(h("div", { class: "notice warn" }, h("strong", null, "Read-only. "), S.reason || "The config file can't be written."));
  }
  root.append(h("p", { class: "muted" }, "Changes are saved to ", h("code", null, S.path),
    ", comments and layout kept, and take effect as soon as they're saved. The file is checked first: if anything is wrong, nothing is written."));

  root.append(routesSection(c));
  root.append(clientsSection(c));
  root.append(serverSection(c));
  $("page").replaceChildren(root);
  renderFlash();
  updateBar();
}

function renderFlash() {
  const f = $("flash");
  if (!f) return;
  if (!S.flash) { f.replaceChildren(); return; }
  f.replaceChildren(h("div", { class: `notice ${S.flash.kind}` }, S.flash.text,
    S.flash.problems && S.flash.problems.length
      ? h("ul", null, S.flash.problems.map((p) => h("li", null, p.path ? h("code", null, p.path) : null, p.path ? " " : null, p.message)))
      : null));
}

function routesSection(c) {
  const sec = h("section", { class: "sec card" }, h("h2", null, "Models"),
    h("p", { class: "muted" }, "Each route is one model name clients ask for. Switchboard tries its models top to bottom and uses the first that answers."));
  (c.routes || []).forEach((r, ri) => sec.append(routeCard(c, r, ri)));
  sec.append(h("button", { type: "button", class: "btn", onclick: () => {
    const name = uniqueName((c.routes || []).map((x) => x.name), "new-route");
    c.routes.push({ name, blocks: [] });
    render();
    changed();
  } }, "+ Add a route"));
  return sec;
}

function uniqueName(taken, base) {
  let n = base, i = 2;
  while (taken.includes(n)) n = `${base}-${i++}`;
  return n;
}

function allBlockIds(c) { return (c.routes || []).flatMap((r) => (r.blocks || []).map((b) => b.id)); }

function routeCard(c, r, ri) {
  const box = h("div", { class: "route" });
  box.append(h("div", { class: "route-head" },
    h("div", { class: "grid2" },
      text(r, ["name"], "Model name clients use", { help: "Clients send this as the model, and see it in every response." }),
      windowField(r, ["context_tokens"], "Context window told to clients",
        [["auto", "auto: smallest in the chain"], ["min", "min: smallest in the chain"], ["max", "max: largest in the chain"]],
        { nullLabel: "don't advertise one" })),
    (c.routes.length > 1) ? h("button", { type: "button", class: "btn danger small", onclick: () => {
      if (!confirm(`Remove the route "${r.name}" and its ${r.blocks.length} model(s)?`)) return;
      c.routes.splice(ri, 1); render(); changed();
    } }, "Remove route") : null));

  const list = h("ol", { class: "blocks" });
  r.blocks.forEach((b, bi) => list.append(blockItem(c, r, b, bi)));
  box.append(list);
  box.append(h("button", { type: "button", class: "btn", onclick: () => {
    const b = { id: uniqueName(allBlockIds(c), "new-model"), provider: "openai", base_url: "", model: "" };
    r.blocks.push(b);
    S.open.add(b);
    render();
    changed();
  } }, "+ Add a model"));
  return box;
}

function move(arr, i, j) {
  if (j < 0 || j >= arr.length) return;
  const [x] = arr.splice(i, 1);
  arr.splice(j, 0, x);
  render();
  changed();
}

function blockItem(c, r, b, bi) {
  const open = S.open.has(b);
  const enabled = b.enabled !== false;
  const host = (() => { try { return new URL(b.base_url).host; } catch { return b.base_url || "no URL yet"; } })();
  const en = h("input", { type: "checkbox", "aria-label": `${b.id} enabled` });
  en.checked = enabled;
  en.addEventListener("change", () => { if (en.checked) delete b.enabled; else b.enabled = false; render(); changed(); });
  const li = h("li", { class: `blkrow${enabled ? "" : " off"}${open ? " open" : ""}` });
  li.append(h("div", { class: "blkhead" },
    h("div", { class: "pos" }, String(bi + 1)),
    h("div", { class: "order" },
      h("button", { type: "button", class: "btn icon", title: "Move up", "aria-label": `Move ${b.id} up`, disabled: bi === 0 || null, onclick: () => move(r.blocks, bi, bi - 1) }, "▲"),
      h("button", { type: "button", class: "btn icon", title: "Move down", "aria-label": `Move ${b.id} down`, disabled: bi === r.blocks.length - 1 || null, onclick: () => move(r.blocks, bi, bi + 1) }, "▼")),
    h("label", { class: "toggle", title: enabled ? "Enabled: click to disable" : "Disabled: click to enable" }, en, h("span", null, enabled ? "on" : "off")),
    h("button", { type: "button", class: "blksum", "aria-expanded": String(open), onclick: () => { if (open) S.open.delete(b); else S.open.add(b); render(); } },
      h("strong", null, b.id || "(no id)"),
      h("span", { class: "muted" }, ` ${b.provider || "?"} · ${b.model || "no model yet"} · ${host}`),
      h("span", { class: "caret" }, open ? "▾" : "▸")),
    h("button", { type: "button", class: "btn danger small", onclick: () => {
      if (!confirm(`Remove ${b.id}?`)) return;
      r.blocks.splice(bi, 1); render(); changed();
    } }, "Remove")));
  if (open) li.append(blockEditor(c, b));
  return li;
}

function blockEditor(c, b) {
  const d = S.defaults.block || {}, t = S.defaults.timeouts || {}, cd = S.defaults.cooldown || {};
  const result = h("div", { class: "testres" });
  const last = S.tests.get(b);
  if (last) showTest(result, last);
  const body = h("div", { class: "blkedit" },
    h("h4", null, "Connection"),
    h("div", { class: "grid3" },
      text(b, ["id"], "Block id", { help: "Unique. Shown in logs and on the status page. Letters, digits, . _ -" }),
      select(b, ["provider"], "Provider", [["openai", "OpenAI-compatible (llama.cpp, vLLM, Ollama, ...)"], ["anthropic", "Anthropic"], ["gemini", "Google Gemini"]], { default: "openai" }),
      text(b, ["model"], "Upstream model name", { help: "What this server calls the model." }),
      text(b, ["base_url"], "Base URL", { placeholder: b.provider === "anthropic" ? "https://api.anthropic.com" : "http://host:8080/v1",
        help: b.provider === "openai" ? "Up to and including /v1." : "The host, with or without the version path." }),
      secret(b, ["api_key"], "API key", { help: "Leave empty for servers without auth. ${ENV_VAR} reads it from the environment." })),
    h("div", { class: "testbar" },
      h("button", { type: "button", class: "btn", onclick: async (ev) => {
        ev.target.disabled = true;
        result.replaceChildren(h("span", { class: "muted" }, "Checking…"));
        try {
          const r = await api("/ui/api/test-block", { block: b });
          S.tests.set(b, r);
          showTest(result, r);
        } catch (e) {
          result.replaceChildren(h("span", { class: "error" }, e.message));
        } finally { ev.target.disabled = false; }
      } }, "Test connection"), result),
    h("h4", null, "Context and output"),
    h("div", { class: "grid3" },
      windowField(b, ["max_context_tokens"], "Context window", [["auto", "auto: ask the server"]],
        { help: "Prompts clearly bigger than this skip the block.", nullLabel: "unknown (never skip)" }),
      num(b, ["context_fallback"], "Fallback window", { int: true, help: "Used until auto-detection gets an answer." }),
      num(b, ["default_max_tokens"], "Default max output tokens", { int: true, help: "When the client sends none. Anthropic needs one (8192 if empty)." })),
    h("h4", null, "Timeouts (seconds)"),
    h("div", { class: "grid4" },
      num(b, ["timeouts", "connect"], "Connect", { placeholder: t.connect }),
      num(b, ["timeouts", "first_token"], "First token", { placeholder: t.first_token, help: "Streaming: time to the first output." }),
      num(b, ["timeouts", "idle"], "Idle", { placeholder: t.idle, help: "Streaming: longest silence." }),
      num(b, ["timeouts", "total"], "Total", { placeholder: t.total })),
    h("h4", null, "Failover"),
    h("div", { class: "grid4" },
      num(b, ["cooldown", "after_failures"], "Failures before cooldown", { int: true, placeholder: cd.after_failures }),
      num(b, ["cooldown", "seconds"], "Cooldown seconds", { placeholder: cd.seconds }),
      check(b, ["cooldown", "probe"], "Probe while cooling down", { default: cd.probe !== false }),
      select(b, ["failover_on_400"], "On HTTP 400/422", [["context", "fail over only for context-length errors"], ["always", "always fail over"], ["never", "never fail over"]], { default: d.failover_on_400 || "context" })),
    h("h4", null, "Cost"),
    h("div", { class: "grid3" },
      num(b, ["pricing", "input_per_mtok"], "Input $ per million tokens"),
      num(b, ["pricing", "output_per_mtok"], "Output $ per million tokens"),
      num(b, ["spend_cap_usd_per_day"], "Daily spend cap ($)", { help: "Skipped for the rest of the day once reached. Needs pricing." }),
      num(b, ["pricing", "long_context_threshold"], "Long-prompt threshold (tokens)", { int: true, help: "Optional second rate card above this prompt size." }),
      num(b, ["pricing", "long_input_per_mtok"], "Long-prompt input $"),
      num(b, ["pricing", "long_output_per_mtok"], "Long-prompt output $")),
    h("details", { class: "adv" }, h("summary", null, "Request body tweaks and headers"),
      h("div", { class: "grid2" },
        json(b, ["overrides"], "Overrides (always applied)", { placeholder: '{"chat_template_kwargs": {"enable_thinking": false}}' }),
        json(b, ["defaults"], "Defaults (only where the client left it out)", { placeholder: '{"temperature": 0.7}' }),
        json(b, ["drop_params"], "Drop these parameters", { kind: "array", placeholder: '["temperature", "top_p"]' }),
        json(b, ["headers"], "Extra HTTP headers", { placeholder: '{"X-Org": "home"}',
          help: 'Values shown as {"$secret": ...} are stored in the file and kept as they are.' }))));
  return body;
}

function showTest(el, r) {
  el.replaceChildren(r.ok
    ? h("span", { class: "okt" }, `Reachable in ${fmtMs(r.ms)}.`, r.context_tokens ? ` Context window ${fmtInt(r.context_tokens)} tokens (${r.context_source}).` : " It didn't report a context window.")
    : h("span", { class: "error" }, `Not reachable: ${r.error}`));
}

function clientsSection(c) {
  const sec = h("section", { class: "sec card" }, h("h2", null, "Clients"),
    h("p", { class: "muted" }, "Every app that uses Switchboard needs a key. Admin keys can also sign in here, force a block and capture single requests. ",
      "Changing your own key or removing your admin role signs you out."));
  const list = h("div", { class: "clients" });
  (c.clients || []).forEach((cl, i) => {
    list.append(h("div", { class: "client" },
      h("div", { class: "grid-client" },
        text(cl, ["name"], "Name"),
        secret(cl, ["key"], "Key", { generate: true, required: true, help: "At least 16 characters." }),
        check(cl, ["admin"], "Admin", { default: false }),
        check(cl, ["capture"], "Capture prompts", { default: false, help: "The Requests page can override this." }),
        h("div", { class: "fld end" }, h("button", { type: "button", class: "btn danger small", onclick: () => {
          if (!confirm(`Remove the client "${cl.name}"? Its key stops working as soon as you save.`)) return;
          c.clients.splice(i, 1); render(); changed();
        } }, "Remove")))));
  });
  sec.append(list, h("button", { type: "button", class: "btn", onclick: () => {
    c.clients.push({ name: uniqueName(c.clients.map((x) => x.name), "new-client"), key: randomKey() });
    render();
    changed();
  } }, "+ Add a client"));
  return sec;
}

function serverSection(c) {
  if (!c.server) c.server = {};
  const s = c.server, d = S.defaults.server || {};
  const sub = (k) => (d[k] && typeof d[k] === "object" ? d[k] : {});
  const sec = h("section", { class: "sec card" }, h("h2", null, "Server"),
    h("div", { class: "grid3" },
      select(s, ["unknown_model"], "Unknown model names", [["default", "send to the first route"], ["reject", "reject with 404"]], { default: d.unknown_model }),
      num(s, ["probe_interval"], "Probe interval (s)", { placeholder: d.probe_interval, help: "How often cooling-down blocks are checked." }),
      num(s, ["context_refresh"], "Context re-detection (s)", { placeholder: d.context_refresh }),
      check(s, ["expose_block_header"], "Add X-Switchboard-Block to responses", { default: !!d.expose_block_header }),
      text(s, ["state_dir"], "State folder", { placeholder: d.state_dir, help: "Takes effect after a restart." })),
    h("h4", null, "Logging"),
    h("div", { class: "grid3" },
      num(s, ["request_log", "retention_days"], "Keep the request log (days)", { placeholder: sub("request_log").retention_days }),
      num(s, ["capture", "retention_days"], "Keep captures (days)", { placeholder: sub("capture").retention_days }),
      num(s, ["capture", "max_mb"], "Captures may use (MB)", { placeholder: sub("capture").max_mb })),
    h("h4", null, "These pages"),
    h("div", { class: "grid3" },
      check(s, ["inspector", "enabled"], "Serve these pages", { default: !!sub("inspector").enabled,
        help: "Turning this off takes these pages down as soon as you save. Turn it back on in switchboard.yml." }),
      num(s, ["inspector", "history"], "Requests kept in memory", { int: true, placeholder: sub("inspector").history, help: "Takes effect after a restart." })));
  return sec;
}

document.addEventListener("DOMContentLoaded", () => {
  $("save").addEventListener("click", save);
  $("discard").addEventListener("click", () => {
    if (!confirm("Throw away your unsaved changes?")) return;
    S.config = JSON.parse(S.orig);
    S.flash = null;
    render();
  });
  window.addEventListener("beforeunload", (ev) => { if (dirty()) { ev.preventDefault(); ev.returnValue = ""; } });
  load();
});
