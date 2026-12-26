// Login page. With LUMEX_GATEWAY_LOGIN_DIR set, the gateway serves the frontend's built login.html template
// and its four anonymous assets; otherwise it serves this minimal built-in fallback at the same URLs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const CSRF_PLACEHOLDER = "__LUMEX_CSRF_TOKEN__";
const TEMPLATE_ASSETS = {
  "/assets/login.js": ["assets/login.js", "text/javascript; charset=utf-8"],
  "/assets/login.css": ["assets/login.css", "text/css; charset=utf-8"],
  "/assets/tokens.css": ["assets/tokens.css", "text/css; charset=utf-8"],
  "/assets/fonts/Inter.ttf": ["assets/fonts/Inter.ttf", "font/ttf"],
};

export const LOGIN_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "img-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

function escapeAttr(value) {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function loginHtml(csrfToken) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Lumex</title>
<link rel="stylesheet" href="/assets/login.css">
<script src="/assets/login.js" defer></script>
</head>
<body>
<main class="card">
<h1>Lumex</h1>
<form id="login" method="post" action="/login" autocomplete="on" novalidate>
<input type="hidden" name="csrfToken" value="${escapeAttr(csrfToken)}">
<input class="sr-only" type="text" name="username" value="Lumex" autocomplete="username" readonly tabindex="-1" aria-hidden="true">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus spellcheck="false">
<label class="check"><input id="remember" name="rememberDevice" type="checkbox"> Remember this device for 30 days</label>
<p class="hint">Leave this off on a shared or public computer.</p>
<button type="submit">Sign in</button>
<p id="status" role="status" aria-live="polite"></p>
</form>
</main>
</body>
</html>
`;
}

export const LOGIN_CSS = `:root{color-scheme:dark;--bg:#000;--surface:#111;--border:rgba(255,255,255,.1);--text:#f2f2f2;--muted:#9a9a9a;--accent:#ececec;--on-accent:#000;--red:#ff6b6b}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:13px/1.4 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;padding:16px}
.card{width:100%;max-width:340px;background:var(--surface);border:1px solid var(--border);border-radius:3px;padding:24px}
h1{font-size:15px;margin:0 0 16px}
label{display:block;margin:0 0 6px;color:var(--text)}
input[type=password]{width:100%;padding:8px 10px;margin:0 0 12px;background:#000;color:var(--text);border:1px solid var(--border);border-radius:2px;font:inherit}
.check{display:flex;gap:8px;align-items:center}
.hint{color:var(--muted);font-size:12px;margin:0 0 16px}
button{width:100%;padding:8px;border:0;border-radius:3px;background:var(--accent);color:var(--on-accent);font:inherit;font-weight:600;cursor:default}
button:disabled{opacity:.6}
#status{min-height:1.4em;margin:12px 0 0;color:var(--red)}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;padding:0;margin:-1px}
`;

export const LOGIN_JS = `"use strict";
(() => {
  const form = document.getElementById("login");
  const status = document.getElementById("status");
  const button = form.querySelector("button");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    status.textContent = "";
    button.disabled = true;
    try {
      const res = await fetch("/login", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json", "x-lumex-csrf": form.elements.csrfToken.value },
        body: JSON.stringify({ password: form.elements.password.value, rememberDevice: form.elements.rememberDevice.checked }),
      });
      const data = await res.json().catch(() => null);
      if (data && data.ok) { location.replace("/"); return; }
      const error = data && data.error;
      if (error === "rate_limited") status.textContent = "Too many attempts. Try again in " + (data.retryAfterSec || 60) + " seconds.";
      else if (error === "invalid_credentials") status.textContent = "Incorrect password.";
      else if (error === "forbidden") { status.textContent = "This page expired. Reloading…"; setTimeout(() => location.reload(), 800); }
      else status.textContent = "Lumex is unavailable right now.";
    } catch {
      status.textContent = "Lumex is unavailable right now.";
    } finally {
      button.disabled = false;
      form.elements.password.select();
    }
  });
})();
`;

function escapeTokenForTemplate(token) {
  if (!/^[A-Za-z0-9._-]+$/.test(token)) throw new Error("unexpected token characters");
  return token;
}

/**
 * Load the login page and its anonymous assets once at startup. Returns { html(token), assets: Map(url -> {type, body, etag}) }.
 * A configured directory that is incomplete, or a template without exactly one placeholder, throws (fail closed).
 */
export function loadLoginBundle(loginDir) {
  const asset = (type, body) => ({ type, body, etag: `"${crypto.createHash("sha256").update(body).digest("base64url").slice(0, 27)}"` });
  if (!loginDir) {
    return {
      html: loginHtml,
      assets: new Map([
        ["/assets/login.js", asset("text/javascript; charset=utf-8", Buffer.from(LOGIN_JS))],
        ["/assets/login.css", asset("text/css; charset=utf-8", Buffer.from(LOGIN_CSS))],
      ]),
    };
  }
  const template = fs.readFileSync(path.join(loginDir, "login.html"), "utf8");
  const parts = template.split(CSRF_PLACEHOLDER);
  if (parts.length !== 2) throw new Error("login.html must contain the CSRF placeholder exactly once");
  const assets = new Map();
  for (const [url, [file, type]] of Object.entries(TEMPLATE_ASSETS)) {
    assets.set(url, asset(type, fs.readFileSync(path.join(loginDir, file))));
  }
  return { html: (token) => parts[0] + escapeTokenForTemplate(token) + parts[1], assets };
}
