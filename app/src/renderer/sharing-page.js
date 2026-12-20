/**
 * Sharing page (main pane): one device list (online now, then paired devices that are away) with
 * the movie poster for whatever each device is playing, plus the Addresses card's TV (DLNA) rows.
 * The Start/Stop Sharing button and the pairing card are driven by tv-settings.js. app.js owns
 * navigation.
 */
(() => {
"use strict";

const POLL_MS = 1000;
const UNITS = ["B", "KB", "MB", "GB", "TB"];

function formatBytes(bytes) {
  let b = Math.max(0, Number(bytes) || 0);
  let i = 0;
  while (b >= 1024 && i < UNITS.length - 1) {
    b /= 1024;
    i++;
  }
  return `${b >= 100 || i === 0 ? Math.round(b) : b.toFixed(1)} ${UNITS[i]}`;
}

function formatRate(bitsPerSecond) {
  const mbps = (Number(bitsPerSecond) || 0) / 1e6;
  if (mbps <= 0) return "0 Mbps";
  if (mbps < 1) return `${Math.round(mbps * 1000)} kbps`;
  return `${mbps >= 100 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

function formatDuration(ms) {
  const mins = Math.max(0, Math.floor((Number(ms) || 0) / 60000));
  if (mins < 1) return "<1 min";
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)} h ${mins % 60} min`;
}

function formatAgo(ms) {
  const mins = Math.max(0, Math.round((Number(ms) || 0) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.round(mins / 60)} h ago`;
  const days = Math.round(mins / 1440);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function formatRemaining(ms) {
  const diff = Number(ms) || 0;
  if (diff <= 0) return "expired";
  const mins = Math.ceil(diff / 60000);
  if (mins < 60) return `in ${mins} min`;
  if (mins < 1440) return `in ${Math.round(mins / 60)} h`;
  const days = Math.round(mins / 1440);
  return `in ${days} day${days === 1 ? "" : "s"}`;
}

function shortId(id) {
  const s = String(id || "");
  return s.length > 8 ? s.slice(0, 8) : s;
}

/** Best-effort friendly name for a DLNA renderer from its User-Agent. */
function deviceFromUserAgent(ua) {
  const s = String(ua || "");
  const known = [
    [/samsung|tizen/i, "Samsung TV"],
    [/webos|\blg\b|lge/i, "LG TV"],
    [/bravia|sony/i, "Sony TV"],
    [/philips/i, "Philips TV"],
    [/panasonic|viera/i, "Panasonic TV"],
    [/hisense|vidaa/i, "Hisense TV"],
    [/roku/i, "Roku"],
    [/xbox/i, "Xbox"],
    [/playstation/i, "PlayStation"],
    [/kodi/i, "Kodi"],
    [/infuse/i, "Infuse"],
    [/vlc/i, "VLC"],
    [/windows-media-player|wmp/i, "Windows Media Player"],
    [/android/i, "Android device"],
  ];
  for (const [re, name] of known) if (re.test(s)) return name;
  return "";
}

const ICONS = {
  tv: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="3" y="5" width="18" height="12" rx="1.5"/><path d="M8 21h8"/></svg>',
  screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/></svg>',
  remote: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/></svg>',
};

const DELIVERY_LABEL = { direct: "Direct", remux: "Compatible", transcode: "Transcode" };
const DELIVERY_TITLE = {
  direct: "Original file, sent as-is",
  remux: "Repackaged for this device without re-encoding the video",
  transcode: "Video re-encoded on this computer",
};
const PLAYER_STATUS = {
  playing: "Playing",
  paused: "Paused",
  buffering: "Buffering",
  loading: "Loading",
  ended: "Finished",
  error: "Error",
  ready: "Ready",
  idle: "Idle",
};

function initSharingPage(host) {
  const { $, lumex, showToast, showUndoToast, getAllMovies, posterUrl, openSettingsToTab } = host;
  if (!$("sharingPage") || typeof lumex.getSharingActivity !== "function") {
    return { show() {}, hide() {}, isShown: () => false };
  }

  const clientsEl = $("sharingClients");
  const pairedGroup = $("sharingPairedGroup");
  const pairedEl = $("webShareDevices");
  const rows = new Map();
  let webDevices = [];
  let onlineWebKeys = new Set();
  let shown = false;
  let timer = null;
  let polling = false;
  let dlnaState = null;
  let webRunning = false;
  let lastActivity = null;
  let mgmtState = null;
  let passwordFormOpen = false;

  const movieFor = (relPath) => (relPath ? (getAllMovies() || []).find((m) => m.path === relPath) : null);
  const titleFor = (relPath, movie = movieFor(relPath)) => {
    if (!relPath) return "";
    if (movie) return movie._parsed?.title || movie.name || relPath;
    const base = relPath.split("/").pop() || relPath;
    return base.replace(/\.[a-z0-9]{2,4}$/i, "");
  };
  const iconKind = (c) => (c.source === "dlna" ? "tv" : c.role === "remote" ? "remote" : "screen");

  const dlnaLabel = (client) => {
    const saved = (dlnaState?.allowedIps || []).find((d) => d.ip === client.key);
    if (saved?.label) return saved.label;
    return deviceFromUserAgent(client.userAgent) || `TV at ${client.key}`;
  };

  const statusLine = (c, now) => {
    if (c.source === "web") {
      if (!c.online && !c.activeStreams) {
        return `Disconnected · seen ${formatAgo(now - (c.lastSeenAt || now))}`;
      }
      if (c.role === "remote") return "Remote control";
      const p = c.player;
      if (p) {
        const label = PLAYER_STATUS[p.status] || p.status;
        if (p.status === "error") return p.error ? `Error: ${p.error}` : "Playback error";
        if (["playing", "paused", "buffering"].includes(p.status)) {
          const pos = formatClock(p.positionSec);
          return p.durationSec ? `${label} · ${pos} / ${formatClock(p.durationSec)}` : `${label} · ${pos}`;
        }
        return label;
      }
      if (c.activeStreams) return "Streaming";
      return c.firstSeenAt ? `Browsing · ${formatDuration(now - c.firstSeenAt)}` : "Browsing";
    }
    if (c.activeStreams) return c.activeStreams > 1 ? `Streaming (${c.activeStreams} connections)` : "Streaming";
    return `Idle · seen ${formatAgo(now - (c.lastSeenAt || now))}`;
  };

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const buildRow = (c) => {
    const row = el("div", "sharing-client");
    row.dataset.key = `${c.source}:${c.key}`;
    const art = el("div", "sharing-client-art");
    art.setAttribute("aria-hidden", "true");
    const main = el("div", "sharing-client-main");
    const head = el("div", "sharing-client-head");
    const primary = el("strong", "sharing-client-name");
    const mode = el("span", "sharing-mode-pill");
    head.append(primary, mode);
    const secondary = el("div", "sharing-client-status");
    const progress = el("div", "sharing-client-progress");
    const progressFill = el("i");
    progress.appendChild(progressFill);
    progress.setAttribute("aria-hidden", "true");
    main.append(head, secondary, progress);

    const metrics = el("div", "sharing-client-metrics");
    const rate = el("span", "sharing-metric sharing-metric-rate");
    const sent = el("span", "sharing-metric");
    metrics.append(rate, sent);

    const actions = el("div", "sharing-head-actions");
    const action = el("button", "btn btn-danger-ghost sharing-client-action");
    action.type = "button";
    action.addEventListener("click", () => runRowAction(row, action));
    actions.append(action);
    row.append(art, main, metrics, actions);
    row._parts = { art, primary, mode, secondary, progress, progressFill, rate, sent, action };
    return row;
  };

  /** Poster when the device is on a movie with artwork, otherwise a device icon. Only touches the DOM on change. */
  const setArt = (artEl, poster, kind) => {
    const want = poster ? `poster:${poster}` : `icon:${kind}`;
    if (artEl.dataset.art === want) return;
    artEl.dataset.art = want;
    artEl.classList.toggle("is-poster", Boolean(poster));
    if (poster) {
      const img = el("img");
      img.alt = "";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.src = poster;
      artEl.replaceChildren(img);
    } else {
      artEl.innerHTML = ICONS[kind] || ICONS.screen;
    }
  };

  const runRowAction = async (row, btn) => {
    const c = row._client;
    if (!c) return;
    btn.disabled = true;
    try {
      if (c.source === "web") {
        await lumex.revokeWebShareDevice(c.key);
        showToast(`Revoked ${c.name || "device"}`, "ok");
      } else {
        // Undo restores how the TV was allowed before: saved (with its label), this session only, or neither.
        const label = dlnaLabel(c);
        const saved = (dlnaState?.allowedIps || []).find((d) => d.ip === c.key);
        const sessionOnly = (dlnaState?.sessionAllowedIps || []).includes(c.key);
        dlnaState = await lumex.respondDlnaDevice(c.key, "block");
        const message = `Blocked ${label}`;
        const undo = async () => {
          dlnaState = saved
            ? await lumex.respondDlnaDevice(c.key, "remember", saved.label)
            : await lumex.respondDlnaDevice(c.key, sessionOnly ? "allow-once" : "remove");
          void poll();
        };
        if (typeof showUndoToast === "function") showUndoToast(message, undo);
        else showToast(message, "ok");
      }
      void poll();
    } catch (err) {
      showToast(err?.message || "Could not change device access", "err");
    } finally {
      btn.disabled = false;
    }
  };

  const updateRow = (row, c, now) => {
    row._client = c;
    const p = row._parts;
    const streaming = c.activeStreams > 0 || ["playing", "buffering", "loading"].includes(c.player?.status);
    row.classList.toggle("is-streaming", streaming);
    const name = c.source === "web" ? c.name || "Unnamed device" : dlnaLabel(c);
    const via = c.source === "dlna" ? "DLNA" : c.role === "remote" ? "Remote" : "TV app";
    const movie = movieFor(c.relPath);
    const title = titleFor(c.relPath, movie);
    const poster = title && typeof posterUrl === "function" ? posterUrl(movie) : "";
    setArt(p.art, poster, iconKind(c));

    p.primary.textContent = title || name;
    p.primary.title = title ? title : [name, c.ip, c.userAgent].filter(Boolean).join(" · ");
    const status = statusLine(c, now);
    p.secondary.textContent = title ? `${name} · ${via} · ${status}` : `${via} · ${status}`;
    p.secondary.title = [name, c.ip, c.userAgent].filter(Boolean).join(" · ");
    p.secondary.classList.toggle("is-error", c.player?.status === "error");

    const dur = Number(c.player?.durationSec) || 0;
    p.progress.hidden = !(title && dur > 0);
    if (!p.progress.hidden) {
      p.progressFill.style.width = `${Math.min(100, Math.max(0, (Number(c.player.positionSec) || 0) / dur * 100))}%`;
    }

    const showMode = Boolean(c.delivery) && (streaming || c.activeStreams > 0 || Boolean(c.player));
    p.mode.hidden = !showMode;
    if (showMode) {
      p.mode.textContent = DELIVERY_LABEL[c.delivery] || c.delivery;
      p.mode.dataset.delivery = c.delivery;
      p.mode.title = [DELIVERY_TITLE[c.delivery], c.deliveredCodec].filter(Boolean).join(" · ");
    }
    p.rate.textContent = formatRate(c.bitsPerSecond);
    p.rate.title = "Current throughput (last few seconds)";
    p.sent.textContent = formatBytes(c.bytesSent);
    p.sent.title = "Sent to this device this session";

    p.action.textContent = c.source === "web" ? "Revoke" : "Block";
    p.action.title = c.source === "web"
      ? "Unpair this device and stop its streams"
      : "Block this TV from Lumex TV sharing";
    p.action.setAttribute("aria-label", `${p.action.textContent} ${name}`);
  };

  const sortClients = (clients) => clients.slice().sort((a, b) => {
    const rank = (c) => (c.activeStreams > 0 || c.player?.status === "playing" ? 0 : 1);
    // Tie-break on values that do not change while streaming so rows (and their buttons) stay put.
    return rank(a) - rank(b) || (a.firstSeenAt || 0) - (b.firstSeenAt || 0) || `${a.source}:${a.key}`.localeCompare(`${b.source}:${b.key}`);
  });

  const renderEmpty = (text) => {
    let empty = clientsEl.querySelector(".web-share-devices-empty");
    if (!empty) {
      empty = el("p", "web-share-devices-empty");
      clientsEl.appendChild(empty);
    }
    empty.textContent = text;
  };

  const renderSummary = (activity) => {
    const summary = $("sharingSummary");
    if (!summary) return;
    const viewer = Boolean(mgmtState?.viewerEnabled);
    const web = Boolean(activity?.webRunning ?? webRunning);
    const tv = Boolean(activity?.dlnaRunning ?? (dlnaState?.status === "running"));
    const active = [];
    if (viewer) active.push("Browser access");
    if (web) active.push("TV app & remotes");
    if (tv) active.push("DLNA");
    if (active.length === 0) {
      summary.textContent = "All sharing is off. Enable browser access below to watch from any browser.";
      return;
    }
    const parts = [active.join(" · ")];
    if (web || tv) {
      const t = activity?.totals || {};
      parts.push(`${formatRate(t.bitsPerSecond)} out`, `${formatBytes(t.bytesSent)} sent this session`);
    }
    summary.textContent = parts.join(" · ");
  };

  // Paired Web Sharing devices that are not online right now (online ones are in the list above).
  let pairedSig = "";
  const renderPaired = () => {
    const away = webDevices.filter((d) => !onlineWebKeys.has(d.deviceId));
    pairedGroup.hidden = away.length === 0;
    // Rebuild only when the list changes so polls keep hover and focus on the Revoke buttons.
    const minute = Math.floor(Date.now() / 60000);
    const sig = JSON.stringify([minute, away.map((d) => [d.deviceId, d.name, d.role, d.guest, d.lastSeenAt, d.pairedAt])]);
    if (sig === pairedSig) return;
    pairedSig = sig;
    pairedEl.replaceChildren(...away.map((dev) => {
      const row = el("div", "sharing-client is-offline");
      const art = el("div", "sharing-client-art");
      art.setAttribute("aria-hidden", "true");
      setArt(art, "", dev.role === "player" ? "screen" : "remote");
      const main = el("div", "sharing-client-main");
      const head = el("div", "sharing-client-head");
      head.append(el("strong", "sharing-client-name", dev.name || "Unnamed device"));
      if (dev.guest) head.append(el("span", "web-share-role-pill", "Guest"));
      const seenAt = Date.parse(dev.lastSeenAt || dev.pairedAt || "");
      const seen = Number.isFinite(seenAt) ? `seen ${formatAgo(Date.now() - seenAt)}` : "never seen";
      main.append(head, el("div", "sharing-client-status", `${dev.role === "player" ? "TV app" : "Remote"} · ${seen}`));
      const actions = el("div", "sharing-head-actions");
      const btn = el("button", "btn btn-danger-ghost sharing-client-action", "Revoke");
      btn.type = "button";
      btn.title = "Unpair this device";
      btn.setAttribute("aria-label", `Revoke ${dev.name || "device"}`);
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await lumex.revokeWebShareDevice(dev.deviceId);
          showToast(`Revoked ${dev.name || "device"}`, "ok");
        } catch (err) {
          btn.disabled = false;
          showToast(err?.message || "Could not revoke device", "err");
        }
      });
      actions.append(btn);
      row.append(art, main, actions);
      return row;
    }));
  };

  const renderActivity = (activity) => {
    lastActivity = activity;
    const now = activity.generatedAt || Date.now();
    renderSummary(activity);

    const clients = sortClients((activity.clients || []).filter((c) => c.online || c.activeStreams > 0));
    $("sharingClientsTitle").textContent = clients.length ? `Online now · ${clients.length}` : "Online now";
    onlineWebKeys = new Set(clients.filter((c) => c.source === "web").map((c) => c.key));
    const seen = new Set();
    let previous = null;
    for (const c of clients) {
      const key = `${c.source}:${c.key}`;
      seen.add(key);
      let row = rows.get(key);
      if (!row) {
        row = buildRow(c);
        rows.set(key, row);
      }
      updateRow(row, c, now);
      // Only move rows whose position changed so hover and focus survive the poll.
      const expected = previous ? previous.nextSibling : clientsEl.firstChild;
      if (expected !== row) clientsEl.insertBefore(row, expected);
      previous = row;
    }
    for (const [key, row] of rows) {
      if (seen.has(key)) continue;
      row.remove();
      rows.delete(key);
    }
    const empty = clientsEl.querySelector(".web-share-devices-empty");
    if (clients.length) {
      empty?.remove();
    } else if (!activity.dlnaRunning && !activity.webRunning) {
      renderEmpty("Start TV app to connect a Samsung TV or phone remote.");
    } else if (activity.webRunning && activity.dlnaRunning) {
      renderEmpty("No local devices online. Pair a TV app or remote, or pick Lumex in your TV's DLNA player.");
    } else if (activity.webRunning) {
      renderEmpty("No local devices online. Pair your TV app or phone remote with the code.");
    } else {
      renderEmpty("No local devices online. Pick Lumex in your TV's DLNA player.");
    }
    renderPaired();
  };

  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      renderActivity(await lumex.getSharingActivity());
    } catch {
      // A missed sample is fine; the next tick retries.
    } finally {
      polling = false;
    }
  };

  const syncTimer = () => {
    const live = shown && !document.hidden;
    if (live && !timer) {
      timer = setInterval(poll, POLL_MS);
      void poll();
    } else if (!live && timer) {
      clearInterval(timer);
      timer = null;
    }
    syncMgmtTimer();
  };

  // ----- Browser access management (gateway loopback management channel) -----
  const mgmtCard = $("webShareMgmtCard");
  const hasMgmtApi = Boolean(mgmtCard && typeof lumex.getWebShareManagementState === "function");
  let mgmtBusy = false;
  /** Last failed Browser access toggle; kept until the next action or refresh. */
  let mgmtActionError = "";
  let mgmtTimer = null;
  let mgmtLoading = false;
  let sessionsSig = "";
  let devicesSig = "";

  const clearPasswordFields = () => {
    const pw = $("webSharePasswordInput");
    const confirm = $("webSharePasswordConfirmInput");
    const toggle = $("webSharePasswordToggleBtn");
    const pwError = $("webSharePasswordError");
    if (pw) {
      pw.value = "";
      pw.type = "password";
    }
    if (confirm) {
      confirm.value = "";
      confirm.type = "password";
    }
    if (toggle) {
      toggle.textContent = "Show";
      toggle.setAttribute("aria-pressed", "false");
    }
    if (pwError) pwError.textContent = "";
  };

  const renderMgmtState = (state) => {
    if (!hasMgmtApi) return;
    mgmtState = state;
    const viewerOn = Boolean(state?.viewerEnabled);
    const gw = state?.gateway || { reachable: false, passwordConfigured: false, sessionCount: 0, deviceCount: 0 };
    const sessions = Array.isArray(state?.sessions) ? state.sessions : [];
    const devices = Array.isArray(state?.devices) ? state.devices : [];

    const viewerPill = $("webShareViewerStatusPill");
    if (viewerPill) {
      viewerPill.textContent = viewerOn ? "Enabled" : "Disabled";
      viewerPill.dataset.state = viewerOn ? "on" : "off";
    }

    const gwPill = $("webShareGatewayStatusPill");
    if (gwPill) {
      if (!gw.reachable) {
        gwPill.textContent = "Gateway offline";
        gwPill.dataset.state = "err";
      } else if (!gw.passwordConfigured) {
        gwPill.textContent = "Password not set";
        gwPill.dataset.state = "warn";
      } else {
        gwPill.textContent = "Gateway ready";
        gwPill.dataset.state = "on";
      }
    }

    const toggleBtn = $("webShareViewerToggleBtn");
    if (toggleBtn) {
      toggleBtn.textContent = viewerOn ? "Disable browser access" : "Enable browser access";
      toggleBtn.classList.toggle("btn-primary", !viewerOn);
      toggleBtn.classList.toggle("btn-danger-ghost", viewerOn);
      toggleBtn.disabled = mgmtBusy || (!viewerOn && (!gw.reachable || !gw.passwordConfigured));
    }

    const errEl = $("webShareMgmtError");
    if (errEl) {
      errEl.textContent = gw.error && gw.message ? gw.message : mgmtActionError;
    }

    const pwExpand = $("webSharePasswordExpandBtn");
    const pwWrap = $("webSharePasswordFormWrap");
    if (pwExpand) {
      pwExpand.hidden = !gw.passwordConfigured;
      pwExpand.disabled = mgmtBusy || !gw.reachable;
      pwExpand.textContent = passwordFormOpen ? "Cancel" : "Change password";
    }
    if (pwWrap) {
      pwWrap.hidden = Boolean(gw.passwordConfigured) && !passwordFormOpen;
    }

    const pwSubmit = $("webSharePasswordSubmitBtn");
    if (pwSubmit) {
      pwSubmit.textContent = gw.passwordConfigured ? "Reset password" : "Set password";
      pwSubmit.disabled = mgmtBusy || !gw.reachable;
    }
    const pwInput = $("webSharePasswordInput");
    const pwConfirm = $("webSharePasswordConfirmInput");
    if (pwInput) pwInput.disabled = mgmtBusy || !gw.reachable;
    if (pwConfirm) pwConfirm.disabled = mgmtBusy || !gw.reachable;

    const revokeAllBtn = $("webShareRevokeAllBtn");
    if (revokeAllBtn) {
      revokeAllBtn.disabled = mgmtBusy || !gw.reachable || (sessions.length === 0 && devices.length === 0);
    }

    const sessionsHeading = $("webShareSessionsHeading");
    if (sessionsHeading) {
      sessionsHeading.textContent = sessions.length
        ? `Active browser sessions · ${sessions.length}`
        : "Active browser sessions";
    }
    const devicesHeading = $("webShareRememberedHeading");
    if (devicesHeading) {
      devicesHeading.textContent = devices.length
        ? `Remembered devices · ${devices.length}`
        : "Remembered devices";
    }

    const now = Date.now();
    const minute = Math.floor(now / 60000);

    const sessionsList = $("webShareSessionsList");
    if (sessionsList) {
      const nextSig = JSON.stringify([
        minute,
        gw.reachable,
        sessions.map((s) => [s.sessionId, s.deviceId, s.lastActiveAtMs, s.expiresAtMs]),
      ]);
      if (nextSig !== sessionsSig) {
        sessionsSig = nextSig;
        if (!gw.reachable) {
          sessionsList.replaceChildren(el("p", "web-share-mgmt-empty", "Connect the Web Share gateway to list browser sessions."));
        } else if (sessions.length === 0) {
          sessionsList.replaceChildren(el("p", "web-share-mgmt-empty", "No active browser sessions."));
        } else {
          sessionsList.replaceChildren(...sessions.map((s) => {
            const row = el("div", "web-share-mgmt-row");
            const main = el("div", "sharing-client-main");
            const head = el("div", "sharing-client-head");
            head.append(el("strong", "sharing-client-name sharing-kv-mono", `Session ${shortId(s.sessionId)}`));
            if (s.deviceId) head.append(el("span", "web-share-role-pill", "Remembered"));
            const detail = `Active ${formatAgo(now - s.lastActiveAtMs)} · Expires ${formatRemaining(s.expiresAtMs - now)}`;
            main.append(head, el("div", "sharing-client-status", detail));
            const btn = el("button", "btn btn-danger-ghost sharing-client-action", "Revoke");
            btn.type = "button";
            btn.setAttribute("aria-label", `Revoke session ${shortId(s.sessionId)}`);
            btn.addEventListener("click", async () => {
              btn.disabled = true;
              try {
                const res = await lumex.revokeWebShareSession(s.sessionId);
                if (!res?.ok) {
                  showToast(res?.message || "Could not revoke session", "err");
                  btn.disabled = false;
                  return;
                }
                showToast("Session revoked", "ok");
                if (res.state) renderMgmtState(res.state);
                else void refreshMgmt();
              } catch (err) {
                btn.disabled = false;
                showToast(err?.message || "Could not revoke session", "err");
              }
            });
            row.append(main, btn);
            return row;
          }));
        }
      }
    }

    const devicesList = $("webShareRememberedDevicesList");
    if (devicesList) {
      const nextSig = JSON.stringify([
        minute,
        gw.reachable,
        devices.map((d) => [d.deviceId, d.lastUsedAtMs, d.expiresAtMs]),
      ]);
      if (nextSig !== devicesSig) {
        devicesSig = nextSig;
        if (!gw.reachable) {
          devicesList.replaceChildren(el("p", "web-share-mgmt-empty", "Connect the Web Share gateway to list remembered devices."));
        } else if (devices.length === 0) {
          devicesList.replaceChildren(el("p", "web-share-mgmt-empty", "No remembered devices."));
        } else {
          devicesList.replaceChildren(...devices.map((d) => {
            const row = el("div", "web-share-mgmt-row");
            const main = el("div", "sharing-client-main");
            const head = el("div", "sharing-client-head");
            head.append(el("strong", "sharing-client-name sharing-kv-mono", `Device ${shortId(d.deviceId)}`));
            const detail = `Last used ${formatAgo(now - d.lastUsedAtMs)} · Expires ${formatRemaining(d.expiresAtMs - now)}`;
            main.append(head, el("div", "sharing-client-status", detail));
            const btn = el("button", "btn btn-danger-ghost sharing-client-action", "Revoke");
            btn.type = "button";
            btn.setAttribute("aria-label", `Revoke remembered device ${shortId(d.deviceId)}`);
            btn.addEventListener("click", async () => {
              btn.disabled = true;
              try {
                const res = await lumex.revokeWebShareRememberedDevice(d.deviceId);
                if (!res?.ok) {
                  showToast(res?.message || "Could not revoke remembered device", "err");
                  btn.disabled = false;
                  return;
                }
                showToast("Remembered device revoked", "ok");
                if (res.state) renderMgmtState(res.state);
                else void refreshMgmt();
              } catch (err) {
                btn.disabled = false;
                showToast(err?.message || "Could not revoke remembered device", "err");
              }
            });
            row.append(main, btn);
            return row;
          }));
        }
      }
    }
    renderSummary(lastActivity);
    syncNavIndicator();
  };

  const refreshMgmt = async () => {
    if (!hasMgmtApi || mgmtLoading) return;
    mgmtLoading = true;
    try {
      renderMgmtState(await lumex.getWebShareManagementState());
    } catch (err) {
      const errEl = $("webShareMgmtError");
      if (errEl) errEl.textContent = err?.message || "Could not load browser access status.";
    } finally {
      mgmtLoading = false;
    }
  };

  const syncMgmtTimer = () => {
    if (!hasMgmtApi) return;
    const live = shown && !document.hidden;
    if (live && !mgmtTimer) {
      mgmtTimer = setInterval(refreshMgmt, 5000);
      void refreshMgmt();
    } else if (!live && mgmtTimer) {
      clearInterval(mgmtTimer);
      mgmtTimer = null;
    }
  };

  if (hasMgmtApi) {
    $("webShareMgmtRefreshBtn")?.addEventListener("click", () => {
      mgmtActionError = "";
      void refreshMgmt();
    });

    $("webShareViewerToggleBtn")?.addEventListener("click", async () => {
      if (mgmtBusy) return;
      const nextEnabled = !mgmtState?.viewerEnabled;
      mgmtBusy = true;
      mgmtActionError = "";
      renderMgmtState(mgmtState);
      try {
        const res = await lumex.setWebShareViewerEnabled(nextEnabled);
        if (res?.state) mgmtState = res.state;
        if (!res?.ok) {
          mgmtActionError = res?.message || "Could not change browser access.";
          showToast(res?.message || "Could not change browser access", "err");
        } else {
          showToast(nextEnabled ? "Browser access enabled" : "Browser access disabled", "ok");
        }
      } catch (err) {
        mgmtActionError = err?.message || "Could not change browser access.";
        showToast(err?.message || "Could not change browser access", "err");
      } finally {
        mgmtBusy = false;
        renderMgmtState(mgmtState);
      }
    });

    $("webSharePasswordExpandBtn")?.addEventListener("click", () => {
      passwordFormOpen = !passwordFormOpen;
      if (!passwordFormOpen) clearPasswordFields();
      renderMgmtState(mgmtState);
    });

    $("webSharePasswordToggleBtn")?.addEventListener("click", () => {
      const pw = $("webSharePasswordInput");
      const confirm = $("webSharePasswordConfirmInput");
      const btn = $("webSharePasswordToggleBtn");
      if (!pw || !btn) return;
      const revealing = pw.type === "password";
      pw.type = revealing ? "text" : "password";
      if (confirm) confirm.type = revealing ? "text" : "password";
      btn.textContent = revealing ? "Hide" : "Show";
      btn.setAttribute("aria-pressed", revealing ? "true" : "false");
    });

    $("webSharePasswordForm")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (mgmtBusy) return;
      const pwInput = $("webSharePasswordInput");
      const confirmInput = $("webSharePasswordConfirmInput");
      const pwError = $("webSharePasswordError");
      const password = pwInput ? pwInput.value : "";
      const confirm = confirmInput ? confirmInput.value : "";
      if (pwError) pwError.textContent = "";

      if ([...password].length < 12) {
        if (pwError) pwError.textContent = "Password must be at least 12 characters.";
        return;
      }
      if (password !== confirm) {
        if (pwError) pwError.textContent = "Passwords do not match.";
        return;
      }

      const wasConfigured = Boolean(mgmtState?.gateway?.passwordConfigured);
      mgmtBusy = true;
      renderMgmtState(mgmtState);
      try {
        const res = await lumex.setWebSharePassword(password);
        if (!res?.ok) {
          if (pwError) pwError.textContent = res?.message || "Could not update viewer password.";
          showToast(res?.message || "Could not update viewer password", "err");
        } else {
          clearPasswordFields();
          passwordFormOpen = false;
          if (res.state) mgmtState = res.state;
          showToast(wasConfigured ? "Password reset. All browsers signed out." : "Viewer password saved", "ok");
        }
      } catch (err) {
        if (pwError) pwError.textContent = err?.message || "Could not update viewer password.";
        showToast(err?.message || "Could not update viewer password", "err");
      } finally {
        mgmtBusy = false;
        renderMgmtState(mgmtState);
      }
    });

    $("webShareRevokeAllBtn")?.addEventListener("click", async () => {
      if (mgmtBusy) return;
      mgmtBusy = true;
      renderMgmtState(mgmtState);
      try {
        const res = await lumex.revokeAllWebShareSessions();
        if (!res?.ok) {
          showToast(res?.message || "Could not sign out sessions", "err");
        } else {
          if (res.state) mgmtState = res.state;
          showToast("Signed out all browsers and remembered devices", "ok");
        }
      } catch (err) {
        showToast(err?.message || "Could not sign out sessions", "err");
      } finally {
        mgmtBusy = false;
        renderMgmtState(mgmtState);
      }
    });
  }

  // ----- DLNA card -----
  const renderDlnaCard = () => {
    const state = dlnaState || { status: "stopped" };
    const running = state.status === "running";
    const statusEl = $("sharingDlnaStatus");
    if (statusEl) {
      statusEl.textContent = state.status === "starting"
        ? "Starting…"
        : state.status === "stopping"
          ? "Stopping…"
          : running ? state.name || "Lumex" : "Off";
      statusEl.dataset.state = running ? "on" : (state.status === "starting" || state.status === "stopping") ? "warn" : "off";
    }
    const lan = running && state.lanIp && state.port ? `${state.lanIp}:${state.port}` : "";
    $("sharingDlnaStatusSub").textContent = lan;
    $("sharingDlnaLanRow").hidden = !lan;
    const pending = running && Array.isArray(state.pendingDevices) ? state.pendingDevices.length : 0;
    const notes = [];
    if (running && state.mode === "single-movie") notes.push(`Sharing one movie: ${state.singleMovieTitle || state.singleMoviePath || ""}.`);
    if (pending) notes.push(`${pending} TV${pending === 1 ? "" : "s"} waiting for approval.`);
    $("sharingDlnaNote").textContent = notes.length ? `${notes.join(" ")} ` : "";
    $("sharingDlnaError").textContent = state.status === "stopped" && state.error ? state.error : "";
  };

  $("sharingSettingsBtn")?.addEventListener("click", () => openSettingsToTab("web-share"));
  $("sharingDlnaHint")?.addEventListener("click", (event) => {
    if (event.target.closest("[data-open-tv-settings]")) openSettingsToTab("tv");
  });

  // ----- Sidebar live indicator -----
  const syncNavIndicator = () => {
    const viewerOn = Boolean(mgmtState?.viewerEnabled);
    const dlnaOn = dlnaState?.status === "running";
    const anyOn = viewerOn || dlnaOn || webRunning;
    const pending = dlnaOn && Array.isArray(dlnaState?.pendingDevices) ? dlnaState.pendingDevices.length : 0;
    const live = $("sharingNavLive");
    if (live) live.hidden = !anyOn || pending > 0;
    const count = $("sharingNavPending");
    if (count) {
      count.hidden = pending === 0;
      count.textContent = String(pending);
    }
    const nav = $("sharingNavBtn");
    if (nav) {
      const parts = [anyOn ? "Sharing is on" : "Sharing is off"];
      if (pending) parts.push(`${pending} TV${pending === 1 ? "" : "s"} waiting for approval`);
      nav.title = parts.join(" · ");
    }
  };

  if (hasMgmtApi) void refreshMgmt();

  lumex.onDlnaState?.((state) => {
    dlnaState = state;
    renderDlnaCard();
    syncNavIndicator();
    if (shown) void poll();
  });
  lumex.getDlnaState?.().then((state) => {
    dlnaState = state;
    renderDlnaCard();
    syncNavIndicator();
  }).catch(() => {});
  const applyWebState = (state) => {
    webRunning = Boolean(state?.running);
    webDevices = Array.isArray(state?.devices) ? state.devices : [];
    renderPaired();
    if (lastActivity) renderActivity(lastActivity);
  };
  lumex.onWebShareState?.((state) => {
    applyWebState(state);
    syncNavIndicator();
    if (shown) void poll();
  });
  lumex.getWebShareState?.().then((state) => {
    applyWebState(state);
    syncNavIndicator();
  }).catch(() => {});
  document.addEventListener("visibilitychange", syncTimer);

  return {
    // folderNav re-renders the Sharing button, so it needs its indicator reapplied.
    refreshNav: () => syncNavIndicator(),
    show() {
      shown = true;
      renderDlnaCard();
      if (lastActivity) renderActivity(lastActivity);
      syncTimer();
    },
    hide() {
      shown = false;
      passwordFormOpen = false;
      clearPasswordFields();
      syncTimer();
    },
    isShown: () => shown,
  };
}

window.LumexSharingPage = { init: initSharingPage, _test: { formatBytes, formatRate, formatRemaining, shortId, deviceFromUserAgent } };
})();
