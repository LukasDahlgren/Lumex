/**
 * Sharing page: a service that is off on this computer but on another one shows what that computer
 * reports instead of this computer's empty dashboard. The other computer has to allow it
 * (main/remote-control.ts). One button brings this computer's own controls back.
 */
(() => {
"use strict";

const POLL_MS = 3000;
/** Older than this, a report says nothing about now. */
const STALE_MS = 15_000;
const DELIVERY = {
  direct: ["Direct", "Original file, sent as-is"],
  remux: ["Compatible", "Repackaged for the device without re-encoding the video"],
  transcode: ["Transcode", "Video re-encoded on that computer"],
};

/** `isOff(service)` is true once a service is known to be off on this computer. */
function init({ $, lumex, el, setArt, formatRate, formatClock, isOff, onChange }) {
  const services = [
    { name: "browser", title: "Browser access", prefix: "browserElsewhere", localBody: "webShareLocalBody", localPill: "webShareViewerStatusPill" },
    { name: "tv", title: "TV access", prefix: "tvElsewhere", localBody: "tvLocalBody", localPill: "sharingLocalStatusPill" },
    { name: "dlna", title: "DLNA", prefix: "dlnaElsewhere", localBody: "dlnaLocalBody", localPill: "sharingDlnaStatus" },
  ].filter((s) => $(s.prefix)).map((s) => ({ ...s, shown: false, localOpen: false, sig: "" }));
  let hosts = [];
  let fetchedAt = 0;
  let timer = null;
  let polling = false;
  let wantLive = false;

  const isRemoteHostLabEnabled = () => !window.LumexLabs || window.LumexLabs.isEnabled("remoteHost");
  const freshHosts = () => (isRemoteHostLabEnabled() && Date.now() - fetchedAt < STALE_MS ? hosts : []);

  const streamRow = (s) => {
    const row = el("div", "sharing-client");
    const art = el("div", "sharing-client-art");
    art.setAttribute("aria-hidden", "true");
    setArt(art, "", s.source === "dlna" ? "tv" : "screen");
    const main = el("div", "sharing-client-main");
    const head = el("div", "sharing-client-head");
    const name = el("strong", "sharing-client-name", s.title);
    name.title = s.title;
    const [label, title] = DELIVERY[s.delivery];
    const mode = el("span", "sharing-tag", label);
    mode.dataset.delivery = s.delivery;
    mode.title = title;
    head.append(name, mode);
    const spec = [s.resolution, s.hdr, s.target && `sent as ${s.target}`].filter(Boolean).join(" · ");
    if (spec) head.append(el("span", "sharing-tag", spec));
    const hasTime = s.durationSec > 0 && typeof s.positionSec === "number";
    const time = hasTime ? `${formatClock(s.positionSec)} / ${formatClock(s.durationSec)}` : "";
    main.append(head, el("div", "sharing-client-status", [s.device, s.status, time].filter(Boolean).join(" · ")));
    if (hasTime) {
      const progress = el("div", "sharing-client-progress");
      progress.setAttribute("aria-hidden", "true");
      const fill = el("i");
      fill.style.width = `${Math.min(100, Math.max(0, (s.positionSec / s.durationSec) * 100))}%`;
      progress.append(fill);
      main.append(progress);
    }
    const metrics = el("div", "sharing-client-metrics");
    metrics.append(el("span", "sharing-metric sharing-metric-rate", formatRate(s.bitsPerSecond)));
    row.append(art, main, metrics);
    return row;
  };

  const hostBlock = (service, host) => {
    const streams = host.streams.filter((s) => s.source === service.name);
    const block = el("div", "sharing-block");
    const head = el("div", "sharing-block-head");
    head.append(el("h4", "sharing-label", `Streaming from ${host.deviceName}${streams.length ? ` · ${streams.length}` : ""}`));
    if (streams.length) {
      const total = streams.reduce((sum, s) => sum + s.bitsPerSecond, 0);
      head.append(el("span", "sharing-mono sharing-block-meta", `${formatRate(total)} out`));
    }
    const rows = el("div", "sharing-rows");
    rows.append(...(streams.length ? streams.map(streamRow) : [el("p", "sharing-empty", "Nobody is watching right now.")]));
    block.append(head, rows);
    const { error } = host.switches[service.name];
    if (error) block.append(el("p", "folder-error web-share-error", error));
    return block;
  };

  const render = () => {
    let changed = false;
    for (const service of services) {
      const sharing = freshHosts().filter((h) => h.switches[service.name].on);
      const show = sharing.length > 0 && isOff(service.name);
      if (!show) service.localOpen = false;
      if (show !== service.shown) changed = true;
      service.shown = show;

      const localBody = $(service.localBody);
      // Never take a field away from someone typing in it.
      const typing = localBody.contains(document.activeElement) && document.activeElement.matches("input, select");
      localBody.hidden = show && !service.localOpen && !typing;
      $(service.localPill).hidden = show;
      $(service.prefix).hidden = !show;
      const pill = $(`${service.prefix}Pill`);
      pill.hidden = !show;
      if (!show) continue;
      pill.textContent = `On at ${sharing.map((h) => h.deviceName).join(", ")}`;
      const toggle = $(`${service.prefix}Toggle`);
      toggle.textContent = localBody.hidden ? "Show this computer" : "Hide this computer";
      toggle.setAttribute("aria-expanded", String(!localBody.hidden));
      const sig = JSON.stringify(sharing.map((h) => [h.deviceId, h.deviceName, h.switches[service.name].error, h.streams]));
      if (sig === service.sig) continue;
      service.sig = sig;
      $(`${service.prefix}Hosts`).replaceChildren(...sharing.map((h) => hostBlock(service, h)));
    }
    if (changed) onChange();
  };

  const poll = async () => {
    if (!isRemoteHostLabEnabled()) {
      hosts = [];
      fetchedAt = 0;
      render();
      return;
    }
    if (polling) return;
    polling = true;
    try {
      hosts = await lumex.getRemoteSharing();
      fetchedAt = Date.now();
    } catch {
      // The last report stands until it is stale.
    } finally {
      polling = false;
    }
    render();
  };

  for (const service of services) {
    $(`${service.prefix}Toggle`).addEventListener("click", () => {
      service.localOpen = !service.localOpen;
      render();
    });
  }

  const syncLive = () => {
    if (wantLive && isRemoteHostLabEnabled()) {
      if (!timer) {
        timer = setInterval(poll, POLL_MS);
        void poll();
      }
    } else {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (!isRemoteHostLabEnabled()) {
        hosts = [];
        fetchedAt = 0;
        render();
      }
    }
  };

  window.LumexLabs?.onChange?.((_features, _state, changed) => {
    if (!changed || !changed.includes("remoteHost")) return;
    syncLive();
  });

  return {
    render,
    isShown: (name) => services.some((s) => s.name === name && s.shown),
    /** "DESKTOP-PC is sharing Browser access and DLNA." for each computer that shares something. */
    summary: () => freshHosts().flatMap((host) => {
      const on = services.filter((s) => host.switches[s.name].on).map((s) => s.title);
      if (!on.length) return [];
      const list = on.length > 1 ? `${on.slice(0, -1).join(", ")} and ${on.at(-1)}` : on[0];
      return [`${host.deviceName} is sharing ${list}.`];
    }).join(" "),
    setLive(live) {
      wantLive = Boolean(live);
      syncLive();
    },
    closeLocal() {
      for (const service of services) service.localOpen = false;
    },
  };
}

window.LumexSharingElsewhere = { init };
})();
