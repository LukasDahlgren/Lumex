/**
 * Lumex Web Share — gateway login client (GET /login -> POST /login).
 * Self-contained (zero imports) so the gateway only needs to allowlist tokens.css,
 * Inter.ttf, login.css and login.js anonymously.
 *
 * Contract (app/src/shared/web-share-browser.ts):
 * - Hidden <input name="csrfToken"> populated by gateway GET /login
 * - POST /login JSON { password, rememberDevice } with x-lumex-csrf header
 * - Never stores passwords or session credentials in browser storage or URLs
 */

export const CSRF_HEADER = "x-lumex-csrf";
export const CSRF_PLACEHOLDER = "__LUMEX_CSRF_TOKEN__";
export const LOGIN_NOTICE_KEY = "lumex_web_share_login_notice";

export function formatRetryAfter(seconds) {
  const sec = Math.max(1, Math.ceil(Number(seconds) || 0));
  if (sec < 60) return `${sec} ${sec === 1 ? "second" : "seconds"}`;
  const mins = Math.ceil(sec / 60);
  return `${mins} ${mins === 1 ? "minute" : "minutes"}`;
}

export function parseRetryAfterSec(data, response) {
  const fromBody = Number(data && data.retryAfterSec);
  if (Number.isFinite(fromBody) && fromBody > 0) return Math.ceil(fromBody);
  const header = response && response.headers && typeof response.headers.get === "function"
    ? response.headers.get("retry-after")
    : null;
  if (header) {
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed);
  }
  return 0;
}

export function describeLoginError(code, retryAfterSec = 0) {
  switch (code) {
    case "invalid_credentials":
      return {
        message: "Incorrect password. Try again.",
        tone: "error",
        needsReload: false,
      };
    case "rate_limited":
      return {
        message: retryAfterSec > 0
          ? `Too many sign-in attempts. Try again in ${formatRetryAfter(retryAfterSec)}.`
          : "Too many sign-in attempts. Wait a moment and try again.",
        tone: "warn",
        needsReload: false,
      };
    case "forbidden":
      return {
        message: "This sign-in form has expired. Reload the page and try again.",
        tone: "error",
        needsReload: true,
      };
    case "bad_request":
      return {
        message: "Enter the password and try again.",
        tone: "error",
        needsReload: false,
      };
    case "unavailable":
      return {
        message: "Lumex is currently unavailable. Try again once it is running on the host.",
        tone: "warn",
        needsReload: false,
      };
    case "missing_csrf":
      return {
        message: "This sign-in form is missing its security token. Reload the page and try again.",
        tone: "error",
        needsReload: true,
      };
    default:
      return {
        message: "Could not reach Lumex. Check your connection and try again.",
        tone: "error",
        needsReload: false,
      };
  }
}

export function describeLoginNotice(code) {
  if (code === "expired") {
    return { message: "Your session expired. Sign in again to continue.", tone: "warn" };
  }
  if (code === "signed_out") {
    return { message: "You signed out of this browser.", tone: "info" };
  }
  return null;
}

function consumeNotice(storage) {
  if (!storage) return null;
  try {
    const value = storage.getItem(LOGIN_NOTICE_KEY);
    if (value) storage.removeItem(LOGIN_NOTICE_KEY);
    return value || null;
  } catch {
    return null;
  }
}

function readCsrfToken(form, csrfInput) {
  const input = csrfInput || (form && form.elements && form.elements.csrfToken) || null;
  const raw = input && typeof input.value === "string" ? input.value.trim() : "";
  if (!raw || raw === CSRF_PLACEHOLDER) return "";
  return raw;
}

