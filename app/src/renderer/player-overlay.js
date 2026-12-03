(() => {
  const api = window.lumexOverlay;
  if (!api) return;

  const $ = (id) => document.getElementById(id);

  const dragRegion = $("dragRegion");
  const winCaptions = $("winCaptions");
  const winMinBtn = $("winMinBtn");
  const winMaxBtn = $("winMaxBtn");
  const winCloseBtn = $("winCloseBtn");

  const bufferingPill = $("bufferingPill");
  const bufferingText = $("bufferingText");

  const back10Btn = $("back10Btn");
  const centerPlayBtn = $("centerPlayBtn");
  const centerPlayIcon = $("centerPlayIcon");
  const centerPauseIcon = $("centerPauseIcon");
  const fwd10Btn = $("fwd10Btn");

  const scrubber = $("scrubber");
  const scrubberHover = $("scrubberHover");
  const scrubberFill = $("scrubberFill");
  const scrubberThumb = $("scrubberThumb");
  const seekPreview = $("seekPreview");
  const seekPreviewThumb = $("seekPreviewThumb");
  const seekPreviewTime = $("seekPreviewTime");

  const miniPlayBtn = $("miniPlayBtn");
  const miniPlayIcon = $("miniPlayIcon");
  const miniPauseIcon = $("miniPauseIcon");
  const muteBtn = $("muteBtn");
  const volHighIcon = $("volHighIcon");
  const volMutedIcon = $("volMutedIcon");
  const volumeSlider = $("volumeSlider");
  const currentTimeEl = $("currentTime");
  const durationTimeEl = $("durationTime");

  const audioBtn = $("audioBtn");
  const subsBtn = $("subsBtn");
  const statsBtn = $("statsBtn");
  const fullscreenBtn = $("fullscreenBtn");
  const fsEnterIcon = $("fsEnterIcon");
  const fsExitIcon = $("fsExitIcon");

  const audioPopover = $("audioPopover");
  const audioTrackList = $("audioTrackList");
  const subsPopover = $("subsPopover");
  const subTrackList = $("subTrackList");
  const subScaleSlider = $("subScaleSlider");
  const subScaleVal = $("subScaleVal");
  const subBrightnessSlider = $("subBrightnessSlider");
  const subBrightnessVal = $("subBrightnessVal");

  const statsCard = $("statsCard");
  const statsVideoRows = $("statsVideoRows");
  const statsHdrRows = $("statsHdrRows");
  const statsAudioRows = $("statsAudioRows");
  const statsStreamRows = $("statsStreamRows");
  const statsHealthRows = $("statsHealthRows");

  const HIDE_DELAY_MS = 2500;

  let state = {
    platform: "darwin",
    positionSec: 0,
    durationSec: null,
    paused: false,
    volume: 15,
    mute: false,
    seekable: true,
    fullscreen: true,
    mediaTitle: "",
    buffering: false,
    bufferPercent: null,
    audioTracks: [],
    subtitleTracks: [],
    aid: "auto",
    sid: "auto",
    subScale: 1,
    subBrightness: 100,
    hasSprite: false,
    spriteCols: 20,
    spriteRows: 10,
    spriteCount: 200,
    spriteTileW: 480,
    spriteTileH: 270,
    focused: true,
    loaded: false,
  };

  let controlsVisible = false;
  let hideTimer = null;
  let interactive = false;
  let hoveringUi = false;
  let openPopover = null; // "audio" | "subs" | null
  let statsVisible = false;
  let statsTimer = null;
  let scrubbing = false;
  let scrubFraction = 0;
  let draggingWindow = false;
  let dragLastX = 0;
  let dragLastY = 0;
  let spriteUrl = null;
  let spriteFetchStarted = false;
  let lastAudioTracksKey = "";
  let lastSubTracksKey = "";

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function formatTime(sec) {
    if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) return "0:00";
    const total = Math.floor(sec);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
  }

  function setInteractive(next) {
    if (interactive === next) return;
    interactive = next;
    api.setInteractive(next);
  }

  function isPointInteractive(clientX, clientY) {
    if (scrubbing || draggingWindow || openPopover) return true;
    const el = document.elementFromPoint(clientX, clientY);
    if (!el) return false;
    const hit = el.closest("[data-interactive='true']");
    if (!hit) return false;
    if (hit.hidden) return false;
    if (!controlsVisible && hit !== statsCard && !statsCard.contains(hit)) return false;
    return true;
  }

  function clearHideTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function scheduleHide() {
    clearHideTimer();
    if (hoveringUi || openPopover || scrubbing || draggingWindow) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (hoveringUi || openPopover || scrubbing || draggingWindow) return;
      setControlsVisible(false);
    }, HIDE_DELAY_MS);
  }

  function setControlsVisible(visible) {
    const changed = controlsVisible !== visible;
    controlsVisible = visible;
    document.body.classList.toggle("controls-hidden", !visible);
    if (!visible) {
      seekPreview.hidden = true;
      if (!statsVisible) setInteractive(false);
    }
    if (changed) {
      sendCommand({ type: "set-cursor-hidden", hidden: !visible });
    }
  }

  function wakeControls() {
    setControlsVisible(true);
    scheduleHide();
  }

  function positionPopover(popoverEl, anchorBtn) {
    if (!popoverEl || !anchorBtn) return;
    const rect = anchorBtn.getBoundingClientRect();
    const popWidth = popoverEl.offsetWidth || 276;
    const margin = 16;
    const desiredLeft = rect.right - popWidth;
    const left = clamp(desiredLeft, margin, Math.max(margin, window.innerWidth - popWidth - margin));
    const bottom = Math.max(76, window.innerHeight - rect.top + 12);
    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.bottom = `${Math.round(bottom)}px`;
  }

  function setPopover(which) {
    openPopover = openPopover === which ? null : which;
    audioPopover.hidden = openPopover !== "audio";
    subsPopover.hidden = openPopover !== "subs";
    audioBtn.setAttribute("aria-expanded", String(openPopover === "audio"));
    subsBtn.setAttribute("aria-expanded", String(openPopover === "subs"));
    if (openPopover) {
      positionPopover(
        openPopover === "audio" ? audioPopover : subsPopover,
        openPopover === "audio" ? audioBtn : subsBtn
      );
      setControlsVisible(true);
      setInteractive(true);
      clearHideTimer();
    } else {
      scheduleHide();
    }
  }

  function closePopovers() {
    if (!openPopover) return;
    openPopover = null;
    audioPopover.hidden = true;
    subsPopover.hidden = true;
    audioBtn.setAttribute("aria-expanded", "false");
    subsBtn.setAttribute("aria-expanded", "false");
    scheduleHide();
  }

  function sendCommand(cmd) {
    void api.command(cmd).catch(() => {});
  }

  function formatTrackLabel(track, fallbackPrefix) {
    const parts = [];
    if (track.title) parts.push(track.title);
    if (track.lang) {
      const lang = track.lang.toUpperCase();
      if (!track.title || !track.title.toUpperCase().includes(lang)) parts.push(lang);
    }
    if (!parts.length) parts.push(`${fallbackPrefix} ${track.id}`);
    return parts.join(" · ");
  }

  function formatTrackMeta(track) {
    const bits = [];
    if (track.codec) bits.push(track.codec.toUpperCase());
    if (track.channels) bits.push(track.channels);
    if (track.forced) bits.push("Forced");
    return bits.join(" · ");
  }

  function renderTrackList(container, tracks, selectedId, type) {
    const frag = document.createDocumentFragment();
    if (type === "sub") {
      const offBtn = document.createElement("button");
      offBtn.type = "button";
      offBtn.className = "popover-item" + (selectedId === "no" ? " is-selected" : "");
      offBtn.setAttribute("role", "option");
      offBtn.setAttribute("aria-selected", String(selectedId === "no"));
      const main = document.createElement("span");
      main.className = "popover-item-main";
      main.textContent = "Off";
      offBtn.appendChild(main);
      offBtn.addEventListener("click", () => {
        sendCommand({ type: "set-subtitle-track", trackId: "no" });
        closePopovers();
      });
      frag.appendChild(offBtn);
    }

    if (!tracks.length) {
      const empty = document.createElement("div");
      empty.className = "popover-empty";
      empty.textContent = type === "audio" ? "No audio tracks" : "No subtitle tracks";
      frag.appendChild(empty);
    } else {
      for (const track of tracks) {
        const selected = String(track.id) === String(selectedId) || Boolean(track.selected);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "popover-item" + (selected ? " is-selected" : "");
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", String(selected));

        const main = document.createElement("span");
        main.className = "popover-item-main";
        main.textContent = formatTrackLabel(track, type === "audio" ? "Track" : "Subtitle");
        btn.appendChild(main);

        const metaText = formatTrackMeta(track);
        if (metaText) {
          const meta = document.createElement("span");
          meta.className = "popover-item-meta";
          meta.textContent = metaText;
          btn.appendChild(meta);
        }

        btn.addEventListener("click", () => {
          sendCommand({
            type: type === "audio" ? "set-audio-track" : "set-subtitle-track",
            trackId: track.id,
          });
          closePopovers();
        });
        frag.appendChild(btn);
      }
    }
    container.replaceChildren(frag);
  }

  function ensureSpriteLoaded() {
    if (!state.hasSprite || spriteFetchStarted || spriteUrl) return;
    spriteFetchStarted = true;
    void api.getSpriteUrl().then((url) => {
      spriteUrl = url || null;
      if (spriteUrl) {
        seekPreviewThumb.style.backgroundImage = `url("${spriteUrl}")`;
        seekPreviewThumb.style.backgroundSize = `${state.spriteCols * 240}px ${state.spriteRows * 135}px`;
      }
    }).catch(() => {});
  }

  function updateScrubPreview(clientX) {
    const dur = state.durationSec;
    if (!dur || dur <= 0) {
      seekPreview.hidden = true;
      return;
    }
    const rect = scrubber.getBoundingClientRect();
    if (rect.width <= 0) return;
    const fraction = clamp((clientX - rect.left) / rect.width, 0, 1);
    const targetSec = fraction * dur;
    scrubberHover.style.width = `${(fraction * 100).toFixed(3)}%`;
    seekPreviewTime.textContent = formatTime(targetSec);

    if (state.hasSprite) {
      ensureSpriteLoaded();
      if (spriteUrl) {
        const idx = clamp(Math.floor(fraction * state.spriteCount), 0, state.spriteCount - 1);
        const col = idx % state.spriteCols;
        const row = Math.floor(idx / state.spriteCols);
        seekPreviewThumb.style.backgroundPosition = `${-col * 240}px ${-row * 135}px`;
        seekPreviewThumb.hidden = false;
      } else {
        seekPreviewThumb.hidden = true;
      }
    } else {
      seekPreviewThumb.hidden = true;
    }

    const halfWidth = seekPreviewThumb.hidden ? 36 : 124;
    const xPx = clamp(clientX - rect.left, halfWidth, Math.max(halfWidth, rect.width - halfWidth));
    seekPreview.style.left = `${xPx}px`;
    seekPreview.hidden = false;
  }

  function renderState() {
    document.body.classList.toggle("platform-darwin", state.platform === "darwin");
    document.body.classList.toggle("platform-win32", state.platform === "win32");
    document.body.classList.toggle("is-fullscreen", Boolean(state.fullscreen));
    const winWindowed = state.platform === "win32" && !state.fullscreen;
    winCaptions.hidden = !winWindowed;
    if (winWindowed) dragRegion.dataset.interactive = "true";
    else delete dragRegion.dataset.interactive;

    const isPaused = Boolean(state.paused);
    centerPlayIcon.toggleAttribute("hidden", !isPaused);
    centerPauseIcon.toggleAttribute("hidden", isPaused);
    miniPlayIcon.toggleAttribute("hidden", !isPaused);
    miniPauseIcon.toggleAttribute("hidden", isPaused);

    const isMuted = Boolean(state.mute) || state.volume <= 0;
    volHighIcon.toggleAttribute("hidden", isMuted);
    volMutedIcon.toggleAttribute("hidden", !isMuted);
    if (document.activeElement !== volumeSlider) {
      volumeSlider.value = isMuted ? "0" : String(clamp(Math.round(state.volume), 0, 100));
    }

    fsEnterIcon.toggleAttribute("hidden", Boolean(state.fullscreen));
    fsExitIcon.toggleAttribute("hidden", !state.fullscreen);

    const dur = state.durationSec && state.durationSec > 0 ? state.durationSec : 0;
    const pos = scrubbing ? scrubFraction * dur : clamp(state.positionSec, 0, dur || state.positionSec);
    currentTimeEl.textContent = formatTime(pos);
    durationTimeEl.textContent = formatTime(dur);

    const pct = dur > 0 ? clamp((pos / dur) * 100, 0, 100) : 0;
    scrubberFill.style.width = `${pct.toFixed(3)}%`;
    scrubberThumb.style.left = `${pct.toFixed(3)}%`;
    scrubber.setAttribute("aria-valuenow", String(Math.round(pct)));

    document.body.classList.toggle("is-buffering", Boolean(state.buffering));
    bufferingPill.hidden = !state.buffering;
    if (state.buffering) {
      bufferingText.textContent = typeof state.bufferPercent === "number"
        ? `Buffering ${state.bufferPercent}%`
        : "Buffering…";
    }

    if (document.activeElement !== subScaleSlider) {
      subScaleSlider.value = String(clamp(state.subScale, 0.5, 2.0));
    }
    subScaleVal.textContent = `${Math.round(state.subScale * 100)}%`;

    if (document.activeElement !== subBrightnessSlider) {
      subBrightnessSlider.value = String(clamp(state.subBrightness, 10, 500));
    }
    subBrightnessVal.textContent = `${Math.round(state.subBrightness)}%`;

    const audioKey = JSON.stringify([state.aid, state.audioTracks]);
    if (audioKey !== lastAudioTracksKey) {
      lastAudioTracksKey = audioKey;
      renderTrackList(audioTrackList, state.audioTracks, state.aid, "audio");
    }
    const subKey = JSON.stringify([state.sid, state.subtitleTracks]);
    if (subKey !== lastSubTracksKey) {
      lastSubTracksKey = subKey;
      renderTrackList(subTrackList, state.subtitleTracks, state.sid, "sub");
    }
  }

  // Stats formatting (Shift+I)
  function fmtVal(stats, key, suffix = "", decimals = null) {
    const raw = stats ? stats[key] : undefined;
    if (raw === undefined || raw === null || raw === "") return "—";
    if (decimals !== null) {
      const n = Number(raw);
      if (!Number.isFinite(n)) return "—";
      return `${n.toFixed(decimals)}${suffix}`;
    }
    return `${String(raw)}${suffix}`;
  }

  function fmtScaled(stats, key, divisor, suffix, decimals = 1) {
    const n = Number(stats ? stats[key] : NaN);
    if (!Number.isFinite(n)) return "—";
    return `${(n / divisor).toFixed(decimals)}${suffix}`;
  }

  function renderStatsRows(container, rows) {
    const frag = document.createDocumentFragment();
    for (const [label, value] of rows) {
      const row = document.createElement("div");
      row.className = "stats-row";
      const k = document.createElement("span");
      k.className = "stats-key";
      k.textContent = label;
      const v = document.createElement("span");
      v.className = "stats-val";
      v.textContent = value;
      row.appendChild(k);
      row.appendChild(v);
      frag.appendChild(row);
    }
    container.replaceChildren(frag);
  }

  async function refreshStats() {
    if (!statsVisible) return;
    const stats = await api.getStats().catch(() => null);
    if (!statsVisible) return;

    const dv = Number(stats?.["current-tracks/video/dolby-vision-profile"]);
    const gamma = stats?.["video-params/gamma"];
    let sourceFormat = "—";
    if (Number.isFinite(dv) && dv > 0) sourceFormat = `Dolby Vision P${dv}`;
    else if (gamma === "pq") sourceFormat = "HDR (PQ)";
    else if (gamma === "hlg") sourceFormat = "HLG";
    else if (gamma) sourceFormat = "SDR";

    const w = stats?.["video-params/w"];
    const h = stats?.["video-params/h"];
    const resolution = w && h ? `${w} × ${h}` : "—";

    renderStatsRows(statsVideoRows, [
      ["Codec", fmtVal(stats, "video-format")],
      ["Resolution", resolution],
      ["Frame rate", fmtVal(stats, "container-fps", " fps", 2)],
      ["Video bitrate", fmtScaled(stats, "video-bitrate", 1_000_000, " Mbps", 1)],
      ["Pixel format / depth", fmtVal(stats, "video-params/pixelformat")],
      ["Hardware decoder", fmtVal(stats, "hwdec-current")],
    ]);

    renderStatsRows(statsHdrRows, [
      ["Source format", sourceFormat],
      ["Source primaries", fmtVal(stats, "video-params/primaries")],
      ["Source transfer", fmtVal(stats, "video-params/gamma")],
      ["Output primaries", fmtVal(stats, "video-target-params/primaries")],
      ["Output transfer", fmtVal(stats, "video-target-params/gamma")],
      ["Tone-map setting", fmtVal(stats, "tone-mapping")],
      ["Source MaxCLL", fmtVal(stats, "video-params/max-cll", " nits", 0)],
      ["Source MaxFALL", fmtVal(stats, "video-params/max-fall", " nits", 0)],
      ["Output peak", fmtVal(stats, "video-target-params/max-luma", " nits", 0)],
    ]);

    renderStatsRows(statsAudioRows, [
      ["Codec", fmtVal(stats, "audio-codec-name")],
      ["Channels", fmtVal(stats, "audio-params/hr-channels")],
      ["Sample rate", fmtVal(stats, "audio-params/samplerate", " Hz", 0)],
      ["Audio bitrate", fmtScaled(stats, "audio-bitrate", 1000, " kbps", 0)],
      ["Language", fmtVal(stats, "current-tracks/audio/lang")],
      ["Output channels", fmtVal(stats, "audio-out-params/hr-channels")],
    ]);

    renderStatsRows(statsStreamRows, [
      ["Player buffer", fmtVal(stats, "demuxer-cache-duration", " s", 1)],
      ["Player cached data", fmtScaled(stats, "demuxer-cache-state/total-bytes", 1_048_576, " MiB", 1)],
      ["Player read speed", fmtScaled(stats, "demuxer-cache-state/raw-input-rate", 1_048_576, " MiB/s", 1)],
      ["Buffering", fmtVal(stats, "paused-for-cache")],
    ]);

    renderStatsRows(statsHealthRows, [
      ["Dropped frames", fmtVal(stats, "frame-drop-count", "", 0)],
      ["Decoder drops", fmtVal(stats, "decoder-frame-drop-count", "", 0)],
      ["A/V sync", fmtVal(stats, "avsync", " s", 3)],
      ["Display refresh", fmtVal(stats, "display-fps", " Hz", 2)],
    ]);
  }

  function setStatsVisible(next) {
    statsVisible = next;
    statsCard.hidden = !next;
    statsBtn.setAttribute("aria-expanded", String(next));
    if (statsTimer) {
      clearInterval(statsTimer);
      statsTimer = null;
    }
    if (next) {
      void refreshStats();
      statsTimer = setInterval(() => { void refreshStats(); }, 500);
    }
  }

  // Pointer tracking & click-through
  document.addEventListener("mousemove", (e) => {
    if (draggingWindow) {
      if ((e.buttons & 1) === 0) {
        draggingWindow = false;
        scheduleHide();
        setInteractive(isPointInteractive(e.clientX, e.clientY));
        return;
      }
      const dx = e.screenX - dragLastX;
      const dy = e.screenY - dragLastY;
      dragLastX = e.screenX;
      dragLastY = e.screenY;
      if (dx !== 0 || dy !== 0) api.dragWindow(dx, dy);
      return;
    }
    if (scrubbing) {
      if ((e.buttons & 1) === 0) {
        scrubbing = false;
        scrubber.classList.remove("is-dragging");
        if (state.durationSec && state.durationSec > 0) {
          sendCommand({ type: "seek", positionSec: scrubFraction * state.durationSec });
        }
        scheduleHide();
        setInteractive(isPointInteractive(e.clientX, e.clientY));
        return;
      }
      const rect = scrubber.getBoundingClientRect();
      if (rect.width > 0) {
        scrubFraction = clamp((e.clientX - rect.left) / rect.width, 0, 1);
        updateScrubPreview(e.clientX);
        renderState();
      }
      return;
    }
    setControlsVisible(true);
    hoveringUi = isPointInteractive(e.clientX, e.clientY);
    setInteractive(hoveringUi);
    scheduleHide();
  });

  window.addEventListener("resize", () => {
    if (openPopover === "audio") positionPopover(audioPopover, audioBtn);
    else if (openPopover === "subs") positionPopover(subsPopover, subsBtn);
  });

  window.addEventListener("blur", () => {
    hoveringUi = false;
    if (draggingWindow) draggingWindow = false;
    if (scrubbing) {
      scrubbing = false;
      scrubber.classList.remove("is-dragging");
    }
    setInteractive(false);
  });

  document.addEventListener("mouseleave", () => {
    hoveringUi = false;
    if (!scrubbing && !draggingWindow && !openPopover) {
      setInteractive(false);
      scheduleHide();
    }
  });

  document.addEventListener("mouseup", () => {
    if (draggingWindow) {
      draggingWindow = false;
      scheduleHide();
    }
    if (scrubbing) {
      scrubbing = false;
      scrubber.classList.remove("is-dragging");
      if (state.durationSec && state.durationSec > 0) {
        sendCommand({ type: "seek", positionSec: scrubFraction * state.durationSec });
      }
      scheduleHide();
    }
  });

  document.addEventListener("mousedown", (e) => {
    if (openPopover && !audioPopover.contains(e.target) && !subsPopover.contains(e.target) &&
        !audioBtn.contains(e.target) && !subsBtn.contains(e.target)) {
      closePopovers();
    }
  });

  // Top drag region (Windows windowed mode only) & Windows captions
  dragRegion.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || state.fullscreen || state.platform !== "win32") return;
    draggingWindow = true;
    dragLastX = e.screenX;
    dragLastY = e.screenY;
    setInteractive(true);
    clearHideTimer();
  });

  dragRegion.addEventListener("dblclick", () => {
    sendCommand({ type: "toggle-fullscreen" });
  });

  winMinBtn.addEventListener("click", () => sendCommand({ type: "minimize" }));
  winMaxBtn.addEventListener("click", () => sendCommand({ type: "maximize" }));
  winCloseBtn.addEventListener("click", () => sendCommand({ type: "close" }));

  // Transport buttons
  back10Btn.addEventListener("click", () => sendCommand({ type: "seek-relative", deltaSec: -10 }));
  fwd10Btn.addEventListener("click", () => sendCommand({ type: "seek-relative", deltaSec: 10 }));
  centerPlayBtn.addEventListener("click", () => sendCommand({ type: "toggle-pause" }));
  miniPlayBtn.addEventListener("click", () => sendCommand({ type: "toggle-pause" }));

  // Scrubber
  scrubber.addEventListener("mousemove", (e) => {
    updateScrubPreview(e.clientX);
  });

  scrubber.addEventListener("mouseleave", () => {
    if (!scrubbing) {
      scrubberHover.style.width = "0%";
      seekPreview.hidden = true;
    }
  });

  scrubber.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || !state.seekable || !state.durationSec || state.durationSec <= 0) return;
    const rect = scrubber.getBoundingClientRect();
    if (rect.width <= 0) return;
    scrubbing = true;
    scrubber.classList.add("is-dragging");
    scrubFraction = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    setInteractive(true);
    clearHideTimer();
    updateScrubPreview(e.clientX);
    renderState();
  });

  // Volume
  muteBtn.addEventListener("click", () => sendCommand({ type: "toggle-mute" }));
  volumeSlider.addEventListener("input", () => {
    const val = clamp(Number(volumeSlider.value), 0, 100);
    state.volume = val;
    if (val > 0 && state.mute) {
      state.mute = false;
      sendCommand({ type: "toggle-mute" });
    }
    sendCommand({ type: "set-volume", volume: val });
  });

  // Popovers & fullscreen
  audioBtn.addEventListener("click", () => setPopover("audio"));
  subsBtn.addEventListener("click", () => setPopover("subs"));
  statsBtn.addEventListener("click", () => setStatsVisible(!statsVisible));
  fullscreenBtn.addEventListener("click", () => sendCommand({ type: "toggle-fullscreen" }));

  // Subtitle size & brightness sliders (throttled during drag, flushed on change)
  let subScaleTimer = null;
  let subBrightnessTimer = null;

  function flushSubScale() {
    if (subScaleTimer) { clearTimeout(subScaleTimer); subScaleTimer = null; }
    sendCommand({ type: "set-sub-scale", scale: state.subScale });
  }

  function flushSubBrightness() {
    if (subBrightnessTimer) { clearTimeout(subBrightnessTimer); subBrightnessTimer = null; }
    sendCommand({ type: "set-sub-brightness", brightness: state.subBrightness });
  }

  subScaleSlider.addEventListener("input", () => {
    const val = clamp(Number(subScaleSlider.value), 0.5, 2.0);
    state.subScale = val;
    subScaleVal.textContent = `${Math.round(val * 100)}%`;
    if (!subScaleTimer) {
      subScaleTimer = setTimeout(flushSubScale, 80);
    }
  });
  subScaleSlider.addEventListener("change", flushSubScale);

  subBrightnessSlider.addEventListener("input", () => {
    const val = clamp(Number(subBrightnessSlider.value), 10, 500);
    state.subBrightness = val;
    subBrightnessVal.textContent = `${Math.round(val)}%`;
    if (!subBrightnessTimer) {
      subBrightnessTimer = setTimeout(flushSubBrightness, 80);
    }
  });
  subBrightnessSlider.addEventListener("change", flushSubBrightness);

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.metaKey && e.key.toLowerCase() === "q") {
      e.preventDefault();
      sendCommand({ type: "quit-app" });
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === " " || e.code === "Space") {
      e.preventDefault();
      sendCommand({ type: "toggle-pause" });
      wakeControls();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      sendCommand({ type: "seek-relative", deltaSec: -5 });
      wakeControls();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      sendCommand({ type: "seek-relative", deltaSec: 5 });
      wakeControls();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const next = clamp(Math.round(state.volume + 5), 0, 100);
      state.volume = next;
      sendCommand({ type: "set-volume", volume: next });
      wakeControls();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = clamp(Math.round(state.volume - 5), 0, 100);
      state.volume = next;
      sendCommand({ type: "set-volume", volume: next });
      wakeControls();
    } else if (e.key === "f" || e.key === "F") {
      e.preventDefault();
      sendCommand({ type: "toggle-fullscreen" });
    } else if (e.key === "m" || e.key === "M") {
      e.preventDefault();
      sendCommand({ type: "toggle-mute" });
      wakeControls();
    } else if (e.key === "I" && e.shiftKey) {
      e.preventDefault();
      setStatsVisible(!statsVisible);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (openPopover) {
        closePopovers();
      } else if (statsVisible) {
        setStatsVisible(false);
      } else if (state.fullscreen) {
        sendCommand({ type: "set-fullscreen", fullscreen: false });
      }
    }
  });

  // Subscribe to main-process state & events
  api.onState((next) => {
    state = { ...state, ...next };
    renderState();
  });

  api.onEvent((evt) => {
    if (!evt) return;
    if (evt.type === "toggle-stats") {
      setStatsVisible(!statsVisible);
    } else if (evt.type === "user-activity") {
      wakeControls();
    } else if (evt.type === "reset") {
      spriteUrl = null;
      spriteFetchStarted = false;
      seekPreviewThumb.style.backgroundImage = "";
      seekPreviewThumb.hidden = true;
      closePopovers();
    }
  });

  renderState();
})();
