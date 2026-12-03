"use strict";
// Exchanges an admin key for a session cookie, then reloads the page that was asked for.
document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("login-form");
  const key = document.getElementById("key");
  const err = document.getElementById("login-error");
  const btn = document.getElementById("login-btn");
  key.focus();
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    err.hidden = true;
    btn.disabled = true;
    try {
      const r = await fetch("/ui/api/login", {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json", "x-switchboard-ui": "1" },
        body: JSON.stringify({ key: key.value }),
      });
      if (r.ok) { location.reload(); return; }
      let msg = `HTTP ${r.status}`;
      try { msg = (await r.json()).error || msg; } catch { /* not JSON */ }
      err.textContent = msg;
      err.hidden = false;
      key.select();
    } catch (e) {
      err.textContent = `Couldn't reach Switchboard: ${e.message}`;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
});