async function parseJsonSafe(response) {
  if (!response || typeof response.text !== "function") {
    if (response && typeof response.json === "function") {
      try { return await response.json(); } catch { return null; }
    }
    return null;
  }
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createLoginController({
  doc = globalThis.document,
  win = globalThis.window,
  fetchImpl = globalThis.fetch ? globalThis.fetch.bind(globalThis) : null,
  storage = (() => {
    try { return globalThis.sessionStorage; } catch { return null; }
  })(),
  navigate = (url) => win && win.location && win.location.replace(url),
  reload = () => win && win.location && win.location.reload(),
  setIntervalFn = (fn, ms) => (win ? win.setInterval(fn, ms) : setInterval(fn, ms)),
  clearIntervalFn = (id) => (win ? win.clearInterval(id) : clearInterval(id)),
} = {}) {
  if (!doc) return null;
  const $ = (id) => doc.getElementById(id);
  const form = $("loginForm");
  const passwordInput = $("passwordInput");
  const rememberInput = $("rememberDeviceInput");
  const csrfInput = $("csrfTokenInput");
  const submitBtn = $("loginSubmitBtn");
  const reloadBtn = $("loginReloadBtn");
  const errorEl = $("loginError");
  const noticeEl = $("loginNotice");
  const toggleBtn = $("passwordToggleBtn");
  if (!form || !passwordInput || !rememberInput || !submitBtn || !errorEl) return null;

  let submitting = false;
  let retryTimer = null;
  let retryRemainingSec = 0;

  function stopRetryTimer() {
    if (retryTimer !== null) {
      clearIntervalFn(retryTimer);
      retryTimer = null;
    }
    retryRemainingSec = 0;
  }

  function showError(message, { tone = "error", needsReload = false } = {}) {
    errorEl.textContent = message;
    if (errorEl.dataset) errorEl.dataset.tone = tone;
    errorEl.hidden = false;
    if (reloadBtn) reloadBtn.hidden = !needsReload;
  }

  function clearError() {
    errorEl.textContent = "";
    errorEl.hidden = true;
    if (reloadBtn) reloadBtn.hidden = true;
  }

  function startRetryCountdown(seconds) {
    stopRetryTimer();
    retryRemainingSec = Math.max(1, Math.ceil(seconds));
    submitBtn.disabled = true;
    const render = () => {
      const info = describeLoginError("rate_limited", retryRemainingSec);
      showError(info.message, info);
      submitBtn.textContent = `Try again in ${retryRemainingSec}s`;
    };
    render();
    retryTimer = setIntervalFn(() => {
      retryRemainingSec -= 1;
      if (retryRemainingSec <= 0) {
        stopRetryTimer();
        submitBtn.disabled = false;
        submitBtn.textContent = "Sign in";
        clearError();
        return;
      }
      render();
    }, 1000);
  }

  function bindKeyboardNav() {
    if (!doc.addEventListener || !doc.body || !doc.body.classList) return;
    doc.addEventListener("keydown", (event) => {
      if (event.key === "Tab" || event.key.startsWith("Arrow") || event.key === "Enter" || event.key === " ") {
        doc.body.classList.add("keyboard-nav");
      }
    });
    doc.addEventListener("pointerdown", () => {
      doc.body.classList.remove("keyboard-nav");
    });
  }

  async function submit(event) {
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    if (submitting || retryRemainingSec > 0) return { ok: false, error: "busy" };

    clearError();
    // Never trim or truncate passwords silently (passphrases may include spaces and be long).
    const password = typeof passwordInput.value === "string" ? passwordInput.value : "";
    if (password.length === 0) {
      const info = describeLoginError("bad_request");
      showError(info.message, info);
      if (typeof passwordInput.focus === "function") passwordInput.focus();
      return { ok: false, error: "bad_request" };
    }

    const csrfToken = readCsrfToken(form, csrfInput);
    if (!csrfToken) {
      const info = describeLoginError("missing_csrf");
      showError(info.message, info);
      return { ok: false, error: "missing_csrf" };
    }

    if (typeof fetchImpl !== "function") {
      const info = describeLoginError("network");
      showError(info.message, info);
      return { ok: false, error: "network" };
    }

    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "Signing in…";

    try {
      const response = await fetchImpl("/login", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          [CSRF_HEADER]: csrfToken,
        },
        body: JSON.stringify({
          password,
          rememberDevice: rememberInput.checked === true,
        }),
      });

      const data = await parseJsonSafe(response);

      if (response.ok && data && data.ok === true && data.session) {
        passwordInput.value = "";
        navigate("/");
        return data;
      }

      const retryAfterSec = parseRetryAfterSec(data, response);
      let code = data && typeof data.error === "string" ? data.error : "";
      if (!code) {
        if (response.status === 429) code = "rate_limited";
        else if (response.status === 401) code = "invalid_credentials";
        else if (response.status === 403) code = "forbidden";
        else if (response.status === 503) code = "unavailable";
        else if (response.status === 400) code = "bad_request";
        else code = "network";
      }

      if (code === "rate_limited" && retryAfterSec > 0) {
        startRetryCountdown(retryAfterSec);
        return { ok: false, error: "rate_limited", retryAfterSec };
      }

      const info = describeLoginError(code, retryAfterSec);
      showError(info.message, info);
      if (code === "invalid_credentials") {
        if (typeof passwordInput.select === "function") passwordInput.select();
        if (typeof passwordInput.focus === "function") passwordInput.focus();
      }
      return { ok: false, error: code, ...(retryAfterSec > 0 ? { retryAfterSec } : {}) };
    } catch {
      const info = describeLoginError("network");
      showError(info.message, info);
      return { ok: false, error: "network" };
    } finally {
      submitting = false;
      if (retryRemainingSec <= 0) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Sign in";
      }
    }
  }

  function init() {
    bindKeyboardNav();
    rememberInput.checked = false;

    const notice = describeLoginNotice(consumeNotice(storage));
    if (notice && noticeEl) {
      noticeEl.textContent = notice.message;
      if (noticeEl.dataset) noticeEl.dataset.tone = notice.tone;
      noticeEl.hidden = false;
    }

    if (toggleBtn) {
      toggleBtn.addEventListener("click", () => {
        const showing = passwordInput.type === "text";
        passwordInput.type = showing ? "password" : "text";
        toggleBtn.setAttribute("aria-pressed", String(!showing));
        toggleBtn.setAttribute("aria-label", showing ? "Show password" : "Hide password");
      });
    }

    if (reloadBtn) {
      reloadBtn.addEventListener("click", () => reload());
    }

    form.addEventListener("submit", submit);
    if (typeof passwordInput.focus === "function") passwordInput.focus();
  }

  function destroy() {
    stopRetryTimer();
  }

  return { init, submit, destroy };
}

if (typeof document !== "undefined" && document.getElementById && document.getElementById("loginForm")) {
  const controller = createLoginController();
  controller?.init();
}
