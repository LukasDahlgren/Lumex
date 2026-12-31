/**
 * Settings -> Remote host: connect this desktop app to another machine's HTTPS Web Share Gateway
 * so every movie on that host (Drive + host-local files) appears and streams natively here.
 */
(() => {
"use strict";

const { describeRemoteHost, isRemoteHostDown } = window.LumexRemoteHostStatus;
let initializedApi = null;
const ARROW = (d) => `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const MOVES = [[-1, ARROW("m6 15 6-6 6 6"), "up"], [1, ARROW("m6 9 6 6 6-6"), "down"]];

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
  const savedTitle = $("remoteHostSavedTitle");
  const autoGroup = $("remoteHostAutoGroup");
  const autoToggle = $("remoteHostAutoToggle");
  const wakeRow = $("remoteHostWakeRow");
  const wakeToggle = $("remoteHostWakeToggle");
  const wakeHint = $("remoteHostWakeHint");

  let busy = false;
  let currentState = null;
  let savedKey = "";

  const isRemoteHostLabEnabled = () => !window.LumexLabs || window.LumexLabs.isEnabled("remoteHost");

  function setError(message) {
    if (!errorEl) return;
    errorEl.textContent = message || "";
    errorEl.hidden = !message;
  }

  const isAuto = (state) => Boolean(state?.auto?.enabled);

  /** All hosts in the order Lumex tries them, or only the ones not connected now when the owner picks by hand. */
  function listedHosts(state) {
    const saved = Array.isArray(state?.savedHosts) ? state.savedHosts : [];
    if (!isAuto(state)) return saved;
    const active = state.enabled ? { url: state.url, hostLabel: state.hostLabel, remembered: state.remembered, active: true } : null;
    return state.auto.order.map((url) => (active?.url === url ? active : saved.find((h) => h.url === url))).filter(Boolean);
  }

  function savedHint(saved, index, state) {
    const last = saved.lastConnectedAt ? new Date(saved.lastConnectedAt).toLocaleDateString(undefined, { dateStyle: "medium" }) : "";
    const status = saved.active ? (state.connected ? "In use now" : "Not answering") : saved.remembered ? "Signed in" : "Password needed";
    return [isAuto(state) && (index ? "Fallback" : "First choice"), status, last && `Last used ${last}`].filter(Boolean).join(" · ");
  }

  /** Labels come from what the user typed, and are only ever set as text. */
  function renderSavedHosts(state) {
    if (!savedGroup || !savedList) return;
    const auto = isAuto(state);
    const hosts = listedHosts(state);
    savedGroup.hidden = !hosts.length;
    if (savedTitle) savedTitle.textContent = auto ? "Computers to stream from" : "Saved hosts";
    const hints = hosts.map((saved, index) => savedHint(saved, index, state));
    const key = JSON.stringify([busy, auto, hosts, hints]);
    if (key === savedKey) return; // keeps focus and hover while the state updates
    savedKey = key;
    const pressed = savedList.contains(document.activeElement) ? document.activeElement.dataset : null;
    const focus = pressed?.move ? { url: pressed.url, move: pressed.move } : null;
    const make = (tag, className, text) => {
      const node = document.createElement(tag);
      node.className = className;
      if (text) node.textContent = text;
      return node;
    };
    const makeRow = (title, hint) => {
      const row = make("div", "settings-card-row setup-settings-row");
      const text = make("span", "settings-check-text");
      text.append(make("strong", "", title), make("span", "folder-hint", hint));
      row.append(text);
      return row;
    };
    const rows = hosts.map((saved, index) => {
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
      if (!saved.active) {
        if (!auto || !saved.remembered) {
          actions.append(button("btn", saved.remembered ? "Connect" : "Sign in", saved.remembered ? "Connect without the password" : "Sign in with the password", handleSavedConnect));
        }
        actions.append(button("btn btn-danger-ghost", "Forget", "Remove this host and sign this computer out there", handleForget));
      }
      if (auto && hosts.length > 1) {
        const moves = make("div", "shelf-settings-moves");
        for (const [step, icon, word] of MOVES) {
          const node = make("button", "btn btn-icon");
          node.type = "button";
          node.innerHTML = icon;
          node.title = `Move ${word}`;
          node.setAttribute("aria-label", `Move ${saved.hostLabel} ${word}`);
          node.dataset.move = String(step);
          node.dataset.url = saved.url;
          node.disabled = busy || !hosts[index + step];
          node.addEventListener("click", () => void move(saved.url, step));
          moves.append(node);
        }
        actions.append(moves);
      }
      const row = makeRow(saved.hostLabel, hints[index]);
      row.append(actions);
      return row;
    });
    if (auto && rows.length) rows.push(makeRow("This computer", "Its own library, when none of the others is available"));
    savedList.replaceChildren(...rows);
    if (focus) {
      // At the top or bottom the pressed button is disabled; keep focus on the row's other arrow.
      const buttons = [...savedList.querySelectorAll("[data-move]")].filter((node) => node.dataset.url === focus.url && !node.disabled);
      (buttons.find((node) => node.dataset.move === focus.move) ?? buttons[0])?.focus();
    }
  }

  function renderAuto(state) {
    if (!autoGroup) return;
    const auto = state?.auto;
    const first = listedHosts(state)[0];
    autoGroup.hidden = !auto?.order?.length;
    autoToggle.checked = isAuto(state);
    wakeRow.hidden = !isAuto(state);
    wakeToggle.checked = Boolean(auto?.wake);
    const hint = auto?.canWake
      ? "The wake-up comes from another of your computers at home that is on, with Allow control chosen on its Sharing page."
      : `Not ready yet. Choose Allow control on the Sharing page of ${first?.hostLabel || "that computer"}, and on one that is always on at home.`;
    if (wakeHint.textContent !== hint) wakeHint.textContent = hint;
  }

  async function setAuto(change) {
    if (!isRemoteHostLabEnabled()) return;
    try {
      renderState(await lumex.setRemoteHostAuto(change));
    } catch (err) {
      renderState(currentState);
      setError(err?.message || "Could not save that.");
    }
  }

  function move(url, step) {
    const order = [...currentState.auto.order];
    const from = order.indexOf(url);
    if (from < 0 || !order[from + step]) return undefined;
    [order[from], order[from + step]] = [order[from + step], order[from]];
    return setAuto({ order });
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
    // Without the automatic choice, Disconnect comes before signing in to another host.
    const auto = isAuto(state);
    if (connectGroup) connectGroup.hidden = Boolean(state?.enabled) && !signedOut && !auto;
    if (connectTitle) connectTitle.textContent = signedOut ? "Sign in again" : auto && state.auto.order.length ? "Add a computer" : "Connect to host";
    if (urlInput && state?.url && (signedOut || !auto) && !urlInput.value.trim()) {
      urlInput.value = state.url;
    }
    if (connectBtn) {
      connectBtn.textContent = busy ? "Connecting…" : signedOut ? "Sign in" : "Connect";
      connectBtn.disabled = busy;
    }
    if (refreshBtn) {
      refreshBtn.hidden = signedOut && !state?.signInLocked;
      refreshBtn.textContent = view?.local ? "Check now" : connected ? "Refresh" : "Retry";
      refreshBtn.disabled = busy;
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = Boolean(view?.local);
      disconnectBtn.disabled = busy;
    }
    renderAuto(state);
    renderSavedHosts(state);
  }

  async function refresh() {
    if (!isRemoteHostLabEnabled()) {
      renderState(null);
      return;
    }
    try {
      const state = await lumex.getRemoteHostState();
      renderState(state);
    } catch {
      // Ignore transient IPC errors while settings open.
    }
  }

  async function handleConnect() {
    if (busy || !isRemoteHostLabEnabled()) return;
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
      if (res?.ok && urlInput) urlInput.value = "";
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
    if (busy || !isRemoteHostLabEnabled()) return;
    setError("");
    const wasDown = isRemoteHostDown(currentState);
    const wasLocal = !currentState?.enabled;
    busy = true;
    renderState(currentState);
    try {
      const res = await lumex.testRemoteHost();
      renderState(res?.state || null);
      if (wasLocal) {
        // app.js shows the other computer's library when one was found.
        if (!res?.ok) showToast(res?.error || "None of your computers answered.", "warn");
        return;
      }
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
    if (busy || !isRemoteHostLabEnabled()) return;
    setError("");
    const wasAuto = isAuto(currentState);
    busy = true;
    renderState(currentState);
    try {
      const res = await lumex.disconnectRemoteHost();
      if (passwordInput) passwordInput.value = "";
      renderState(res?.state || null);
      if (urlInput) urlInput.value = "";
      showToast(res?.error || (wasAuto ? "Disconnected. Lumex no longer chooses the computer automatically." : "Disconnected from remote host"), res?.error ? "warn" : "ok");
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
    if (busy || !isRemoteHostLabEnabled()) return;
    setError("");
    if (!saved.remembered && (!currentState?.enabled || isAuto(currentState))) {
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
    if (busy || !isRemoteHostLabEnabled()) return;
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
  autoToggle?.addEventListener("change", () => void setAuto({ enabled: autoToggle.checked }));
  wakeToggle?.addEventListener("change", () => void setAuto({ wake: wakeToggle.checked }));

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

  lumex.onRemoteHostState?.((state) => renderState(isRemoteHostLabEnabled() ? state : null));
  window.LumexLabs?.onChange?.((_features, _state, changed) => {
    if (!changed || !changed.includes("remoteHost")) return;
    setError("");
    if (isRemoteHostLabEnabled()) {
      void refresh();
    } else {
      renderState(null);
    }
  });

  initializedApi = { refresh };
  return initializedApi;
}

window.LumexRemoteHostSettings = { init: initRemoteHostSettings };
})();
