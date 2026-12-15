/*
 * Lumex TV: the player screen. A custom HUD over AVPlay (or <video>), with fast remote seeking:
 * Left/Right (or Rewind/Fast-forward) scrub a preview that speeds up while the key is held, and one
 * seek is made when you let go. Number keys jump to 10%..90%.
 */
(function () {
  "use strict";

  var L = (window.Lumex = window.Lumex || {});
  var api = L.api;
  var nav = L.nav;

  /**
   * Audio the TV decodes itself, by the host's codec label (Samsung dropped DTS in 2018 and never
   * supported TrueHD; those play through the host's converted stream instead).
   */
  var TV_AUDIO = /^(aac|ac-3|e-ac-3|mp3|mp2|opus|vorbis|flac|alac|pcm)( atmos)?$/;
  var UP_NEXT_SEC = 25;
  var UP_NEXT_COUNTDOWN = 10;
  var HUD_HIDE_MS = 4500;
  var SCRUB_COMMIT_MS = 700;
  var STATE_REPORT_MS = 5000;
  var SKIP_SEC = 10;

  var $ = function (id) {
    return document.getElementById(id);
  };

  var el = {};
  var s = null; // state of the open movie
  var sessionSeq = 0;
  var unbindKeys = null;
  var hudTimer = null;
  var clockTimer = null;
  var reportTimer = null;

  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var ss = sec % 60;
    var two = function (n) {
      return n < 10 ? "0" + n : String(n);
    };
    return h ? h + ":" + two(m) + ":" + two(ss) : m + ":" + two(ss);
  }

  function clock() {
    var d = new Date();
    var m = d.getMinutes();
    return d.getHours() + ":" + (m < 10 ? "0" + m : m);
  }

  // ---------- Subtitles (WebVTT from the host, drawn in our own layer above the video) ----------

  function parseTime(t) {
    var parts = t.trim().split(":");
    var sec = 0;
    for (var i = 0; i < parts.length; i += 1) sec = sec * 60 + parseFloat(parts[i].replace(",", "."));
    return sec;
  }

  function decodeEntities(text) {
    return text
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  }

  function parseVtt(text) {
    var cues = [];
    text
      .replace(/\r/g, "")
      .split(/\n{2,}/)
      .forEach(function (block) {
        var lines = block.split("\n");
        for (var i = 0; i < lines.length; i += 1) {
          var m = /^\s*([\d:.,]+)\s+-->\s+([\d:.,]+)/.exec(lines[i]);
          if (!m) continue;
          var body = decodeEntities(lines.slice(i + 1).join("\n")).trim();
          if (body) cues.push({ start: parseTime(m[1]), end: parseTime(m[2]), text: body });
          break;
        }
      });
    cues.sort(function (a, b) {
      return a.start - b.start;
    });
    return cues;
  }

  function renderSubtitles(sec) {
    if (!s || !s.cues) {
      if (el.subText.textContent) el.subText.textContent = "";
      el.subText.hidden = true;
      return;
    }
    var lines = [];
    for (var i = 0; i < s.cues.length; i += 1) {
      var c = s.cues[i];
      if (c.start > sec) break;
      if (c.end > sec) lines.push(c.text);
    }
    var text = lines.join("\n");
    if (el.subText.textContent !== text) el.subText.textContent = text;
    el.subText.hidden = !text;
  }

  function loadSubtitle(trackId) {
    if (!s) return;
    s.subtitleId = trackId;
    s.cues = null;
    renderSubtitles(0);
    if (!trackId) return;
    var mine = s;
    api
      .fetchText(api.streamUrl(s.token, "/subs/" + encodeURIComponent(s.movie.id) + "/" + encodeURIComponent(trackId) + ".vtt"))
      .then(function (text) {
        if (s !== mine || s.subtitleId !== trackId) return;
        s.cues = parseVtt(text);
      })
      .catch(function () {
        if (s === mine) L.toast("Subtitles are not available right now.");
      });
  }

  // ---------- Delivery ----------

  function audioCodec(track) {
    return String((track && track.codec) || "").toLowerCase();
  }

  function tvDecodes(track) {
    return TV_AUDIO.test(audioCodec(track));
  }

  /** Picks the audio track: remembered language first, then the default, preferring ones the TV decodes. */
  function pickAudio(info, direct) {
    var tracks = info.audioTracks || [];
    if (!tracks.length) return null;
    var lang = api.pref("audioLang", null);
    var preferred = null;
    var remembered = info.remembered && info.remembered.audioTrackId;
    if (remembered) {
      // Chosen for this movie before, on the TV or on the desktop player.
      preferred = tracks.filter(function (t) {
        return t.id === remembered;
      })[0];
    }
    if (!preferred && lang) {
      preferred = tracks.filter(function (t) {
        return t.language === lang;
      })[0];
    }
    if (!preferred) {
      preferred =
        tracks.filter(function (t) {
          return t.default;
        })[0] || tracks[0];
    }
    if (!direct || tvDecodes(preferred)) return preferred;
    // TrueHD or DTS first? A same-language track the TV decodes keeps the original video untouched.
    var sibling = tracks.filter(function (t) {
      return t.language === preferred.language && tvDecodes(t);
    })[0];
    return sibling || preferred;
  }

  function pickSubtitle(info) {
    var tracks = (info.subtitleTracks || []).filter(function (t) {
      return t.available;
    });
    var r = info.remembered;
    if (r && r.subtitleTrackId === null) return null;
    if (r && r.subtitleTrackId) {
      var exact = tracks.filter(function (t) {
        return t.id === r.subtitleTrackId;
      })[0];
      if (exact) return exact.id;
    }
    var lang = api.pref("subtitleLang", null);
    if (lang === "off") return null;
    if (lang) {
      var match = tracks.filter(function (t) {
        return t.language === lang && !t.forced;
      })[0];
      if (match) return match.id;
    }
    var forced = tracks.filter(function (t) {
      return t.forced;
    })[0];
    return forced ? forced.id : null;
  }

  /** "direct": the original file via the TV's own decoder. "media": MP4 byte ranges. "hls": the host's converted stream. */
  function chooseMode(info, track) {
    var native = L.hasNativePlayer();
    if (native && api.pref("directPlay", true) && (!track || tvDecodes(track))) return "direct";
    if (info.delivery === "original") return "media";
    return "hls";
  }

  function sourceUrl() {
    var id = encodeURIComponent(s.movie.id);
    if (s.mode === "direct") return api.streamUrl(s.token, "/file/" + id);
    if (s.mode === "media") return api.streamUrl(s.token, "/media/" + id);
    var q = s.audio ? "?audio=" + encodeURIComponent(s.audio.id) : "";
    return api.streamUrl(s.token, "/hls/" + id + "/master.m3u8" + q);
  }

  function isUhd() {
    var p = s.info && s.info.playback;
    return Boolean(p && (p.width > 1920 || p.height > 1080));
  }

  // ---------- Opening and recovery ----------

  function start(startSec) {
    var mine = s;
    setStatus("loading");
    el.spinner.hidden = false;
    var url = sourceUrl();
    return s.engine
      .open(url, startSec, { uhd: isUhd(), adaptive: s.mode === "hls" })
      .then(function () {
        if (s !== mine) return;
        s.started = true;
        s.recovered = false;
        el.spinner.hidden = true;
        if (s.mode === "direct" && s.audioPosition > 0) s.engine.selectAudio(s.audioPosition);
        setStatus("playing");
        renderInfo();
      })
      .catch(function (err) {
        if (s !== mine) return;
        handleFailure(err && err.message);
      });
  }

  function handleFailure(message) {
    if (!s) return;
    var at = s.position || s.startSec || 0;
    if (s.mode === "direct" && !s.directFailed) {
      // The TV could not open the original (codec, container or a DTS track): let the host convert it.
      s.directFailed = true;
      s.mode = s.info.delivery === "original" ? "media" : "hls";
      return start(at);
    }
    if (!s.recovered) {
      // A long pause can outlive the stream token. Get a fresh one and pick up where we were.
      s.recovered = true;
      var mine = s;
      return api.streamToken(s.movie.id).then(
        function (t) {
          if (s !== mine) return;
          s.token = t.token;
          start(at);
        },
        function () {
          if (s === mine) showError(message);
        }
      );
    }
    showError(message);
  }

  function showError(message) {
    el.spinner.hidden = true;
    setStatus("error", message);
    el.errorText.textContent = "This movie could not be played." + (message ? " (" + message + ")" : "");
    el.error.hidden = false;
    showHud(true);
    nav.focus($("errRetry"));
  }

  // ---------- HUD ----------

  function showHud(keep) {
    el.player.classList.add("hud-visible");
    el.clock.textContent = clock();
    clearTimeout(hudTimer);
    if (!keep) hudTimer = setTimeout(hideHud, HUD_HIDE_MS);
  }

  function hideHud() {
    if (!s || s.paused || s.scrub || !el.upNext.hidden || !el.menu.hidden || !el.error.hidden || !el.infoPanel.hidden) {
      clearTimeout(hudTimer);
      hudTimer = setTimeout(hideHud, HUD_HIDE_MS);
      return;
    }
    el.player.classList.remove("hud-visible");
  }

  function hudVisible() {
    return el.player.classList.contains("hud-visible");
  }

  function drawTimeline(sec) {
    if (!s) return;
    var dur = s.duration || s.engine.duration() || s.movie.durationSec || 0;
    s.duration = dur;
    var shown = s.scrub ? s.scrub.target : sec;
    var pct = dur > 0 ? Math.min(100, (shown / dur) * 100) : 0;
    el.fill.style.width = pct + "%";
    el.thumb.style.left = pct + "%";
    el.timeNow.textContent = fmt(shown);
    el.timeLeft.textContent = dur > 0 ? "-" + fmt(dur - shown) : "";
    if (s.scrub) {
      var delta = s.scrub.target - s.scrub.from;
      el.bubble.textContent = fmt(s.scrub.target) + "  " + (delta >= 0 ? "+" : "-") + fmt(Math.abs(delta));
      el.bubble.hidden = false;
    } else {
      el.bubble.hidden = true;
    }
  }

  function setPlayIcon() {
    el.playBtn.classList.toggle("is-paused", Boolean(s && s.paused));
    el.playBtn.setAttribute("aria-label", s && s.paused ? "Play" : "Pause");
  }

  // ---------- Seeking ----------

  function scrubBy(direction, big) {
    if (!s || !s.started) return;
    var now = Date.now();
    if (!s.scrub) {
      s.scrub = { from: s.position, target: s.position, count: 0, at: 0 };
    }
    var sc = s.scrub;
    sc.count = now - sc.at > 450 ? 1 : sc.count + 1;
    sc.at = now;
    var step = big ? 30 : sc.count <= 3 ? SKIP_SEC : sc.count <= 10 ? 30 : sc.count <= 20 ? 60 : 180;
    var dur = s.duration || 0;
    sc.target = Math.max(0, sc.target + direction * step);
    if (dur > 0) sc.target = Math.min(sc.target, Math.max(0, dur - 3));
    showHud();
    drawTimeline(s.position);
    clearTimeout(sc.timer);
    sc.timer = setTimeout(commitScrub, SCRUB_COMMIT_MS);
  }

  function commitScrub() {
    if (!s || !s.scrub) return;
    var target = s.scrub.target;
    clearTimeout(s.scrub.timer);
    s.scrub = null;
    seekTo(target);
  }

  function seekTo(sec) {
    if (!s || !s.started) return;
    var mine = s;
    s.position = sec;
    el.spinner.hidden = false;
    drawTimeline(sec);
    s.engine.seek(sec).then(function () {
      if (s !== mine) return;
      el.spinner.hidden = true;
      reportState();
    });
  }

  function jumpToFraction(fraction) {
    if (!s || !(s.duration > 0)) return;
    if (s.scrub) {
      clearTimeout(s.scrub.timer);
      s.scrub = null;
    }
    showHud();
    seekTo(s.duration * fraction);
  }

  function togglePause() {
    if (!s || !s.started) return;
    if (s.paused) s.engine.play();
    else s.engine.pause();
    showHud();
  }

  // ---------- Track menus ----------

  function openMenu(kind) {
    if (!s || !s.info) return;
    var items = [];
    if (kind === "audio") {
      (s.info.audioTracks || []).forEach(function (t, i) {
        var note = s.mode === "direct" && !tvDecodes(t) ? "Converted by Lumex" : "";
        items.push({ label: t.label, note: note, on: s.audio && s.audio.id === t.id, pick: function () { switchAudio(t, i); } });
      });
    } else {
      items.push({ label: "Off", on: !s.subtitleId, pick: function () { switchSubtitle(null); } });
      (s.info.subtitleTracks || []).forEach(function (t) {
        items.push({
          label: t.label + (t.forced ? " (forced)" : ""),
          note: t.available ? "" : "Image subtitles, not available",
          disabled: !t.available,
          on: s.subtitleId === t.id,
          pick: function () { switchSubtitle(t); },
        });
      });
    }
    el.menu.innerHTML = "";
    var head = document.createElement("h3");
    head.textContent = kind === "audio" ? "Audio" : "Subtitles";
    el.menu.appendChild(head);
    var list = document.createElement("div");
    list.className = "menu-list";
    list.setAttribute("data-scroll-y", "120");
    var focusEl = null;
    items.forEach(function (item) {
      var b = document.createElement("button");
      b.className = "menu-item" + (item.on ? " is-on" : "");
      b.setAttribute("data-focus", "");
      b.tabIndex = -1;
      if (item.disabled) b.disabled = true;
      var label = document.createElement("span");
      label.textContent = item.label;
      b.appendChild(label);
      if (item.note) {
        var note = document.createElement("small");
        note.textContent = item.note;
        b.appendChild(note);
      }
      b.addEventListener("click", function () {
        closeMenu();
        item.pick();
      });
      list.appendChild(b);
      if (item.on || !focusEl) focusEl = item.on ? b : focusEl || b;
    });
    el.menu.appendChild(list);
    el.menu.hidden = false;
    s.menuReturn = kind === "audio" ? el.audioBtn : el.subsBtn;
    nav.setScope(el.menu);
    showHud(true);
    nav.focus(focusEl);
  }

  function closeMenu() {
    if (el.menu.hidden) return false;
    el.menu.hidden = true;
    nav.setScope(el.player);
    nav.focus((s && s.menuReturn) || el.playBtn);
    showHud();
    return true;
  }

  function switchAudio(track, position, fromRemote) {
    if (!s || (s.audio && s.audio.id === track.id)) return;
    api.setPref("audioLang", track.language || null);
    if (!fromRemote) api.saveTracks(s.movie.id, { audioTrackId: track.id }).catch(function () {});
    s.audio = track;
    s.audioPosition = position;
    if (s.mode === "direct" && tvDecodes(track) && s.engine.selectAudio(position)) {
      renderInfo();
      reportState();
      return;
    }
    // The TV cannot decode this track (or the stream is converted): reload at the same spot.
    var at = s.position;
    if (s.mode === "direct" && !tvDecodes(track)) s.mode = s.info.delivery === "original" ? "media" : "hls";
    start(at);
  }

  function switchSubtitle(track) {
    api.setPref("subtitleLang", track ? track.language || null : "off");
    if (s) api.saveTracks(s.movie.id, { subtitleTrackId: track ? track.id : null }).catch(function () {});
    loadSubtitle(track ? track.id : null);
    reportState();
  }

  // ---------- Info panel ----------

  function renderInfo() {
    if (!s || !s.info) return;
    var p = s.info.playback || {};
    var rows = [];
    var modeLabel =
      s.mode === "direct"
        ? "Direct play: the original file, decoded by the TV"
        : s.mode === "media"
        ? "Direct play (MP4)"
        : p.mode === "transcoded"
        ? "Converted by Lumex (video re-encoded)"
        : "Repackaged by Lumex (original video)";
    rows.push(["Playback", modeLabel]);
    if (s.mode === "hls" && p.reason) rows.push(["Why", p.reason]);
    var video = [p.videoCodec, p.width && p.height ? p.width + "×" + p.height : "", p.hdr || ""].filter(Boolean).join(" · ");
    if (video) rows.push(["Video", video]);
    if (s.audio) rows.push(["Audio", s.audio.label + (s.mode === "hls" && s.audio.delivered && s.audio.delivered !== "copy" ? " → " + s.audio.delivered.toUpperCase() : "")]);
    if (p.container) rows.push(["Container", p.container]);
    if (p.bitrateKbps) rows.push(["Bitrate", (p.bitrateKbps / 1000).toFixed(1) + " Mbps"]);
    rows.push(["Player", L.hasNativePlayer() ? "Samsung AVPlay" : "HTML5 video"]);
    el.infoBody.innerHTML = "";
    rows.forEach(function (r) {
      var dt = document.createElement("dt");
      dt.textContent = r[0];
      var dd = document.createElement("dd");
      dd.textContent = r[1];
      el.infoBody.appendChild(dt);
      el.infoBody.appendChild(dd);
    });
  }

  function toggleInfo() {
    el.infoPanel.hidden = !el.infoPanel.hidden;
    showHud(!el.infoPanel.hidden);
  }

  // ---------- State reports (resume position, phone remote) ----------

  function setStatus(status, error) {
    if (!s) return;
    s.status = status;
    s.error = error;
    reportState();
  }

  function reportState() {
    if (!s) return;
    var body = {
      sessionSeq: s.seq,
      movieId: s.movie.id,
      status: s.status,
      positionSec: Math.max(0, s.position || 0),
      volume: 1,
      muted: false,
    };
    if (s.duration > 0) body.durationSec = s.duration;
    if (s.error) body.error = String(s.error).slice(0, 200);
    if (s.audio) body.audioTrackId = s.audio.id;
    body.subtitleTrackId = s.subtitleId || null;
    api.reportState(body).catch(function () {});
  }

  // ---------- Up next (TV episodes) ----------

  function showUpNext() {
    if (!s || !s.next || s.upNext) return;
    var next = s.next;
    s.upNext = { left: UP_NEXT_COUNTDOWN, cancelled: false };
    el.upNextTitle.textContent = next.episode
      ? "S" + next.episode.season + " E" + next.episode.episode + (next.episode.title ? " · " + next.episode.title : "")
      : next.title;
    el.upNextCount.textContent = "";
    el.upNext.hidden = false;
    s.upNextReturn = nav.current();
    nav.focus(el.upNextPlay);
  }

  function cancelUpNext() {
    if (!s || !s.upNext || el.upNext.hidden) return false;
    s.upNext.cancelled = true;
    el.upNext.hidden = true;
    clearInterval(s.upNext.timer);
    nav.focus(s.upNextReturn && document.body.contains(s.upNextReturn) ? s.upNextReturn : el.seek);
    return true;
  }

  function playNext() {
    if (!s || !s.next) return;
    var next = s.next;
    var onExit = s.onExit;
    var resolveNext = s.resolveNext;
    s.status = "ended";
    s.position = s.duration || s.position;
    reportState();
    close(true);
    open(next, 0, onExit, resolveNext);
  }

  /** The movie ended: count down to the next episode unless it was cancelled. */
  function endWithUpNext() {
    if (!s.upNext) showUpNext();
    if (s.upNext.cancelled) return false;
    var u = s.upNext;
    u.ended = true;
    el.upNextCount.textContent = "Starts in " + u.left;
    u.timer = setInterval(function () {
      u.left -= 1;
      if (!s || s.upNext !== u || u.cancelled) return clearInterval(u.timer);
      el.upNextCount.textContent = "Starts in " + u.left;
      if (u.left <= 0) {
        clearInterval(u.timer);
        playNext();
      }
    }, 1000);
    return true;
  }

  // ---------- Keys ----------

  function onKey(name) {
    if (!s) return false;
    if (!el.error.hidden) {
      if (name === "back") {
        close();
        return true;
      }
      return false;
    }
    if (!el.menu.hidden) {
      if (name === "back") return closeMenu();
      return false;
    }
    if (!el.upNext.hidden) {
      if (name === "back") {
        if (s.upNext && s.upNext.ended) {
          close();
          return true;
        }
        return cancelUpNext();
      }
      if (name === "left" || name === "right" || name === "enter") return false;
    }
    if (/^digit/.test(name)) {
      var n = Number(name.slice(5));
      jumpToFraction(n / 10);
      return true;
    }
    var focused = nav.current();
    var onSeekBar = focused === el.seek || !hudVisible();
    switch (name) {
      case "back":
        if (!el.infoPanel.hidden) {
          toggleInfo();
          return true;
        }
        if (s.scrub) {
          clearTimeout(s.scrub.timer);
          s.scrub = null;
          drawTimeline(s.position);
          return true;
        }
        if (hudVisible() && !s.paused) {
          el.player.classList.remove("hud-visible");
          return true;
        }
        close();
        return true;
      case "left":
      case "right":
        if (onSeekBar) {
          if (!hudVisible()) nav.focus(el.seek);
          scrubBy(name === "left" ? -1 : 1, false);
          return true;
        }
        showHud();
        return false;
      case "rewind":
      case "forward":
        nav.focus(el.seek);
        scrubBy(name === "rewind" ? -1 : 1, true);
        return true;
      case "enter":
        if (s.scrub) {
          commitScrub();
          return true;
        }
        if (!hudVisible()) {
          togglePause();
          nav.focus(el.seek);
          return true;
        }
        if (focused === el.seek) {
          togglePause();
          return true;
        }
        showHud();
        return false;
      case "up":
      case "down":
        if (!hudVisible()) {
          showHud();
          nav.focus(name === "down" ? el.playBtn : el.seek);
          return true;
        }
        showHud();
        return false;
      case "playpause":
        togglePause();
        return true;
      case "play":
        if (s.paused) togglePause();
        return true;
      case "pause":
        if (!s.paused) togglePause();
        return true;
      case "stop":
        close();
        return true;
      case "info":
        toggleInfo();
        return true;
      case "red":
        openMenu("audio");
        return true;
      case "green":
        openMenu("subtitles");
        return true;
    }
    return false;
  }

  // ---------- Remote commands (Lumex phone remote) ----------

  function command(cmd) {
    if (!s) return;
    switch (cmd.type) {
      case "pause":
        if (!s.paused) togglePause();
        break;
      case "resume":
        if (s.paused) togglePause();
        break;
      case "seek":
        showHud();
        seekTo(Number(cmd.positionSec) || 0);
        break;
      case "stop":
        close();
        break;
      case "audio":
        (s.info.audioTracks || []).forEach(function (t, i) {
          if (t.id === cmd.trackId) switchAudio(t, i, true);
        });
        break;
      case "subtitle":
        loadSubtitle(cmd.trackId || null);
        reportState();
        break;
    }
  }

  // ---------- Open / close ----------

  var listener = {
    time: function (sec) {
      if (!s) return;
      if (!s.started) return;
      s.position = sec;
      if (hudVisible()) drawTimeline(sec);
      renderSubtitles(sec);
      if (s.next && !s.upNext && s.duration > 300 && s.duration - sec <= UP_NEXT_SEC && sec > 60) showUpNext();
    },
    buffering: function (on) {
      if (!s) return;
      el.spinner.hidden = !on;
      if (s.started) setStatus(on ? "buffering" : s.paused ? "paused" : "playing");
    },
    playing: function () {
      if (!s) return;
      s.paused = false;
      setPlayIcon();
      if (s.started) setStatus("playing");
    },
    paused: function () {
      if (!s) return;
      s.paused = true;
      setPlayIcon();
      setStatus("paused");
      showHud(true);
    },
    ended: function () {
      if (!s) return;
      s.position = s.duration || s.position;
      setStatus("ended");
      if (s.next && endWithUpNext()) return;
      close();
    },
    error: function (message) {
      if (!s) return;
      handleFailure(message);
    },
  };

  /** resolveNext(movie) returns the episode after this one, or null. */
  function open(movie, startSec, onExit, resolveNext) {
    if (s) close(true);
    // Increases across app launches too, so the host never drops this session's reports as stale.
    sessionSeq = Math.max(sessionSeq + 1, Date.now());
    s = {
      movie: movie,
      seq: sessionSeq,
      startSec: startSec || 0,
      position: startSec || 0,
      duration: movie.durationSec || 0,
      onExit: onExit,
      resolveNext: resolveNext,
      next: resolveNext ? resolveNext(movie) : null,
      status: "loading",
      paused: false,
      engine: L.createEngine(listener),
    };
    var mine = s;
    el.title.textContent = movie.title + (movie.year ? " (" + movie.year + ")" : "");
    el.error.hidden = true;
    el.menu.hidden = true;
    el.infoPanel.hidden = true;
    el.subText.hidden = true;
    el.upNext.hidden = true;
    el.spinner.hidden = false;
    document.body.classList.add("is-playing");
    L.showScreen("player");
    nav.setScope(el.player);
    unbindKeys = nav.onKey(onKey);
    showHud();
    nav.focus(el.seek);
    drawTimeline(s.position);
    setPlayIcon();
    clockTimer = setInterval(function () {
      el.clock.textContent = clock();
    }, 15000);
    reportTimer = setInterval(function () {
      if (s && s.status === "playing") reportState();
    }, STATE_REPORT_MS);

    Promise.all([api.movie(movie.id), api.streamToken(movie.id)])
      .then(function (out) {
        if (s !== mine) return;
        s.info = out[0];
        s.token = out[1].token;
        var directPossible = L.hasNativePlayer() && api.pref("directPlay", true);
        s.audio = pickAudio(s.info, directPossible);
        s.audioPosition = Math.max(0, (s.info.audioTracks || []).indexOf(s.audio));
        s.mode = chooseMode(s.info, s.audio);
        loadSubtitle(pickSubtitle(s.info));
        return start(s.startSec);
      })
      .catch(function (err) {
        if (s === mine) showError(err && err.code);
      });
  }

  function close(silent) {
    if (!s) return;
    var done = s;
    if (done.scrub) clearTimeout(done.scrub.timer);
    if (done.upNext) clearInterval(done.upNext.timer);
    el.upNext.hidden = true;
    if (done.status !== "ended" && done.started) {
      done.status = "paused";
      reportState();
    }
    var at = done.position;
    s = null;
    clearInterval(clockTimer);
    clearInterval(reportTimer);
    clearTimeout(hudTimer);
    if (unbindKeys) unbindKeys();
    unbindKeys = null;
    done.engine.destroy();
    document.body.classList.remove("is-playing");
    el.player.classList.remove("hud-visible");
    api
      .reportState({ sessionSeq: done.seq, movieId: done.movie.id, status: "idle", positionSec: 0, volume: 1, muted: false })
      .catch(function () {});
    if (!silent && done.onExit) done.onExit(at, done.status === "ended");
  }

  function onVisibility() {
    if (!s || !s.started) return;
    if (document.hidden) {
      s.engine.suspend();
      s.wasPaused = s.paused;
      s.status = "paused";
      reportState();
    } else if (!s.engine.restore()) {
      start(s.position);
    } else {
      setStatus(s.paused ? "paused" : "playing");
    }
  }

  function init() {
    el.player = $("player");
    el.spinner = $("spinner");
    el.subText = $("subText");
    el.title = $("hudTitle");
    el.clock = $("hudClock");
    el.seek = $("seekBar");
    el.fill = $("seekFill");
    el.thumb = $("seekThumb");
    el.bubble = $("seekBubble");
    el.timeNow = $("timeNow");
    el.timeLeft = $("timeLeft");
    el.playBtn = $("hudPlay");
    el.audioBtn = $("hudAudio");
    el.subsBtn = $("hudSubs");
    el.menu = $("hudMenu");
    el.infoPanel = $("infoPanel");
    el.infoBody = $("infoBody");
    el.error = $("playerError");
    el.upNext = $("upNext");
    el.upNextTitle = $("upNextTitle");
    el.upNextCount = $("upNextCount");
    el.upNextPlay = $("upNextPlay");
    el.upNextPlay.addEventListener("click", playNext);
    $("upNextCancel").addEventListener("click", cancelUpNext);
    el.errorText = $("playerErrorText");

    el.playBtn.addEventListener("click", togglePause);
    $("hudBack").addEventListener("click", function () {
      if (s) seekTo(Math.max(0, s.position - SKIP_SEC));
      showHud();
    });
    $("hudForward").addEventListener("click", function () {
      if (s) seekTo(s.position + SKIP_SEC);
      showHud();
    });
    el.audioBtn.addEventListener("click", function () {
      openMenu("audio");
    });
    el.subsBtn.addEventListener("click", function () {
      openMenu("subtitles");
    });
    $("hudInfo").addEventListener("click", toggleInfo);
    $("errRetry").addEventListener("click", function () {
      if (!s) return;
      el.error.hidden = true;
      s.recovered = false;
      s.directFailed = true;
      if (s.mode === "direct") s.mode = s.info && s.info.delivery === "original" ? "media" : "hls";
      start(s.position);
      nav.focus(el.seek);
    });
    $("errBack").addEventListener("click", function () {
      close();
    });
    document.addEventListener("visibilitychange", onVisibility);
  }

  L.player = {
    init: init,
    open: open,
    close: close,
    command: command,
    get movieId() {
      return s ? s.movie.id : null;
    },
    parseVtt: parseVtt,
    fmt: fmt,
  };
})();
