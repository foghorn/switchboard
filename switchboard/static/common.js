// Shared by every Switchboard page. Every value from Switchboard is inserted with
// textContent, never as HTML: prompts and settings routinely contain markup.
"use strict";

const $ = (id) => document.getElementById(id);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;  // CSSOM, which the page's CSP allows (style attributes it blocks)
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const fmtInt = (n) => (n === null || n === undefined ? "–" : Math.round(n).toLocaleString());
function fmtMs(ms) {
  if (ms === null || ms === undefined) return "–";
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  return `${Math.floor(s / 60)} m ${Math.round(s % 60)} s`;
}
const fmtTime = (ts) => (ts ? ts.slice(11, 19) : "");
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "");

function fmtAgo(seconds) {
  if (seconds === null || seconds === undefined) return "never";
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
}

// Calls Switchboard's page API with the session cookie. A 401 means the session ended
// (signed out elsewhere, or the key changed): reloading shows the sign-in form.
async function api(path, payload, method) {
  const opts = { headers: { "x-switchboard-ui": "1" }, cache: "no-store", credentials: "same-origin" };
  if (payload !== undefined) {
    opts.method = method || "POST";
    opts.headers["content-type"] = "application/json";
    opts.body = JSON.stringify(payload);
  }
  const r = await fetch(path, opts);
  let body = null;
  try { body = await r.json(); } catch { /* empty */ }
  if (r.status === 401) { location.reload(); throw new Error("Signed out"); }
  if (!r.ok) {
    const err = new Error((body && body.error) || `HTTP ${r.status}`);
    err.status = r.status;
    err.body = body;
    throw err;
  }
  return body;
}

async function signOut() {
  try { await api("/ui/api/logout", {}); } catch { /* reload anyway */ }
  location.href = "/";
}

document.addEventListener("DOMContentLoaded", () => {
  for (const a of document.querySelectorAll(".nav a")) {
    if (a.getAttribute("href") === location.pathname) a.setAttribute("aria-current", "page");
  }
  const so = $("signout");
  if (so) so.addEventListener("click", signOut);
});
