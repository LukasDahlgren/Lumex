/**
 * Settings -> Remote host: connect this desktop app to another machine's HTTPS Web Share Gateway
 * so every movie on that host (Drive + host-local files) appears and streams natively here.
 */
(() => {
"use strict";

const { describeRemoteHost, isRemoteHostDown } = window.LumexRemoteHostStatus;
let initializedApi = null;

function initRemoteHostSettings(host) {
  if (initializedApi) return initializedApi;
  const { $, lumex, showToast, loadLibrary } = host;
  const pane = $("settingsPaneRemoteHost");
  if (!pane || typeof lumex.getRemoteHostState !== "function") {
    return { refresh: async () => {} };
  }

  const statusDot = $("remoteHostStatusDot");
  const statusTitle = $("remoteHostStatusTitle");
  const statusMeta = $("remoteHostStatusMeta");
  const statusActions = $("remoteHostStatusActions");
  const refreshBtn = $("remoteHostRefreshBtn");
  const disconnectBtn = $("remoteHostDisconnectBtn");
  const urlInput = $("remoteHostUrlInput");
  const passwordInput = $("remoteHostPasswordInput");
  const connectBtn = $("remoteHostConnectBtn");
  const errorEl = $("remoteHostError");
  const connectGroup = $("remoteHostConnectGroup");
  const connectTitle = $("remoteHostConnectTitle");

  let busy = false;
  let currentState = null;

  function setError(message) {
    if (!errorEl) return;
    errorEl.textContent = message || "";
    errorEl.hidden = !message;
  }

  function renderState(state) {
    currentState = state || null;
    const view = describeRemoteHost(state);
    const signedOut = state?.status === "signed-out";
    const connected = Boolean(state?.connected);

    if (statusDot) {
      const tone = view?.chip.tone;
      statusDot.classList.toggle("is-ok", tone === "ok");
      statusDot.classList.toggle("is-warn", tone === "warn");
      statusDot.classList.toggle("is-error", tone === "error");
    }
    // Written only on change, so the live region does not repeat itself.
    const title = view?.settings.title || "Not connected";
    const meta = view?.settings.meta || "Connect to another computer running Lumex Browser Access over HTTPS.";
    if (statusTitle && statusTitle.textContent !== title) statusTitle.textContent = title;
    if (statusMeta && statusMeta.textContent !== meta) statusMeta.textContent = meta;
    if (statusActions) statusActions.hidden = !view;
    // Signing in only makes sense without a host or after being signed out; otherwise Disconnect comes first.
    if (connectGroup) connectGroup.hidden = Boolean(view) && !signedOut;
    if (connectTitle) connectTitle.textContent = signedOut ? "Sign in again" : "Connect to host";
    if (urlInput && state?.url && !urlInput.value.trim()) {
      urlInput.value = state.url;
    }
    if (connectBtn) {
      connectBtn.textContent = busy ? "Connecting…" : signedOut ? "Sign in" : "Connect";
      connectBtn.disabled = busy;
    }
    if (refreshBtn) {
      refreshBtn.hidden = signedOut && !state?.signInLocked;
      refreshBtn.textContent = connected ? "Refresh" : "Retry";
      refreshBtn.disabled = busy;
    }
    if (disconnectBtn) disconnectBtn.disabled = busy;
  }

  async function refresh() {
    try {
      const state = await lumex.getRemoteHostState();
      renderState(state);
    } catch {
      // Ignore transient IPC errors while settings open.
    }
  }

  async function handleConnect() {
    if (busy) return;
    setError("");
    const url = (urlInput?.value || "").trim();
    const password = passwordInput?.value || "";
    if (!url) {
      setError("Enter the host's HTTPS address (for example, https://lumex.example.com).");
      urlInput?.focus();
      return;
    }
    if (!password) {
      setError("Enter the host's Browser Access password.");
      passwordInput?.focus();
      return;
    }
    busy = true;
    renderState(currentState);
    try {
      const res = await lumex.connectRemoteHost({ url, password });
      if (passwordInput) passwordInput.value = "";
      renderState(res?.state || null);
      if (!res?.ok) {
        setError(res?.error || "Could not connect to the remote host.");
        return;
      }
      const label = res.state?.hostLabel || url;
      showToast(`Connected to ${label}`, "ok");
      await loadLibrary(false);
    } catch (err) {
      setError(err?.message || "Could not connect to the remote host.");
    } finally {
      busy = false;
      renderState(currentState);
    }
  }

  async function handleTest() {
    if (busy) return;
    setError("");
    const wasDown = isRemoteHostDown(currentState);
    busy = true;
    renderState(currentState);
    try {
      const res = await lumex.testRemoteHost();
      renderState(res?.state || null);
      // The status above says what is wrong, and app.js reloads the library after a reconnect.
      if (!res?.ok || wasDown) return;
      showToast(`Refreshed ${res.state?.movieCount || 0} movies from ${res.state?.hostLabel || "host"}`, "ok");
      await loadLibrary(false);
    } catch (err) {
      setError(err?.message || "Could not refresh remote host.");
    } finally {
      busy = false;
      renderState(currentState);
    }
  }

  async function handleDisconnect() {
    if (busy) return;
    setError("");
    busy = true;
    renderState(currentState);
    try {
      const res = await lumex.disconnectRemoteHost();
      if (passwordInput) passwordInput.value = "";
      renderState(res?.state || null);
      if (urlInput) urlInput.value = "";
      showToast(res?.error || "Disconnected from remote host", res?.error ? "warn" : "ok");
      await loadLibrary(false);
    } catch (err) {
      setError(err?.message || "Could not disconnect from remote host.");
    } finally {
      busy = false;
      renderState(currentState);
    }
  }

  connectBtn?.addEventListener("click", () => void handleConnect());
  refreshBtn?.addEventListener("click", () => void handleTest());
  disconnectBtn?.addEventListener("click", () => void handleDisconnect());

  const onEnterConnect = (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    void handleConnect();
  };
  urlInput?.addEventListener("keydown", onEnterConnect);
  passwordInput?.addEventListener("keydown", onEnterConnect);

  $("settingsBtn")?.addEventListener("click", () => {
    setError("");
    void refresh();
  });
  $("settingsTabRemoteHost")?.addEventListener("click", () => {
    setError("");
    void refresh();
  });

  lumex.onRemoteHostState?.((state) => renderState(state));

  initializedApi = { refresh };
  return initializedApi;
}

window.LumexRemoteHostSettings = { init: initRemoteHostSettings };
})();
