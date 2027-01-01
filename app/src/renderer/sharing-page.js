/**
 * Sharing page (main pane): browser streaming at home and through the owner's domain, the DLNA card with the TVs
 * online now (and the movie poster for whatever each one is playing), and control from another
 * computer. The Start/Stop DLNA button is driven by tv-settings.js. app.js owns navigation.
 */
(() => {
"use strict";

const POLL_MS = 1000;
/** Ways to watch: name, its row, the button that opens it, what opens. */
const WAYS = [
  ["home", "shareWayHome", "homeShareViaHome", "homeSharePanel"],
  ["away", "shareWayAway", "shareViaAway", "awayShareBlock"],
  ["tv", "shareWayTv", "shareViaTv", "sharingDlnaPanel"],
];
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
  phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/></svg>',
  screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/></svg>',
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
    return { show() {}, hide() {}, refreshNav() {} };
  }

  const setText = (id, text) => {
    const node = $(id);
    if (node) node.textContent = text;
  };
  const setHidden = (id, hidden) => {
    const node = $(id);
    if (node) node.hidden = hidden;
  };

  const clientsEl = $("sharingClients");
  const rows = new Map();

  const isLabOn = (key) => (window.LumexLabs ? window.LumexLabs.isEnabled(key) : true);
  const isPublicGatewayEnabled = () => isLabOn("publicGateway");
  const isRemoteHostEnabled = () => isLabOn("remoteHost");
  let shown = false;
  let timer = null;
  let polling = false;
  let dlnaState = null;
  let lastActivity = null;
  let mgmtState = null;
  let passwordFormOpen = false;

  // Long lists (browser sessions, remembered devices) show the first few rows and a
  // "Show all" toggle. The flag lives here, not in the DOM, because polls rebuild the lists.
  const LIST_CAP = 4;
  const expanded = { sessions: false, devices: false };
  const capped = (key, list) => (expanded[key] ? list : list.slice(0, LIST_CAP));
  const syncMore = (btnId, key, total) => {
    const btn = $(btnId);
    if (!btn) return;
    btn.hidden = total <= LIST_CAP;
    btn.textContent = expanded[key] ? "Show fewer" : `Show all ${total}`;
    btn.setAttribute("aria-expanded", expanded[key] ? "true" : "false");
  };
  const movieFor = (relPath) => (relPath ? (getAllMovies() || []).find((m) => m.path === relPath) : null);
  const titleFor = (relPath, movie = movieFor(relPath)) => {
    if (!relPath) return "";
    if (movie) return movie._parsed?.title || movie.name || relPath;
    const base = relPath.split("/").pop() || relPath;
    return base.replace(/\.[a-z0-9]{2,4}$/i, "");
  };

  const dlnaLabel = (client) => {
    const saved = (dlnaState?.allowedIps || []).find((d) => d.ip === client.key);
    if (saved?.label) return saved.label;
    return deviceFromUserAgent(client.userAgent) || `TV at ${client.key}`;
  };

  const statusLine = (c, now) => {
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
    const mode = el("span", "sharing-tag");
    head.append(primary, mode);
    const secondary = el("div", "sharing-client-status");
    main.append(head, secondary);

    const metrics = el("div", "sharing-client-metrics");
    const rate = el("span", "sharing-metric sharing-metric-rate");
    const sent = el("span", "sharing-metric");
    metrics.append(rate, sent);

    const actions = el("div", "sharing-head-actions");
    const action = el("button", "btn btn-ghost sharing-row-action is-danger");
    action.type = "button";
    action.addEventListener("click", () => runRowAction(row, action));
    actions.append(action);
    row.append(art, main, metrics, actions);
    row._parts = { art, primary, mode, secondary, rate, sent, action };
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

  const deviceIcon = (name) => (/phone|android/i.test(name || "") ? "phone" : "screen");

  const runRowAction = async (row, btn) => {
    const c = row._client;
    if (!c) return;
    btn.disabled = true;
    try {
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
    const streaming = c.activeStreams > 0;
    row.classList.toggle("is-streaming", streaming);
    const name = dlnaLabel(c);
    const movie = movieFor(c.relPath);
    const title = titleFor(c.relPath, movie);
    const poster = title && typeof posterUrl === "function" ? posterUrl(movie) : "";
    setArt(p.art, poster, "tv");

    p.primary.textContent = title || name;
    p.primary.title = title ? title : [name, c.ip, c.userAgent].filter(Boolean).join(" · ");
    const status = statusLine(c, now);
    p.secondary.textContent = title ? `${name} · DLNA · ${status}` : `DLNA · ${status}`;
    p.secondary.title = [name, c.ip, c.userAgent].filter(Boolean).join(" · ");

    const showMode = Boolean(c.delivery) && streaming;
    p.mode.hidden = !showMode;
    if (showMode) {
      p.mode.textContent = DELIVERY_LABEL[c.delivery] || c.delivery;
      p.mode.dataset.delivery = c.delivery;
      p.mode.title = DELIVERY_TITLE[c.delivery] || "";
    }
    p.rate.textContent = formatRate(c.bitsPerSecond);
    p.rate.title = "Current throughput (last few seconds)";
    p.sent.textContent = formatBytes(c.bytesSent);
    p.sent.title = "Sent to this device this session";

    p.action.textContent = "Block";
    p.action.title = "Block this TV from Lumex";
    p.action.setAttribute("aria-label", `${p.action.textContent} ${name}`);
  };

  const sortClients = (clients) => clients.slice().sort((a, b) => {
    const rank = (c) => (c.activeStreams > 0 ? 0 : 1);
    // Tie-break on values that do not change while streaming so rows (and their buttons) stay put.
    return rank(a) - rank(b) || (a.firstSeenAt || 0) - (b.firstSeenAt || 0) || `${a.source}:${a.key}`.localeCompare(`${b.source}:${b.key}`);
  });

  const renderSummary = (activity) => {
    const on = mgmtState?.viewerEnabled || activity?.browser?.enabled || isHomeOn() || (activity?.dlnaRunning ?? (dlnaState?.status === "running"));
    const { bitsPerSecond = 0, bytesSent = 0 } = activity?.totals || {};
    setText("sharingSummary", on && bitsPerSecond > 0
      ? `${formatRate(bitsPerSecond)} out · ${formatBytes(bytesSent)} sent this session`
      : (!on && sharingElsewhere?.summary()) || "");
  };

  /** One list for everything that is watching or may watch; hidden while it is empty. */
  const syncDevices = () => {
    const watching = activeStreams + [...rows.values()].filter((row) => row._client?.activeStreams > 0).length;
    setText("sharingDevicesTitle", watching ? `Devices · ${watching} watching` : "Devices");
    setHidden("sharingDevicesSection", !browserStreamRows.size && !rows.size && !homeDeviceCount);
  };

  const renderActivity = (activity) => {
    lastActivity = activity;
    const now = activity.generatedAt || Date.now();
    renderSummary(activity);

    const clients = sortClients((activity.clients || []).filter((c) => c.online || c.activeStreams > 0));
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
    renderBrowserActivity(activity.browser, now);
    syncDevices();
    renderDlnaCard();
    sharingElsewhere?.render();
  };

  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      void refreshHome();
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
    if (live) void refreshHome();
    syncMgmtTimer();
    sharingElsewhere?.setLive(live);
  };

  // ----- Browser streaming at home -----
  const hasHomeApi = typeof lumex.getHomeShare === "function";
  const hasTailscaleApi = typeof lumex.setHomeShareTailscale === "function";
  let homeState = null;
  let homeBusy = false;
  let homeDevicesSig = "";
  let homeDeviceCount = 0;
  /** The way to watch that is open, by name, or "" for none. Starts as the first that is on. */
  let way = "";
  let wayPicked = false;
  let connectIn = "homeSharePanel";
  /**
   * Away from home is the owner's domain once one is set up, and the plain Tailscale address until then. It stays
   * the domain while the gateway is briefly unreachable, so the switch never changes what it controls.
   */
  let domainSetUp = false;
  let toggleTailscale = async () => {};
  let toggleDomain = async () => {};
  const isHomeOn = () => Boolean(homeState) && (homeState.status !== "off" || Boolean(homeState.tailscale?.on));

  /** A row's line under its name: what it is, or what needs attention. */
  const setDesc = (id, text, tone = "") => {
    const node = $(id);
    if (!node) return;
    if (node.textContent !== text) node.textContent = text;
    node.dataset.tone = tone;
  };
  const setSwitch = (id, on, disabled) => {
    const node = $(id);
    if (!node) return;
    node.setAttribute("aria-checked", String(on));
    node.disabled = disabled;
  };
  const isWayOn = (name) => ({
    home: Boolean(homeState) && homeState.status !== "off",
    away: domainSetUp ? Boolean(mgmtState?.viewerEnabled) : Boolean(homeState?.tailscale?.on),
    tv: dlnaState?.status === "running",
  })[name];

  const renderWays = () => {
    if (!wayPicked && homeState && (mgmtState || !hasMgmtApi)) {
      way = WAYS.find(([name]) => isWayOn(name))?.[0] ?? "";
      wayPicked = true;
    }
    for (const [name, row, button, panel] of WAYS) {
      $(row)?.classList.toggle("is-on", isWayOn(name));
      $(row)?.classList.toggle("is-open", way === name);
      $(button)?.setAttribute("aria-expanded", String(way === name));
      setHidden(panel, way !== name);
    }
    // Home and Tailscale connect a phone the same way, so one block moves between them.
    const host = way === "away" ? "awayShareBlock" : "homeSharePanel";
    if (host !== connectIn && $(host) && $("homeShareConnect")) {
      $(host).append($("homeShareConnect"));
      connectIn = host;
    }
  };

  const openWay = (name) => {
    way = name;
    wayPicked = true;
    renderWays();
    if (homeState) renderHome(homeState);
  };
  /** Turning one on shows what to do next; turning it off puts that away. */
  const followSwitch = (name, on) => {
    if (on) openWay(name);
    else if (way === name) openWay("");
  };
  for (const [name, , button] of WAYS) $(button)?.addEventListener("click", () => openWay(way === name ? "" : name));

  const homeDeviceRow = (device, now) => {
    const row = el("div", "sharing-client");
    const art = el("div", "sharing-client-art");
    art.setAttribute("aria-hidden", "true");
    setArt(art, "", deviceIcon(device.name));
    const main = el("div", "sharing-client-main");
    const head = el("div", "sharing-client-head");
    head.append(el("strong", "sharing-client-name", device.name));
    main.append(head);
    const status = device.watching ? "Watching now" : device.lastSeenAt ? `Last used ${formatAgo(now - device.lastSeenAt)}` : "";
    if (status) main.append(el("div", "sharing-client-status", status));
    const btn = el("button", "btn btn-ghost sharing-row-action is-danger", "Remove");
    btn.type = "button";
    btn.title = "It needs a new code to watch again";
    btn.setAttribute("aria-label", `Remove ${device.name}`);
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        renderHome(await lumex.removeHomeShareDevice(device.deviceId));
        showToast(`Removed ${device.name}`, "ok");
      } catch (err) {
        btn.disabled = false;
        showToast(err?.message || "Could not remove that device", "err");
      }
    });
    row.append(art, main, btn);
    return row;
  };

  /** No domain was ever set up on this computer, which is normal. Its login service being stopped is not. */
  const hasNoDomain = (gw) => !gw.reachable && gw.error === "key_missing";

  // ----- Setting up the owner's domain from here (Mac) -----
  const hasDomainApi = typeof lumex.getDomainSetup === "function";
  /** DomainSetupState, or null until it is known. */
  let domainSetup = null;
  let domainBusy = false;
  let domainPageOpen = false;
  /** A repair found no saved address or token, so the form asks for them. */
  let domainNeedsDetails = false;
  const domainStep = () => domainSetup?.step || (domainBusy ? "Checking your domain…" : "");
  /** There is no domain here yet. Computers that can't set one up from Lumex get the guide. */
  const canAddDomain = () => Boolean(mgmtState) && !domainSetUp && !domainSetup?.installed && isPublicGatewayEnabled()
    && (Boolean(domainSetup?.supported) || hasNoDomain(mgmtState.gateway || {}));
  const domainStatus = () => {
    const gw = mgmtState?.gateway;
    const fix = domainSetup?.outdated ? "Update" : "Repair";
    if (gw && !gw.reachable) return `Your web address isn't working. Press ${fix}.`;
    if (gw && !gw.passwordConfigured) return "Needs a viewer password. Choose one under Advanced on the Sharing page.";
    return domainSetup?.outdated ? "An update is ready" : gw ? "Ready" : "";
  };

  const renderDomainSetup = () => {
    const installed = Boolean(domainSetup?.installed);
    const supported = Boolean(domainSetup?.supported);
    const step = domainStep();
    setHidden("domainPage", !domainPageOpen);
    setHidden("sharingMain", domainPageOpen);
    setHidden("domainNeeds", installed || Boolean(step));
    setHidden("domainGuideBlock", !domainSetup || supported);
    setHidden("domainSetupForm", !supported || Boolean(step) || (installed && !domainNeedsDetails));
    // A repair keeps the password and the access it has.
    setHidden("domainSetupAccess", installed);
    setText("domainSetupPasswordHint", installed ? "Leave it empty to keep the current one." : "Everyone who watches signs in with this.");
    setText("domainSetupSubmitBtn", installed ? "Repair" : "Set up");
    setText("domainSetupStep", step);
    setHidden("domainSetupStep", !step || installed);
    setHidden("domainManageBlock", !installed);
    setText("domainManageAddress", mgmtState?.gateway?.host || "Your domain on this computer");
    setText("domainManageStatus", step || domainStatus());
    setText("domainRepairBtn", domainSetup?.outdated ? "Update" : "Repair");
    for (const id of ["domainRepairBtn", "domainRemoveBtn"]) if ($(id)) $(id).disabled = Boolean(step);
    setSwitch("domainLoginToggleBtn", Boolean(domainSetup?.startsAtLogin), Boolean(step));
  };
  const openDomainPage = () => {
    if (domainPageOpen) return;
    domainPageOpen = true;
    renderDomainSetup();
    $("domainPage")?.scrollIntoView?.({ block: "start" });
    $("domainPageTitle")?.focus?.({ preventScroll: true });
  };
  /** Back to the Sharing page, at Away from home. What was typed stays until Sharing is left. */
  const closeDomainPage = () => {
    domainPageOpen = false;
    renderDomainSetup();
    openWay("away");
    $("shareWayAway")?.scrollIntoView?.({ block: "nearest" });
    $("domainSetupOpenBtn")?.focus?.({ preventScroll: true });
  };
  const showDomainError = (message) => {
    setText("domainSetupError", message);
    setHidden("domainSetupError", !message);
  };
  const refreshDomainSetup = async () => {
    if (!hasDomainApi) return;
    try {
      domainSetup = await lumex.getDomainSetup();
      renderDomainSetup();
      if (mgmtState) renderMgmtState(mgmtState); // Its help text depends on who can repair the service.
      else renderAway();
    } catch {
      // The next poll tries again.
    }
  };
  /** Runs one change and shows what came of it. Resolves to its result. */
  const changeDomain = async (change, done) => {
    if (domainBusy) return null;
    domainBusy = true;
    showDomainError("");
    renderDomainSetup();
    renderAway();
    let result;
    try {
      result = await change();
    } catch (err) {
      result = { ok: false, message: err?.message || "Something went wrong. Try again." };
    }
    domainBusy = false;
    if (result.state) domainSetup = result.state;
    if (result.needsDetails) {
      domainNeedsDetails = true;
      if (shown) openDomainPage();
    }
    if (result.message) {
      showDomainError(result.message);
      if (!result.needsDetails) showToast(result.message, "err");
    } else if (result.ok && done) showToast(done, "ok");
    renderDomainSetup();
    await refreshMgmt();
    renderAway();
    return result;
  };
  const closeDomainForm = () => {
    domainNeedsDetails = false;
    if ($("domainSetupTailscale")) $("domainSetupTailscale").checked = true;
    for (const id of ["domainSetupAddress", "domainSetupToken", "domainSetupPassword"]) if ($(id)) $(id).value = "";
  };
  if (hasDomainApi) {
    $("domainSetupOpenBtn")?.addEventListener("click", () => {
      if (!domainBusy) showDomainError("");
      openDomainPage();
    });
    $("domainBackBtn")?.addEventListener("click", closeDomainPage);
    $("domainSetupForm")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const value = (id) => $(id)?.value || "";
      const password = value("domainSetupPassword");
      // A repair that asks for details keeps the password it has.
      if ((!domainSetup?.installed || password) && [...password].length < 12) {
        showDomainError("The viewer password needs at least 12 characters.");
        return;
      }
      const firstTime = !domainSetup?.installed;
      const result = await changeDomain(() => lumex.setUpDomain({
        domain: value("domainSetupAddress").trim(), token: value("domainSetupToken").trim(), ...(password ? { password } : {}),
        ...(firstTime && $("domainSetupPublic")?.checked ? { accessMode: "public" } : {}),
      }), "Your domain is ready. Turn on Away from home to use it.");
      if (!result?.ok) return;
      closeDomainForm();
      renderDomainSetup();
      // Away from home is where it is turned on. A message about something left to fix stays in view instead.
      if (firstTime && !result.message && domainPageOpen) closeDomainPage();
    });
    $("domainRepairBtn")?.addEventListener("click", () => changeDomain(() => lumex.setUpDomain({}), "Your domain is ready"));
    const removeBtn = $("domainRemoveBtn");
    removeBtn?.addEventListener("click", async () => {
      if (removeBtn.textContent !== "Remove for good?") {
        removeBtn.textContent = "Remove for good?";
        return;
      }
      removeBtn.textContent = "Remove";
      const result = await changeDomain(() => lumex.removeDomain(), "Your domain was removed from this computer");
      if (!result?.ok) return;
      domainSetUp = false; // Away from home is plain Tailscale again.
      if (homeState) renderHome(homeState);
      else renderAway();
      if (domainPageOpen && !result.message) closeDomainPage();
    });
    removeBtn?.addEventListener("blur", () => { removeBtn.textContent = "Remove"; });
    $("domainLoginToggleBtn")?.addEventListener("click", async () => {
      try {
        const result = await lumex.setDomainStartsAtLogin(!domainSetup?.startsAtLogin);
        domainSetup = result.state;
        if (!result.ok) showToast(result.message, "err");
      } catch (err) {
        showToast(err?.message || "Could not save that", "err");
      }
      renderDomainSetup();
    });
  }

  /** Why Tailscale only and Public can't be chosen here, or "" when they can or their absence needs no reason. */
  const accessNote = (gw) => {
    if (!mgmtState) return "";
    if (domainSetUp) return isPublicGatewayEnabled() ? "" : "To choose Public, turn on Public Web Share Gateway in Settings → Labs.";
    // Without the lab, Public is never mentioned. A reachable gateway only lacks its password, which has its own line.
    if (!isPublicGatewayEnabled() || gw.reachable) return "";
    return hasNoDomain(gw) ? "" : "Your domain's login service isn't running. See Advanced.";
  };

  /** The Away from home row, and the plain Tailscale address in Advanced that stands by once a domain is set up. */
  const renderAway = () => {
    const tailscale = homeState?.tailscale || { on: false, available: false };
    const gw = mgmtState?.gateway || {};
    const viewerOn = Boolean(mgmtState?.viewerEnabled);
    const problem = tailscale.error || (tailscale.on && !tailscale.url ? "Paused. Open Tailscale on this computer to continue." : "");
    const cannotTurnOn = !tailscale.on && !tailscale.available;
    const loading = !homeState || (hasMgmtApi && !mgmtState);

    setHidden("awayIconTailscale", domainSetUp);
    $("awayIconDomain")?.toggleAttribute?.("hidden", !domainSetUp);
    if (domainSetUp) {
      const ready = viewerOn || (gw.reachable && gw.passwordConfigured);
      const access = !ready ? "Your domain's login service isn't running"
        : `Your domain · ${nextAccessMode ? "Changing…" : gw.accessMode === "tailscale" ? "Tailscale only" : "Public"}`;
      setDesc("awayShareDesc", !viewerOn && tailscale.on ? `${access} · Plain Tailscale address is on` : access, ready ? "" : "warn");
      setSwitch("awayShareToggleBtn", viewerOn, mgmtBusy || !ready);
      setText("awayShareHint", viewerOn ? "" : isPublicGatewayEnabled()
        ? "Turn on to watch at your own web address and choose Tailscale only or Public."
        : "Turn on to watch at your own web address.");
    } else {
      setDesc("awayShareDesc", problem || (cannotTurnOn && !loading ? "Needs Tailscale on this computer" : "Tailscale"), problem ? "warn" : "");
      setSwitch("awayShareToggleBtn", tailscale.on, homeBusy || cannotTurnOn || loading);
      setText("awayShareHint", cannotTurnOn ? "Install Tailscale on this computer and your phone first." : "Turn on to get a code for your phone.");
    }
    setHidden("awayShareHint", domainSetUp ? viewerOn : Boolean(tailscale.url));
    setHidden("webShareConnect", !domainSetUp || !viewerOn);
    const note = accessNote(gw);
    const step = domainStep();
    const manage = Boolean(domainSetup?.installed);
    setHidden("domainSetupOffer", !step && !manage && !canAddDomain());
    setText("domainSetupOfferText", step || (manage ? "" : "Let people watch without Tailscale."));
    setText("domainSetupOpenBtn", step ? "Show" : manage ? "Manage your domain" : "Use your own domain");
    setText("awayShareAccessNote", note);
    setHidden("awayShareAccessNote", !note);
    setHidden("awayShareSetup", domainSetUp || !gw.reachable);
    setHidden("awayShareBackup", !domainSetUp || !tailscale.on);

    setHidden("tailscaleBackupBlock", !domainSetUp);
    setSwitch("tailscaleShareToggleBtn", tailscale.on, homeBusy || cannotTurnOn);
    setText("tailscaleBackupHint", problem || (cannotTurnOn ? "Needs Tailscale on this computer" : ""));
    setHidden("tailscaleBackupRow", !tailscale.url);
    setText("tailscaleBackupUrl", (tailscale.url || "").replace("http://", ""));
    setText("tailscaleBackupCode", homeState?.code ? `Code: ${homeState.code.slice(0, 3)} ${homeState.code.slice(3)}` : "");
  };

  const copyLink = async (url) => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      showToast("Copied link", "ok");
    } catch {
      showToast("Could not copy the link", "err");
    }
  };

  const renderHome = (state) => {
    homeState = state;
    const tailscale = state.tailscale || { on: false, available: false };
    const atHome = state.status === "on";
    const homeOn = state.status !== "off";
    setDesc("homeShareDesc", state.error || (state.status === "starting" ? "Starting…" : "Your Wi-Fi"), state.error ? "warn" : "");
    setSwitch("homeShareToggleBtn", homeOn, homeBusy);
    renderWays();

    const away = way === "away";
    const shownUrl = away ? (domainSetUp ? "" : tailscale.url) : way === "home" && atHome ? state.url : "";
    setHidden("homeShareConnect", !shownUrl);
    setHidden("homeShareHint", atHome);
    if (shownUrl) {
      const shownQr = away ? tailscale.qr : state.qr;
      setText("homeShareUrl", shownUrl.replace("http://", ""));
      setText("homeShareIp", (state.ipUrl || "").replace("http://", ""));
      setHidden("homeShareIpRow", away || state.ipUrl === state.url);
      setText("homeShareWhere", !shownQr ? "Connect a phone" : away ? "Scan before you leave home" : "Scan with your phone");
      setText("homeShareHelp", away
        ? "The phone needs Tailscale connected, and this computer must stay awake. Each phone connects once."
        : "Use the same Wi-Fi as this computer, not a guest network, and keep this computer awake. Allow Lumex if your firewall asks.");
      setText("homeShareHelpMore", away
        ? "Encrypted, and nothing is open to the internet."
        : "Not encrypted, so use it only on a network you trust.");
      setText("homeShareCode", state.code ? `${state.code.slice(0, 3)} ${state.code.slice(3)}` : "");
      setText("homeShareCodeHint", state.code
        ? `${formatClock((state.codeExpiresInMs || 0) / 1000)} left`
        : state.codeLocked ? "Too many wrong codes were entered." : "");
      setHidden("homeShareNewCodeBtn", !state.codeLocked);
      setHidden("homeShareQr", !shownQr);
      const qr = $("homeShareQr");
      const qrPath = qr?.querySelector("path");
      if (shownQr && qrPath && qrPath.getAttribute("d") !== shownQr.path) {
        qrPath.parentNode.setAttribute("viewBox", `0 0 ${shownQr.size} ${shownQr.size}`);
        qrPath.setAttribute("d", shownQr.path);
      }
    }

    renderAway();

    const list = $("homeShareDevicesList");
    const now = Date.now();
    // A device that plays something is already listed with its movie.
    const playing = new Set((lastBrowserActivity?.streams || []).filter((s) => !s.preloading).map((s) => s.deviceName));
    const devices = state.devices.filter((d) => !(d.watching && playing.has(d.name)));
    homeDeviceCount = devices.length;
    const sig = JSON.stringify([Math.floor(now / 60000), devices]);
    if (list && sig !== homeDevicesSig) {
      homeDevicesSig = sig;
      const ordered = devices.slice().sort((a, b) => Number(b.watching) - Number(a.watching) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
      list.replaceChildren(...ordered.map((device) => homeDeviceRow(device, now)));
    }
    syncDevices();
    syncNavIndicator();
  };

  const refreshHome = async () => {
    if (!hasHomeApi || homeBusy) return;
    try {
      // A code for a new device exists only while this page is open.
      const state = await lumex.getHomeShare(shown && !document.hidden);
      if (!homeBusy) renderHome(state);
    } catch {
      // The next poll tries again.
    }
  };

  if (hasHomeApi) {
    $("homeShareToggleBtn")?.addEventListener("click", async () => {
      if (homeBusy || !homeState) return;
      const enabled = homeState.status === "off";
      homeBusy = true;
      $("homeShareToggleBtn").disabled = true;
      let state = homeState;
      try {
        state = await lumex.setHomeShareEnabled(enabled);
        wayPicked = true;
        way = enabled && !state.error ? "home" : way === "home" ? "" : way;
      } catch (err) {
        showToast(err?.message || "Could not change browser streaming", "err");
      } finally {
        homeBusy = false;
        renderHome(state);
      }
    });
    toggleTailscale = async () => {
      if (homeBusy || !homeState) return;
      const on = !homeState.tailscale?.on;
      homeBusy = true;
      for (const id of ["awayShareToggleBtn", "tailscaleShareToggleBtn"]) if ($(id)) $(id).disabled = true;
      let state = homeState;
      try {
        state = await lumex.setHomeShareTailscale(on);
        if (!domainSetUp) {
          wayPicked = true;
          way = on ? "away" : way === "away" ? "" : way;
        }
      } catch (err) {
        showToast(err?.message || "Could not change Tailscale access", "err");
      } finally {
        homeBusy = false;
        renderHome(state);
      }
    };
    $("tailscaleShareToggleBtn")?.addEventListener("click", () => toggleTailscale());
    $("homeShareNewCodeBtn")?.addEventListener("click", async () => {
      try {
        renderHome(await lumex.newHomeShareCode());
      } catch (err) {
        showToast(err?.message || "Could not make a new code", "err");
      }
    });
    $("homeShareCopyBtn")?.addEventListener("click", () => copyLink(way === "away" ? homeState?.tailscale?.url : homeState?.url));
  }

  // ----- Browser streaming through the owner's domain (gateway loopback management channel) -----
  const mgmtCard = $("webShareMgmtCard");
  const hasMgmtApi = Boolean(mgmtCard && typeof lumex.getWebShareManagementState === "function");
  let mgmtBusy = false;
  /** The access mode being switched to, shown at once. */
  let nextAccessMode = "";
  /** Last failed browser streaming toggle; kept until the next action or refresh. */
  let mgmtActionError = "";
  let mgmtTimer = null;
  let mgmtLoading = false;
  let sessionsSig = "";
  let devicesSig = "";
  const browserStreamRows = new Map();
  let activeBrowserSessionIds = new Set();
  let activeStreams = 0;
  let lastBrowserActivity = null;

  const browserStreamSpec = (s) => {
    const parts = [];
    const res = s.resolution || (s.quality && s.quality !== "original" ? s.quality : "");
    if (res) parts.push(res);
    if (s.videoCodec) parts.push(s.videoCodec);
    if (s.audioFormat) parts.push(s.audioFormat);
    return parts.join(" · ");
  };

  const browserStreamStatusLine = (s, now) => {
    const parts = [s.deviceName || `Session ${shortId(s.sessionId)}`];
    if (s.preloading) {
      parts.push(s.startedAt ? `Not playing yet · ${formatDuration(now - s.startedAt)}` : "Not playing yet");
      return parts.join(" · ");
    }
    const label = s.status ? (PLAYER_STATUS[s.status] || s.status) : (s.openRanges > 0 ? "Streaming" : "Active");
    if (typeof s.positionSec === "number" && Number.isFinite(s.positionSec)) {
      const pos = formatClock(s.positionSec);
      parts.push(s.durationSec ? `${label} · ${pos} / ${formatClock(s.durationSec)}` : `${label} · ${pos}`);
    } else if (s.startedAt) {
      parts.push(`${label} · ${formatDuration(now - s.startedAt)}`);
    } else {
      parts.push(label);
    }
    if (s.bufferedBytes > 0) parts.push(`${formatBytes(s.bufferedBytes)} buffer`);
    return parts.join(" · ");
  };

  const buildBrowserStreamRow = (s) => {
    const row = el("div", "sharing-client web-share-stream-row");
    row.dataset.key = s.playbackId;
    const art = el("div", "sharing-client-art");
    art.setAttribute("aria-hidden", "true");
    const main = el("div", "sharing-client-main");
    const head = el("div", "sharing-client-head");
    const primary = el("strong", "sharing-client-name");
    const preload = el("span", "sharing-tag", "Preloading");
    preload.title = "Loaded ahead so Play starts quickly. Nobody is watching this yet.";
    const mode = el("span", "sharing-tag");
    const spec = el("span", "sharing-tag");
    head.append(primary, preload, mode, spec);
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
    const action = el("button", "btn btn-ghost sharing-row-action is-danger", "Stop");
    action.type = "button";
    action.addEventListener("click", async () => {
      const stream = row._stream;
      if (!stream || typeof lumex.stopWebShareBrowserStream !== "function") return;
      action.disabled = true;
      try {
        const res = await lumex.stopWebShareBrowserStream(stream.playbackId);
        if (!res?.ok) {
          showToast(res?.message || "Could not stop browser stream", "err");
          action.disabled = false;
          return;
        }
        showToast(`Stopped ${stream.title || "browser stream"}`, "ok");
        void poll();
      } catch (err) {
        action.disabled = false;
        showToast(err?.message || "Could not stop browser stream", "err");
      }
    });
    actions.append(action);
    row.append(art, main, metrics, actions);
    row._parts = { art, primary, preload, mode, spec, secondary, progress, progressFill, rate, sent, action };
    return row;
  };

  const updateBrowserStreamRow = (row, s, now) => {
    row._stream = s;
    const p = row._parts;
    const movie = movieFor(s.relPath);
    const title = s.title || titleFor(s.relPath, movie) || "Browser stream";
    const poster = movie && typeof posterUrl === "function" ? posterUrl(movie) : "";
    const isPlaying = !s.preloading && s.status !== "paused" && s.status !== "ended" && (s.openRanges > 0 || s.bitsPerSecond > 0 || s.status === "playing");
    row.classList.toggle("is-streaming", isPlaying);
    setArt(p.art, poster, deviceIcon(s.deviceName));

    p.primary.textContent = title;
    p.primary.title = title;
    p.preload.hidden = !s.preloading;

    const delivery = s.delivery || "direct";
    p.mode.hidden = false;
    p.mode.textContent = DELIVERY_LABEL[delivery] || delivery;
    p.mode.dataset.delivery = delivery;
    p.mode.title = [DELIVERY_TITLE[delivery], s.videoCodec, s.audioFormat].filter(Boolean).join(" · ");

    const specText = browserStreamSpec(s);
    p.spec.hidden = !specText;
    p.spec.textContent = specText;

    const statusText = browserStreamStatusLine(s, now);
    p.secondary.textContent = statusText;
    p.secondary.title = [
      `Session ${shortId(s.sessionId)}`,
      s.openRanges ? `${s.openRanges} open range${s.openRanges === 1 ? "" : "s"}` : "",
      s.requests ? `${s.requests} requests` : "",
      s.sourceBytes ? `${formatBytes(s.sourceBytes)} Drive read` : "",
    ].filter(Boolean).join(" · ");

    const dur = Number(s.durationSec) || 0;
    const hasPos = typeof s.positionSec === "number" && Number.isFinite(s.positionSec);
    p.progress.hidden = Boolean(s.preloading) || !(dur > 0 && hasPos);
    if (!p.progress.hidden) {
      p.progressFill.style.width = `${Math.min(100, Math.max(0, (s.positionSec / dur) * 100))}%`;
    }

    p.rate.textContent = formatRate(s.bitsPerSecond);
    p.rate.title = "Current output throughput (last 5 seconds)";
    p.sent.textContent = formatBytes(s.bytesSent);
    p.sent.title = [
      `${formatBytes(s.bytesSent)} sent to browser`,
      s.sourceBytes ? `${formatBytes(s.sourceBytes)} read from Drive` : "",
    ].filter(Boolean).join(" · ");

    p.action.hidden = typeof lumex.stopWebShareBrowserStream !== "function";
    p.action.title = s.preloading ? "Stop this preload" : "Stop this browser stream immediately";
    p.action.setAttribute("aria-label", s.preloading ? `Stop preloading ${title}` : `Stop ${title}`);
  };

  /** The gateway knows its own address, so a domain that isn't in Lumex's settings is still shown. */
  const domainUrl = () => {
    if (!isPublicGatewayEnabled()) return "";
    const host = mgmtState?.gateway?.host;
    return lastBrowserActivity?.publicUrl || (host ? `https://${host}/` : "");
  };
  const renderDomainLink = () => {
    const url = domainUrl();
    setText("webSharePublicUrl", url.replace(/^https:\/\/|\/$/g, ""));
    setHidden("webSharePublicUrlRow", !url);
    setHidden("webSharePublicCopyBtn", !url);
    setHidden("webShareConnectFallback", Boolean(url));
  };

  const renderBrowserStats = (browser, state) => {
    const viewerOn = Boolean(browser?.enabled ?? state?.viewerEnabled);
    const totals = browser?.totals || {
      activeStreams: 0,
      activeTranscodes: 0,
      openRanges: 0,
      bitsPerSecond: 0,
      sourceBitsPerSecond: 0,
      bytesSent: 0,
      sourceBytes: 0,
      requests: 0,
      rejectedBusy: 0,
    };
    const limits = browser?.limits || { maxStreams: "–", maxTranscodes: "–" };
    // Preloads hold a stream slot too, so the slot count includes them.
    const preloads = (browser?.streams || []).filter((s) => s.preloading).length;
    const sessions = Array.isArray(state?.sessions) ? state.sessions : [];
    const devices = Array.isArray(state?.devices) ? state.devices : [];
    const gwReachable = Boolean(state?.gateway?.reachable);

    renderDomainLink();

    const statStreams = $("webShareStatStreams");
    const statStreamsSub = $("webShareStatStreamsSub");
    if (statStreams) {
      statStreams.textContent = `${totals.activeStreams} / ${limits.maxStreams}`;
      statStreams.dataset.state = totals.activeTranscodes > 0 ? "warn" : (totals.activeStreams > 0 ? "on" : "");
    }
    if (statStreamsSub) {
      if (!viewerOn) {
        statStreamsSub.textContent = "Browser streaming off";
        statStreamsSub.dataset.state = "";
      } else if (totals.activeTranscodes > 0) {
        statStreamsSub.textContent = `${totals.activeTranscodes} / ${limits.maxTranscodes} transcoding`;
        statStreamsSub.dataset.state = "warn";
      } else if (preloads > 0 && preloads >= totals.activeStreams) {
        statStreamsSub.textContent = `${preloads} preloading`;
        statStreamsSub.dataset.state = "";
      } else if (totals.activeStreams > 0) {
        statStreamsSub.textContent = `${totals.openRanges || totals.activeStreams} active range${(totals.openRanges || totals.activeStreams) === 1 ? "" : "s"}`;
        statStreamsSub.dataset.state = "";
      } else {
        statStreamsSub.textContent = "Idle";
        statStreamsSub.dataset.state = "";
      }
    }

    const statThroughput = $("webShareStatThroughput");
    const statThroughputSub = $("webShareStatThroughputSub");
    if (statThroughput) {
      statThroughput.textContent = formatRate(totals.bitsPerSecond);
      statThroughput.dataset.state = totals.bitsPerSecond > 0 ? "on" : "";
    }
    if (statThroughputSub) {
      statThroughputSub.textContent = `${formatBytes(totals.bytesSent)} sent`;
    }

    const statDrive = $("webShareStatDrive");
    const statDriveSub = $("webShareStatDriveSub");
    if (statDrive) {
      statDrive.textContent = formatRate(totals.sourceBitsPerSecond);
    }
    if (statDriveSub) {
      statDriveSub.textContent = `${formatBytes(totals.sourceBytes)} read`;
    }

    const statSessions = $("webShareStatSessions");
    const statSessionsSub = $("webShareStatSessionsSub");
    if (statSessions) {
      statSessions.textContent = gwReachable ? `${sessions.length} active` : "–";
      statSessions.dataset.state = gwReachable && sessions.length > 0 ? "on" : "";
    }
    if (statSessionsSub) {
      statSessionsSub.textContent = gwReachable ? `${devices.length} remembered`
        : hasNoDomain(state?.gateway || {}) ? "Only with a domain" : "Not available";
    }
  };

  const renderBrowserActivity = (browser, now = Date.now()) => {
    lastBrowserActivity = browser || null;
    renderBrowserStats(browser, mgmtState);

    const allStreams = Array.isArray(browser?.streams) ? browser.streams : [];
    const playing = allStreams.filter((s) => !s.preloading);
    const preloads = allStreams.filter((s) => s.preloading);
    const streams = [...playing, ...preloads];
    const nextActiveSessions = new Set(playing.map((s) => s.sessionId));
    const sessionsChanged = nextActiveSessions.size !== activeBrowserSessionIds.size ||
      [...nextActiveSessions].some((id) => !activeBrowserSessionIds.has(id));
    activeBrowserSessionIds = nextActiveSessions;

    activeStreams = playing.length;
    const metaEl = $("webShareStreamsMeta");
    if (metaEl) {
      const metaParts = [];
      if (preloads.length) metaParts.push(`${preloads.length} preloading`);
      const totalBuf = streams.reduce((sum, s) => sum + (Number(s.bufferedBytes) || 0), 0);
      if (totalBuf > 0) metaParts.push(`${formatBytes(totalBuf)} RAM buffer`);
      if (browser?.totals?.rejectedBusy > 0) metaParts.push(`${browser.totals.rejectedBusy} busy`);
      metaEl.textContent = metaParts.join(" · ");
    }

    const listEl = $("webShareStreamsList");
    if (listEl) {
      const seen = new Set();
      let previous = null;
      for (const s of streams) {
        seen.add(s.playbackId);
        let row = browserStreamRows.get(s.playbackId);
        if (!row) {
          row = buildBrowserStreamRow(s);
          browserStreamRows.set(s.playbackId, row);
        }
        updateBrowserStreamRow(row, s, now);
        const expected = previous ? previous.nextSibling : listEl.firstChild;
        if (expected !== row) listEl.insertBefore(row, expected);
        previous = row;
      }
      for (const [id, row] of browserStreamRows) {
        if (seen.has(id)) continue;
        row.remove();
        browserStreamRows.delete(id);
      }
    }

    if (sessionsChanged && mgmtState) {
      sessionsSig = "";
      renderMgmtState(mgmtState);
    }
  };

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

  /** What the state of the login service means and what to do about it, for the top of Advanced. */
  const gatewayHelp = (gw) => {
    if (gw.reachable) return gw.passwordConfigured ? "" : "Choose a viewer password below to finish setting up your domain.";
    if (hasNoDomain(gw)) return "Nothing is wrong. You only need a domain to watch at your own web address.";
    if (domainSetup?.installed) return `Your web address isn't working. Open Manage your domain under Away from home and press ${domainSetup.outdated ? "Update" : "Repair"}.`;
    const works = "Your web address won't work until this is fixed. At home, Tailscale and TVs still work.";
    if (gw.error === "gateway_unreachable") return `${works} To fix it, open Services in Windows, start LumexWebShareGateway, then press refresh here.`;
    return `${works} ${gw.message || "The login service gave an unexpected answer."} To fix it, open Services in Windows and restart LumexWebShareGateway. If that doesn't help, run the domain setup again.`;
  };

  const renderMgmtState = (state) => {
    if (!hasMgmtApi) return;
    mgmtState = state;
    const viewerOn = Boolean(state?.viewerEnabled);
    const gw = state?.gateway || { reachable: false, passwordConfigured: false, sessionCount: 0, deviceCount: 0 };
    const sessions = Array.isArray(state?.sessions) ? state.sessions : [];
    const devices = Array.isArray(state?.devices) ? state.devices : [];


    const gwPill = $("webShareGatewayStatusPill");
    if (gwPill) {
      if (!state) {
        gwPill.textContent = "Checking…";
        gwPill.dataset.state = "muted";
      } else if (hasNoDomain(gw)) {
        gwPill.textContent = "No domain on this computer";
        gwPill.dataset.state = "off";
      } else if (!gw.reachable) {
        gwPill.textContent = gw.error === "gateway_unreachable" ? "Your domain's login service isn't running" : "Lumex can't use your domain's login service";
        gwPill.dataset.state = "err";
      } else if (!gw.passwordConfigured) {
        gwPill.textContent = "Password not set";
        gwPill.dataset.state = "warn";
      } else {
        gwPill.textContent = "Gateway ready";
        gwPill.dataset.state = "on";
      }
    }

    const help = state ? gatewayHelp(gw) : "";
    setText("webShareGatewayHelp", help);
    setHidden("webShareGatewayHelpBlock", !help);
    // Sessions and the viewer password live in the gateway, so without it there is nothing to show or change.
    setHidden("webShareSessionsGrid", !gw.reachable);
    setHidden("webSharePasswordBlock", !gw.reachable);

    // Most people have no domain and no gateway, so a missing gateway is an error only while it should be running.
    const domainReady = viewerOn || (gw.reachable && gw.passwordConfigured);
    domainSetUp ||= domainReady;
    setText("webShareMgmtError", viewerOn && gw.error && gw.message ? gw.message : mgmtActionError);
    if (homeState) renderHome(homeState); // It may be what decides which one opens.
    else {
      renderWays();
      renderAway();
    }

    renderDomainLink();
    renderDomainSetup();
    // Older gateways can't limit access, so say that instead of offering a choice.
    const mode = gw.accessMode || "";
    const canChange = Boolean(mode) && gw.reachable && (mode === "public" || gw.passwordConfigured);
    setHidden("webShareAccessBlock", !isPublicGatewayEnabled() || !gw.reachable);
    const accessHint = !mode ? "Anyone on the internet can reach the sign-in page. Update the gateway to limit it."
      : !canChange ? "Choose a viewer password before making it public."
        : (nextAccessMode || mode) === "public" ? "Anyone can reach the sign-in page. On your router, forward port 443 to this computer."
          : "Devices need Tailscale connected.";
    setText("webShareAccessHint", accessHint);
    setHidden("webShareAccessPill", !mode);
    for (const [id, name] of [["webShareAccessTailscale", "tailscale"], ["webShareAccessPublic", "public"]]) {
      const btn = $(id);
      if (!btn) continue;
      btn.setAttribute("aria-pressed", String((nextAccessMode || mode) === name));
      btn.disabled = !canChange;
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
    // Lumex desktop apps that signed in to this computer, by device id. Names are untrusted: textContent only.
    const appNames = new Map(devices.filter((d) => d.kind === "app").map((d) => [d.deviceId, d.name || "Lumex app"]));

    const sessionsList = $("webShareSessionsList");
    if (sessionsList) {
      const nextSig = JSON.stringify([
        minute,
        gw.reachable,
        [...activeBrowserSessionIds].sort(),
        expanded.sessions,
        sessions.map((s) => [s.sessionId, s.deviceId, appNames.get(s.deviceId) || "", s.lastActiveAtMs, s.expiresAtMs]),
      ]);
      if (nextSig !== sessionsSig) {
        sessionsSig = nextSig;
        if (!gw.reachable) {
          sessionsList.replaceChildren(el("p", "sharing-empty", "Connect the login gateway to list browser sessions."));
        } else if (sessions.length === 0) {
          sessionsList.replaceChildren(el("p", "sharing-empty", "No active browser sessions."));
        } else {
          // Streaming sessions first, then the most recently active.
          const ordered = sessions.slice().sort((a, b) =>
            (activeBrowserSessionIds.has(b.sessionId) ? 1 : 0) - (activeBrowserSessionIds.has(a.sessionId) ? 1 : 0) ||
            (Number(b.lastActiveAtMs) || 0) - (Number(a.lastActiveAtMs) || 0));
          sessionsList.replaceChildren(...capped("sessions", ordered).map((s) => {
            const row = el("div", "sharing-client is-compact");
            const main = el("div", "sharing-client-main");
            const head = el("div", "sharing-client-head");
            const sessionLabel = `Session ${shortId(s.sessionId)}`;
            const appName = appNames.get(s.deviceId);
            head.append(appName
              ? el("strong", "sharing-client-name", appName)
              : el("strong", "sharing-client-name sharing-mono", sessionLabel));
            if (activeBrowserSessionIds.has(s.sessionId)) {
              const livePill = el("span", "sharing-state", "Streaming");
              livePill.dataset.state = "on";
              head.append(livePill);
            }
            if (s.deviceId) head.append(el("span", "sharing-tag", appName ? "Desktop app" : "Remembered"));
            const detail = `${appName ? `${sessionLabel} · ` : ""}Active ${formatAgo(now - s.lastActiveAtMs)} · Expires ${formatRemaining(s.expiresAtMs - now)}`;
            main.append(head, el("div", "sharing-client-status", detail));
            const btn = el("button", "btn btn-ghost sharing-row-action is-danger", "Revoke");
            btn.type = "button";
            btn.setAttribute("aria-label", appName ? `Revoke ${appName}, session ${shortId(s.sessionId)}` : `Revoke session ${shortId(s.sessionId)}`);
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
      const connectedIds = new Set(sessions.map((s) => s.deviceId).filter(Boolean));
      const nextSig = JSON.stringify([
        minute,
        gw.reachable,
        expanded.devices,
        devices.map((d) => [d.deviceId, d.kind, d.name, connectedIds.has(d.deviceId), d.lastUsedAtMs, d.expiresAtMs]),
      ]);
      if (nextSig !== devicesSig) {
        devicesSig = nextSig;
        if (!gw.reachable) {
          devicesList.replaceChildren(el("p", "sharing-empty", "Connect the login gateway to list remembered devices."));
        } else if (devices.length === 0) {
          devicesList.replaceChildren(el("p", "sharing-empty", "No remembered devices."));
        } else {
          const ordered = devices.slice().sort((a, b) => (Number(b.lastUsedAtMs) || 0) - (Number(a.lastUsedAtMs) || 0));
          devicesList.replaceChildren(...capped("devices", ordered).map((d) => {
            const row = el("div", "sharing-client is-compact");
            const main = el("div", "sharing-client-main");
            const head = el("div", "sharing-client-head");
            const appName = appNames.get(d.deviceId);
            const lastUsed = formatAgo(now - d.lastUsedAtMs);
            let detail;
            if (appName) {
              head.append(el("strong", "sharing-client-name", appName));
              if (connectedIds.has(d.deviceId)) {
                const livePill = el("span", "sharing-state", "Connected");
                livePill.dataset.state = "on";
                head.append(livePill);
              }
              detail = `Lumex desktop app · Remembered until you revoke it · Last used ${lastUsed}`;
            } else {
              head.append(el("strong", "sharing-client-name sharing-mono", `Device ${shortId(d.deviceId)}`));
              detail = `Last used ${lastUsed} · Expires ${formatRemaining(d.expiresAtMs - now)}`;
            }
            main.append(head, el("div", "sharing-client-status", detail));
            const btn = el("button", "btn btn-ghost sharing-row-action is-danger", "Revoke");
            btn.type = "button";
            btn.setAttribute("aria-label", appName ? `Revoke ${appName}` : `Revoke remembered device ${shortId(d.deviceId)}`);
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
    syncMore("webShareSessionsMore", "sessions", gw.reachable ? sessions.length : 0);
    syncMore("webShareRememberedMore", "devices", gw.reachable ? devices.length : 0);
    renderBrowserStats(lastBrowserActivity, state);
    renderSummary(lastActivity);
    syncNavIndicator();
    sharingElsewhere?.render();
  };

  const refreshMgmt = async () => {
    if (!hasMgmtApi || mgmtLoading) return;
    mgmtLoading = true;
    try {
      renderMgmtState(await lumex.getWebShareManagementState());
    } catch (err) {
      const errEl = $("webShareMgmtError");
      if (errEl) errEl.textContent = err?.message || "Could not load browser streaming status.";
    } finally {
      mgmtLoading = false;
    }
  };

  // ----- Host cache -----
  const hasCacheApi = typeof lumex.getWebShareHostCache === "function";
  let cacheBusy = false;
  const hostCacheLine = (cache) => {
    if (cache.error) return cache.error;
    if (!cache.sizeGb) return "";
    if (!cache.active) return "Starts filling when sharing is on";
    const parts = [`${formatBytes(cache.usedBytes)} of ${cache.sizeGb} GB`];
    if (cache.totalMovies) parts.push(`${cache.readyMovies} of ${cache.totalMovies} movies ready`);
    if (cache.filling) parts.push("Filling");
    return parts.join(" · ");
  };
  const renderHostCache = (cache) => {
    const block = $("webShareCacheBlock");
    const select = $("webShareCacheSize");
    const status = $("webShareCacheStatus");
    if (!block || !select || !status || !cache) return;
    block.hidden = false;
    // Never change the select while its menu may be open.
    if (document.activeElement !== select || cacheBusy) select.value = String(cache.sizeGb);
    status.textContent = hostCacheLine(cache);
    status.hidden = !status.textContent;
  };
  const refreshHostCache = async () => {
    if (!hasCacheApi || cacheBusy) return;
    try {
      const cache = await lumex.getWebShareHostCache();
      if (!cacheBusy) renderHostCache(cache);
    } catch {
      // The next poll tries again.
    }
  };
  $("webShareCacheSize")?.addEventListener("change", async () => {
    const select = $("webShareCacheSize");
    if (cacheBusy || !hasCacheApi) return;
    cacheBusy = true;
    select.disabled = true;
    let cache = null;
    try {
      cache = await lumex.setWebShareHostCache(Number(select.value));
      showToast(cache.sizeGb ? `Host cache set to ${cache.sizeGb} GB` : "Host cache turned off and deleted", "ok");
    } catch (err) {
      showToast(err?.message || "Could not change the host cache", "err");
      cache = await lumex.getWebShareHostCache().catch(() => null);
    }
    if (cache) renderHostCache(cache);
    cacheBusy = false;
    select.disabled = false;
  });

  const refreshCards = () => {
    void refreshMgmt();
    void refreshDomainSetup();
    void refreshHostCache();
  };

  const syncMgmtTimer = () => {
    if (!hasMgmtApi) return;
    const live = shown && !document.hidden;
    if (live && !mgmtTimer) {
      mgmtTimer = setInterval(refreshCards, 5000);
      refreshCards();
    } else if (!live && mgmtTimer) {
      clearInterval(mgmtTimer);
      mgmtTimer = null;
    }
  };

  $("webShareSessionsMore")?.addEventListener("click", () => {
    expanded.sessions = !expanded.sessions;
    if (mgmtState) renderMgmtState(mgmtState);
  });
  $("webShareRememberedMore")?.addEventListener("click", () => {
    expanded.devices = !expanded.devices;
    if (mgmtState) renderMgmtState(mgmtState);
  });

  if (hasMgmtApi) {
    $("webSharePublicCopyBtn")?.addEventListener("click", async () => {
      const url = domainUrl();
      if (!url) return;
      try {
        await navigator.clipboard?.writeText(url);
        showToast("Copied browser link", "ok");
      } catch {
        showToast("Could not copy browser link", "err");
      }
    });

    $("webShareMgmtRefreshBtn")?.addEventListener("click", () => {
      mgmtActionError = "";
      void refreshMgmt();
      void poll();
    });

    toggleDomain = async () => {
      if (mgmtBusy) return;
      const nextEnabled = !mgmtState?.viewerEnabled;
      mgmtBusy = true;
      mgmtActionError = "";
      renderMgmtState(mgmtState);
      try {
        const res = await lumex.setWebShareViewerEnabled(nextEnabled);
        if (res?.state) mgmtState = res.state;
        if (!res?.ok) {
          mgmtActionError = res?.message || "Could not change browser streaming.";
          showToast(res?.message || "Could not change browser streaming", "err");
        } else {
          followSwitch("away", nextEnabled);
        }
      } catch (err) {
        mgmtActionError = err?.message || "Could not change browser streaming.";
        showToast(err?.message || "Could not change browser streaming", "err");
      } finally {
        mgmtBusy = false;
        renderMgmtState(mgmtState);
      }
    };

    const setAccessMode = async (mode) => {
      if (mgmtBusy || mode === mgmtState?.gateway?.accessMode || !isPublicGatewayEnabled()) return;
      mgmtBusy = true;
      nextAccessMode = mode;
      mgmtActionError = "";
      renderMgmtState(mgmtState);
      try {
        const res = await lumex.setWebShareAccessMode(mode);
        if (res?.state) mgmtState = res.state;
        // A message on success means the web address did not follow.
        mgmtActionError = res?.ok ? res.message || "" : res?.message || "Could not change who can connect.";
        if (mgmtActionError) showToast(mgmtActionError, "err");
        else showToast(`${mode === "public" ? "Public" : "Tailscale only"}. Phones can take a couple of minutes to notice.`, "ok");
      } catch (err) {
        mgmtActionError = err?.message || "Could not change who can connect.";
        showToast(mgmtActionError, "err");
      } finally {
        mgmtBusy = false;
        nextAccessMode = "";
        renderMgmtState(mgmtState);
      }
    };
    $("webShareAccessTailscale")?.addEventListener("click", () => setAccessMode("tailscale"));
    $("webShareAccessPublic")?.addEventListener("click", () => setAccessMode("public"));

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

  $("awayShareToggleBtn")?.addEventListener("click", () => (domainSetUp ? toggleDomain() : toggleTailscale()));
  $("tailscaleBackupCopyBtn")?.addEventListener("click", () => copyLink(homeState?.tailscale?.url));
  $("awayShareBackupBtn")?.addEventListener("click", () => openAdvanced("tailscaleBackupBlock"));

  // ----- DLNA section -----
  const renderDlnaCard = () => {
    const state = dlnaState || { status: "stopped" };
    const running = state.status === "running";
    const busy = state.status === "starting" || state.status === "stopping";
    const name = state.name || "Lumex";
    setText("sharingDlnaOffName", name);

    setDesc("sharingDlnaStatus", busy
      ? state.status === "starting" ? "Starting…" : "Stopping…"
      : "DLNA");
    renderWays();

    const library = state.mode === "single-movie"
      ? `One movie: ${state.singleMovieTitle || state.singleMoviePath || "selected movie"}`
      : state.mode === "cleaned-only" ? "Cleaned movies only" : "";

    const connected = (lastActivity?.clients || []).filter((c) => c.online || c.activeStreams > 0).length;
    // Saved TVs plus TVs allowed for this session only.
    const approved = new Set([
      ...(Array.isArray(state.allowedIps) ? state.allowedIps.map((d) => d.ip) : []),
      ...(Array.isArray(state.sessionAllowedIps) ? state.sessionAllowedIps : []),
    ]).size;
    const tvs = [];
    if (connected) tvs.push(`${connected} connected`);
    if (approved) tvs.push(`${approved} approved`);
    const facts = [library, ...tvs].filter(Boolean).join(" · ");
    setText("sharingDlnaFacts", facts);
    setHidden("sharingDlnaFacts", !running || !facts);

    const pending = running && Array.isArray(state.pendingDevices) ? state.pendingDevices.length : 0;
    setText("sharingDlnaNote", pending ? `${pending} TV${pending === 1 ? " is" : "s are"} waiting for approval` : "");
    setHidden("sharingDlnaPending", pending === 0);
    setText("sharingDlnaError", state.status === "stopped" && state.error ? state.error : "");
  };

  $("sharingSettingsBtn")?.addEventListener("click", () => openSettingsToTab("web-share"));
  const openAdvanced = (id) => {
    if ($("sharingAdvanced")?.hidden) $("sharingAdvancedToggle")?.click();
    $(id)?.scrollIntoView?.({ block: "center" });
  };
  $("awayShareSetupBtn")?.addEventListener("click", () => openAdvanced("webSharePasswordFormWrap"));
  $("sharingAdvancedToggle")?.addEventListener("click", () => {
    const panel = $("sharingAdvanced");
    const toggle = $("sharingAdvancedToggle");
    const label = $("sharingAdvancedToggleLabel");
    if (!panel || !toggle) return;
    const open = panel.hidden;
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (label) label.textContent = open ? "Hide" : "Show";
  });
  $("shareWayTv")?.addEventListener("click", (event) => {
    if (event.target.closest?.("[data-open-tv-settings]")) openSettingsToTab("tv");
  });
  // tv-settings.js starts and stops it.
  $("sharingDlnaToggleBtn")?.addEventListener("click", () => followSwitch("tv", dlnaState?.status !== "running"));

  // ----- Control from another computer -----
  let remoteControl = null;
  const renderRemoteControl = (status, error = "") => {
    remoteControl = status;
    const { available, allowed } = status;
    setText("remoteControlStatus", allowed ? "Allowed" : "Off");
    if ($("remoteControlStatus")) $("remoteControlStatus").dataset.state = allowed ? "on" : "off";
    setText("remoteControlToggleBtn", allowed ? "Stop allowing" : "Allow control");
    $("remoteControlToggleBtn").disabled = !available && !allowed;
    setText("remoteControlError", error || status.problem || (available ? "" : "Set up cloud sync on both computers to use this."));
  };
  const refreshRemoteControl = () => {
    if (!isRemoteHostEnabled()) return Promise.resolve();
    return lumex.getRemoteControl?.().then((status) => renderRemoteControl(status)).catch(() => {});
  };
  $("remoteControlToggleBtn")?.addEventListener("click", async () => {
    if (!isRemoteHostEnabled()) return;
    $("remoteControlToggleBtn").disabled = true;
    try {
      renderRemoteControl(await lumex.setRemoteControlAllowed(!remoteControl?.allowed));
    } catch (err) {
      renderRemoteControl(remoteControl, err?.message || "Could not change this.");
    }
  });
  void refreshRemoteControl();

  // ----- Sharing on another computer -----
  const sharingElsewhere = typeof lumex.getRemoteSharing === "function"
    ? window.LumexSharingElsewhere?.init({
      $, lumex, el, setArt, formatRate, formatClock,
      isOff: (service) => {
        if (service === "browser") return Boolean(mgmtState) && !mgmtState.viewerEnabled && !mgmtActionError && !isHomeOn() && !homeState?.error;
        return dlnaState?.status === "stopped" && !dlnaState.error;
      },
      onChange: () => {
        if (mgmtState) renderMgmtState(mgmtState);
        renderSummary(lastActivity);
      },
    })
    : null;

  // ----- Sidebar live indicator -----
  const syncNavIndicator = () => {
    const viewerOn = Boolean(mgmtState?.viewerEnabled);
    const dlnaOn = dlnaState?.status === "running";
    const anyOn = viewerOn || isHomeOn() || dlnaOn;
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

  void refreshHome();
  if (hasMgmtApi) {
    void refreshMgmt();
    lumex.onWebShareViewerChanged?.(() => {
      void refreshMgmt();
      void refreshHome();
      if (shown) void poll();
    });
  }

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
  const syncLabsVisibility = () => {
    const publicGwOn = isPublicGatewayEnabled();
    const remoteOn = isRemoteHostEnabled();
    setHidden("remoteControlCard", !remoteOn);
    if (!publicGwOn) setHidden("webSharePublicUrlRow", true);
    if (mgmtState) renderMgmtState(mgmtState);
    if (lastBrowserActivity) renderBrowserStats(lastBrowserActivity, mgmtState);
    if (lastActivity) renderSummary(lastActivity);
    syncNavIndicator();
  };
  syncLabsVisibility();
  window.LumexLabs?.onChange?.((_features, _state, changed) => {
    syncLabsVisibility();
    if (Array.isArray(changed) && changed.includes("publicGateway") && hasMgmtApi) {
      void refreshMgmt();
    }
    if (Array.isArray(changed) && changed.includes("remoteHost") && isRemoteHostEnabled()) {
      void refreshRemoteControl();
    }
  });
  document.addEventListener("visibilitychange", syncTimer);

  return {
    // folderNav re-renders the Sharing button, so it needs its indicator reapplied.
    refreshNav: () => syncNavIndicator(),
    /** Steps back from a page inside Sharing. False when there is none to leave. */
    back() {
      if (!domainPageOpen) return false;
      closeDomainPage();
      return true;
    },
    show() {
      shown = true;
      renderDlnaCard();
      void refreshRemoteControl();
      if (lastActivity) renderActivity(lastActivity);
      syncTimer();
    },
    hide() {
      shown = false;
      passwordFormOpen = false;
      expanded.sessions = expanded.devices = false;
      clearPasswordFields();
      if (!domainBusy) closeDomainForm();
      domainPageOpen = false;
      renderDomainSetup();
      syncTimer();
    },
  };
}

window.LumexSharingPage = { init: initSharingPage, _test: { formatBytes, formatRate, formatRemaining, shortId, deviceFromUserAgent } };
})();
