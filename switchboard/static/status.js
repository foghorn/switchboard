// Status page: the model chain, what's running now, logging and clients. Polls every two seconds.
"use strict";

const HEALTH = {
  ok: ["ok", "Healthy"], unused: ["idle", "Not used yet"], cooling: ["warn", "Cooling down"],
  erroring: ["warn", "Last attempt failed"], over_cap: ["bad", "Spend cap reached"], disabled: ["off", "Disabled"],
};
let data = null;
let timer = null;

function setConn(state, text) {
  const c = $("conn");
  c.className = `conn ${state}`;
  c.lastElementChild.textContent = text;
}

async function refresh() {
  if (document.hidden) return;
  try {
    data = await api("/ui/api/status");
    setConn("live", "Live");
    render();
  } catch (e) {
    setConn("down", e.status === 404 ? "Pages turned off" : "Can't reach Switchboard");
  }
}

function card(title, ...kids) {
  return h("section", { class: "sec card" }, h("h2", null, title), ...kids);
}

function stat(value, label, cls) {
  return h("div", { class: `fact${cls ? ` ${cls}` : ""}` }, h("b", null, value), h("span", null, label));
}

function render() {
  const d = data;
  $("version").textContent = `v${d.version}`;
  const now = Date.now() / 1000;
  const root = h("div");

  // Summary
  const rl = d.config.last_reload;
  root.append(h("div", { class: "facts" },
    stat(fmtDuration(d.uptime_s), "up for"),
    stat(fmtInt(d.totals.requests_1h), "requests in the last hour"),
    stat(fmtInt(d.totals.errors_1h), "failed in the last hour", d.totals.errors_1h ? "warnf" : null),
    stat(fmtInt(d.active.length), "in progress now"),
    stat(`$${d.totals.spend_today.toFixed(2)}`, "spent today"),
    stat(rl ? (rl.ok ? "reloaded" : "reload failed") : "as started", rl ? `config ${fmtAgo(now - rl.at)}` : "config", rl && !rl.ok ? "badf" : null)));
  if (rl && !rl.ok) {
    root.append(h("div", { class: "notice warn" }, h("strong", null, "The last config change was rejected. "),
      `Switchboard is still running the previous settings. ${rl.error}`));
  }

  // Model chain
  for (const r of d.routes) {
    const list = h("ol", { class: "chain" });
    for (const b of r.blocks) {
      const [cls, label] = HEALTH[b.health] || ["idle", b.health];
      const extra = b.health === "cooling" ? ` · ${Math.ceil(b.cooldown_remaining_s)} s left` : "";
      const lines = [];
      if (b.last_ok_at) lines.push(`Last answered ${fmtAgo(now - b.last_ok_at)}`);
      if (b.last_error) lines.push(`Last error ${fmtAgo(now - b.last_error_at)}: ${b.last_error}`);
      list.append(h("li", { class: `blk h-${cls}` },
        h("div", { class: "pos" }, String(b.position)),
        h("div", { class: "bmain" },
          h("div", { class: "brow" }, h("strong", null, b.id), h("span", { class: `pill ${cls}` }, label + extra)),
          h("div", { class: "muted small" }, `${b.provider} · ${b.model} · ${b.host}`),
          lines.length ? h("div", { class: "small lines" }, lines.map((l) => h("div", null, l))) : null),
        h("div", { class: "bstats" },
          h("div", null, h("b", null, b.context_tokens ? fmtInt(b.context_tokens) : "–"), h("span", null, "context")),
          h("div", null, h("b", null, fmtInt(b.served_1h)), h("span", null, "answered (1 h)")),
          h("div", null, h("b", { class: b.failed_1h ? "warnt" : null }, fmtInt(b.failed_1h)), h("span", null, "failed (1 h)")),
          b.priced ? h("div", null, h("b", null, `$${b.spend_usd_today.toFixed(2)}${b.spend_cap ? ` / $${b.spend_cap.toFixed(2)}` : ""}`),
            h("span", null, b.spend_cap ? "spent / cap today" : "spent today")) : null)));
    }
    root.append(card(`Model chain: ${r.name}`,
      h("p", { class: "muted" }, `Clients ask for "${r.name}". Switchboard tries these top to bottom and uses the first that answers. `,
        r.context_tokens ? `It tells clients the context window is ${fmtInt(r.context_tokens)} tokens. ` : "",
        h("a", { href: "/settings" }, "Change the order or models")),
      list));
  }

  // Happening now
  const act = d.active.map((e) => h("li", null,
    h("a", { href: `/inspector#${encodeURIComponent(e.id)}` }, h("strong", null, e.client), ` → ${e.block || "choosing a block"}`),
    h("span", { class: `pill ${e.phase === "streaming" ? "ok" : "info"} pulse` }, e.phase === "streaming" ? "answering" : "waiting for first token"),
    h("span", { class: "num muted" }, fmtMs(e.elapsed_ms)),
    e.est_tokens ? h("span", { class: "num muted" }, `~${fmtInt(e.est_tokens)} tokens in`) : null));
  root.append(card("Happening now", act.length ? h("ul", { class: "now" }, act)
    : h("p", { class: "muted" }, "Nothing in progress. ", h("a", { href: "/inspector" }, "Recent requests"), " are on the Requests page.")));

  // Logging
  const lg = d.logging;
  const capOn = d.clients.filter((c) => c.capture);
  const all = h("input", { type: "checkbox", id: "cap-all" });
  all.checked = lg.capture_all;
  all.addEventListener("change", () => setCapture(null, all.checked));
  root.append(card("Logging",
    h("ul", { class: "kv" },
      h("li", null, h("span", null, "Request log"), h("span", null, `timing, routing and tokens for every request, kept ${lg.request_log_days} days`)),
      h("li", null, h("span", null, "Prompt capture"), h("span", null, lg.capture_all ? "every client"
        : capOn.length ? capOn.map((c) => c.name).join(", ") : "off for every client")),
      h("li", null, h("span", null, "Captures kept"), h("span", null, `${lg.capture_days} days, at most ${fmtInt(lg.capture_max_mb)} MB`))),
    h("label", { class: "switch all" }, all, h("span", null, h("strong", null, "Capture everything"),
      h("br"), h("span", { class: "muted" }, "Full prompts and responses for every client, whatever its own setting."))),
    h("ul", { class: "cp-list" }, d.clients.map((c) => {
      const box = h("input", { type: "checkbox", id: `cap-${c.name}`, disabled: lg.capture_all || null });
      box.checked = c.capture;
      box.addEventListener("change", () => setCapture(c.name, box.checked));
      const src = lg.capture_all ? "via capture everything" : c.override === null || c.override === undefined ? "from switchboard.yml" : "set here";
      return h("li", null, h("label", { for: `cap-${c.name}` }, box, h("span", null, c.name)), h("span", { class: "src" }, src),
        c.override !== null && c.override !== undefined && !lg.capture_all
          ? h("button", { type: "button", class: "linkbtn", onclick: () => setCapture(c.name, null) }, "reset") : null);
    }))));

  // Clients
  root.append(card("Clients",
    h("div", { class: "tbl" }, h("table", null,
      h("thead", null, h("tr", null, h("th", null, "Client"), h("th", null, "Role"), h("th", null, "Capture"),
        h("th", { class: "r" }, "Requests (1 h)"), h("th", null, "Last request"))),
      h("tbody", null, d.clients.map((c) => h("tr", null,
        h("td", null, c.name, c.name === d.you ? h("span", { class: "muted" }, " (you)") : null),
        h("td", null, c.admin ? "admin" : "client"),
        h("td", null, c.capture ? "on" : "off"),
        h("td", { class: "r num" }, fmtInt(c.requests_1h)),
        h("td", { class: "muted" }, c.last_seen ? c.last_seen.replace("T", " ").slice(0, 19) : "not since start"))))))));

  if (!d.config.writable) {
    root.append(h("p", { class: "muted small pad" }, `Settings can't be saved from the page: ${d.config.read_only_reason}`));
  }

  // Don't redraw a switch while it's being used.
  if (document.activeElement && document.activeElement.type === "checkbox" && $("page").contains(document.activeElement)) return;
  $("page").replaceChildren(root);
}

async function setCapture(client, on) {
  try { await api("/inspector/api/capture", { client, on }); } catch (e) { alert(`Couldn't change capture: ${e.message}`); }
  if (document.activeElement) document.activeElement.blur();
  refresh();
}

document.addEventListener("DOMContentLoaded", () => {
  refresh();
  timer = setInterval(refresh, 2000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
});
