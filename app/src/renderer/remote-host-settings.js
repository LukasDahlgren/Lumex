/**
 * Settings -> Remote host: connect this desktop app to another machine's HTTPS Web Share Gateway
 * so every movie on that host (Drive + host-local files) appears and streams natively here.
 */
(() => {
"use strict";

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

  let busy = false;
  let currentState = null;

  function setError(message) {
    if (!errorEl) return;
    errorEl.textContent = message || "";
    errorEl.hidden = !message;
  }

  function renderState(state) {
    currentState = state || null;
    const enabled = Boolean(state?.enabled);
    const connected = Boolean(state?.connected);
    const needsAuth = Boolean(state?.needsAuth);
    const hostLabel = state?.hostLabel || state?.url || "";
    const count = Number(state?.movieCount) || 0;

    if (statusDot) {
      statusDot.classList.toggle("is-ok", connected);
      statusDot.classList.toggle("is-warn", enabled && !connected);
    }
    if (statusTitle) {
      if (connected) {
        statusTitle.textContent = `Connected to ${hostLabel}`;
      } else if (enabled && needsAuth) {
        statusTitle.textContent = `Sign in again to ${hostLabel}`;
      } else if (enabled) {
        statusTitle.textContent = `Host unreachable (${hostLabel})`;
      } else {
        statusTitle.textContent = "Not connected";
      }
    }
    if (statusMeta) {
      if (connected) {
        statusMeta.textContent = count > 0
          ? `${count} ${count === 1 ? "movie" : "movies"} available from this host (including local files on that machine).`
          : "Connected. Every movie shared on this host appears in your library.";
      } else if (enabled && state?.error) {
        statusMeta.textContent = state.error;
      } else if (enabled && needsAuth) {
        statusMeta.textContent = "Your 30-day session expired or was revoked on the host. Enter the password below to reconnect.";
      } else {
        statusMeta.textContent = "Connect to another computer running Lumex Browser Access over HTTPS.";
      }
    }
    if (statusActions) statusActions.hidden = !enabled;
    if (urlInput && state?.url && !urlInput.value.trim()) {
      urlInput.value = state.url;
    }
    if (connectBtn) {
      connectBtn.textContent = busy
        ? "Connecting…"
        : enabled ? "Sign in & reconnect" : "Connect";
      connectBtn.disabled = busy;
    }
    if (refreshBtn) refreshBtn.disabled = busy;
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
    busy = true;
    renderState(currentState);
    try {
      const res = await lumex.testRemoteHost();
      renderState(res?.state || null);
      if (!res?.ok) {
        setError(res?.error || "Could not refresh remote host.");
        return;
      }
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
      showToast("Disconnected from remote host", "ok");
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

  initializedApi = { refresh };
  return initializedApi;
}

window.LumexRemoteHostSettings = { init: initRemoteHostSettings };
})();
