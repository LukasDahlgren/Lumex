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
  const savedGroup = $("remoteHostSavedGroup");
  const savedList = $("remoteHostSavedList");

  let busy = false;
  let currentState = null;
  let savedKey = "";

  function setError(message) {
    if (!errorEl) return;
    errorEl.textContent = message || "";
    errorEl.hidden = !message;
  }

  /** Hosts used before. Labels come from what the user typed, and are only ever set as text. */
  function renderSavedHosts(state) {
    if (!savedGroup || !savedList) return;
    const hosts = Array.isArray(state?.savedHosts) ? state.savedHosts : [];
    savedGroup.hidden = !hosts.length;
    const key = JSON.stringify([busy, hosts]);
    if (key === savedKey) return; // keeps focus and hover while the state updates
    savedKey = key;
    savedList.replaceChildren(...hosts.map((saved) => {
      const make = (tag, className, text) => {
        const node = document.createElement(tag);
        node.className = className;
        if (text) node.textContent = text;
        return node;
      };
      const row = make("div", "settings-card-row setup-settings-row");
      const text = make("span", "settings-check-text");
      const last = saved.lastConnectedAt ? new Date(saved.lastConnectedAt).toLocaleDateString(undefined, { dateStyle: "medium" }) : "";
      const hint = [saved.remembered ? "Signed in" : "Password needed", last && `Last used ${last}`].filter(Boolean).join(" · ");
      text.append(make("strong", "", saved.hostLabel), make("span", "folder-hint", hint));
      const button = (className, label, title, run) => {
        const node = make("button", className, label);
        node.type = "button";
        node.title = title;
        node.disabled = busy;
        node.setAttribute("aria-label", `${label} ${saved.hostLabel}`);
        node.addEventListener("click", () => void run(saved));
        return node;
      };
      const actions = make("div", "remote-host-actions");
      actions.append(
        button("btn", saved.remembered ? "Connect" : "Sign in", saved.remembered ? "Connect without the password" : "Sign in with the password", handleSavedConnect),
        button("btn btn-danger-ghost", "Forget", "Remove this host and sign this computer out there", handleForget),
      );
      row.append(text, actions);
      return row;
    }));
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
    const meta = view?.settings.meta || (state?.savedHosts?.length
      ? "Connect to a saved host, or sign in to another computer below."
      : "Connect to another computer running Lumex Browser Access over HTTPS.");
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
    renderSavedHosts(state);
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

  function askPassword(url) {
    if (urlInput) urlInput.value = url;
    passwordInput?.focus();
  }

  async function handleSavedConnect(saved) {
    if (busy) return;
    setError("");
    if (!saved.remembered && !currentState?.enabled) {
      askPassword(saved.url);
      return;
    }
    busy = true;
    renderState(currentState);
    let state = null;
    try {
      const res = await lumex.connectSavedRemoteHost(saved.url);
      state = res?.state || null;
      renderState(state);
      if (res?.ok) showToast(`Connected to ${saved.hostLabel}`, "ok");
      else if (!state?.enabled) setError(res?.error || "Could not connect to the remote host.");
      // Even a host that is away replaces the library; its status and retries show from here on.
      await loadLibrary(false);
    } catch (err) {
      setError(err?.message || "Could not connect to the remote host.");
    } finally {
      busy = false;
      renderState(currentState);
      if (state?.status === "signed-out") askPassword(saved.url);
    }
  }

  async function handleForget(saved) {
    if (busy) return;
    setError("");
    busy = true;
    renderState(currentState);
    try {
      const res = await lumex.forgetRemoteHost(saved.url);
      renderState(res?.state || null);
      if (urlInput?.value === saved.url) urlInput.value = "";
      showToast(res?.error || `Forgot ${saved.hostLabel}`, res?.error ? "warn" : "ok");
    } catch (err) {
      setError(err?.message || "Could not forget the host.");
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
