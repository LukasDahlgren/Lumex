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
  /** Mirrors app/src/main/resume-position.ts: ignore barely-started points and rewind 10 s on resume. */
  var MIN_RESUME_SEC = 5;
  var RESUME_REWIND_SEC = 10;
  /** Seeks that finish sooner than this never show the spinner (direct play often takes <200ms). */
  var SEEK_SPINNER_DELAY_MS = 300;
  /** If playback is expected to advance and time stops moving for this long, show the spinner. */
  var STALL_TIMEOUT_MS = 1500;
  /** While a seek is in flight, engine times further than this from the target are stale. */
  var SEEK_SETTLE_SEC = 1.5;
  /** Ignore pre-seek 0 ticks right after open() for up to this long while the initial seek settles. */
  var START_SEEK_GRACE_MS = 3000;
  /** Subtitle extraction or Drive reads can take longer than regular API calls. */
  var SUBTITLE_TIMEOUT_MS = 20000;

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
  var stallTimer = null;
  var seekSeq = 0;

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

  /**
   * Mirrors createResumeAnchor() in app/src/main/resume-position.ts: keeps the 10 s resume rewind
   * from compounding if the viewer pauses or backs out before reaching the saved point.
   */
  function createResumeAnchor(startSec, resumePoint) {
    var anchored = resumePoint > 0 && startSec < resumePoint && resumePoint - startSec <= RESUME_REWIND_SEC + 0.5;
    var settled = false;
    return {
      startPosition: anchored ? resumePoint : startSec,
      persist: function (positionSec, ended) {
        if (!anchored || ended) return positionSec;
        if (positionSec >= resumePoint || (settled && positionSec < startSec - 2)) {
          anchored = false;
          return positionSec;
        }
        if (positionSec >= startSec - 2) settled = true;
        return resumePoint;
      },
    };
  }

  function resumeStart(resumeSec) {
    return resumeSec > MIN_RESUME_SEC ? Math.max(0, resumeSec - RESUME_REWIND_SEC) : 0;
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

  /**
   * Finds the cues showing at a time without rescanning from cue 0 on every time update. Cues are sorted
   * by start; maxEnd[i] is the latest end among cues 0..i, so it never decreases. Every cue showing at
   * `sec` lies in [lo, hi): lo = first index with maxEnd > sec, hi = first index with start > sec. Both
   * only move forward while playback does; a jump back or a long jump forward binary-searches them.
   */
  function cueCursor(cues) {
    var n = cues.length;
    var maxEnd = [];
    var running = -Infinity;
    for (var k = 0; k < n; k += 1) {
      running = Math.max(running, cues[k].end);
      maxEnd.push(running);
    }
    var lo = 0;
    var hi = 0;
    var last = -Infinity;

    function firstAbove(values, sec, get) {
      var a = 0;
      var b = n;
      while (a < b) {
        var mid = (a + b) >> 1;
        if (get(values, mid) > sec) b = mid;
        else a = mid + 1;
      }
      return a;
    }
    function byMaxEnd(values, i) {
      return values[i];
    }
    function byStart(values, i) {
      return values[i].start;
    }

    function collect(sec) {
      if (sec < last || sec - last > 30) {
        lo = firstAbove(maxEnd, sec, byMaxEnd);
        hi = firstAbove(cues, sec, byStart);
      } else {
        while (lo < n && maxEnd[lo] <= sec) lo += 1;
        while (hi < n && cues[hi].start <= sec) hi += 1;
      }
      last = sec;
      var active = [];
      for (var i = lo; i < hi; i += 1) if (cues[i].end > sec) active.push(cues[i]);
      return active;
    }

    return {
      lookup: function (sec) {
        return collect(sec).map(function (c) { return c.text; });
      },
      lookupCues: collect,
    };
  }

  function canShowSubtitle(track, mode) {
    var m = mode || (s && s.mode);
    return track.available || track.pgsOverlay || (track.burnIn && m === "live");
  }

  function fetchPage(sub, page) {
    var entry = sub.pages[page];
    if (entry && (!entry.retryAt || Date.now() < entry.retryAt)) return entry;
    entry = sub.pages[page] = {};
    var ext = sub.kind === "pgs" ? ".pgs" : ".vtt";
    var path = "/subs/" + encodeURIComponent(s.movie.id) + "/" + encodeURIComponent(sub.id) + ext;
    if (sub.seconds) path += "?page=" + page;
    api.fetchText(api.streamUrl(s.token, path), SUBTITLE_TIMEOUT_MS).then(function (text) {
      if (!s || s.textSub !== sub || sub.pages[page] !== entry) return;
      var cues;
      if (sub.kind === "pgs") {
        var data = JSON.parse(text);
        cues = data && Array.isArray(data.cues) ? data.cues : [];
      } else {
        cues = parseVtt(text);
        if (!sub.seconds && !cues.length) throw new Error("empty");
      }
      entry.cursor = cueCursor(cues);
      if (s.started) renderSubtitles(s.position);
    }).catch(function () {
      if (!s || s.textSub !== sub || sub.pages[page] !== entry) return;
      entry.retryAt = Date.now() + 2000;
      if (!sub.warned) L.toast("Could not load subtitles. Retrying…");
      sub.warned = true;
    });
    return entry;
  }

  function clearImageSubtitles() {
    if (s) s.lastImageKey = "";
    if (!el.subImage) return;
    if (!el.subImage.hidden || el.subImage.children.length) {
      el.subImage.innerHTML = "";
      el.subImage.hidden = true;
    }
  }

  function renderSubtitles(sec) {
    var sub = s && s.textSub;
    var text = "";
    var activeCues = null;
    if (sub) {
      var page = sub.seconds ? Math.floor(sec / sub.seconds) : 0;
      if (page !== sub.page) {
        sub.page = page;
        Object.keys(sub.pages).forEach(function (key) {
          if (Math.abs(Number(key) - page) > 1) delete sub.pages[key];
        });
      }
      var entry = fetchPage(sub, page);
      if (entry.cursor) activeCues = entry.cursor.lookupCues(sec);
      // Fetch the next page as soon as this one is current: Drive reads on the host can take
      // tens of seconds, so waiting until near the page end makes its first lines arrive late.
      if (sub.seconds && (!s.duration || (page + 1) * sub.seconds < s.duration)) fetchPage(sub, page + 1);
    }
    if (sub && sub.kind === "pgs") {
      if (el.subText.textContent) el.subText.textContent = "";
      el.subText.hidden = true;
      var key = "";
      if (activeCues && activeCues.length) {
        key = activeCues.map(function (c) { return c.start + "-" + c.end; }).join("|");
      }
      if (key !== s.lastImageKey) {
        s.lastImageKey = key;
        if (el.subImage) {
          el.subImage.innerHTML = "";
          if (activeCues && activeCues.length) {
            activeCues.forEach(function (cue) {
              var cw = cue.cw || 1920;
              var ch = cue.ch || 1080;
              (cue.items || []).forEach(function (item) {
                var img = document.createElement("img");
                img.alt = "";
                img.src = item.src;
                img.style.left = ((item.x / cw) * 100).toFixed(4) + "%";
                img.style.top = ((item.y / ch) * 100).toFixed(4) + "%";
                img.style.width = ((item.w / cw) * 100).toFixed(4) + "%";
                img.style.height = ((item.h / ch) * 100).toFixed(4) + "%";
                el.subImage.appendChild(img);
              });
            });
            el.subImage.hidden = !el.subImage.children.length;
          } else {
            el.subImage.hidden = true;
          }
        }
      }
      return;
    }
    clearImageSubtitles();
    if (activeCues && activeCues.length) {
      text = activeCues.map(function (c) { return c.text; }).join("\n");
    }
    if (el.subText.textContent !== text) el.subText.textContent = text;
    el.subText.hidden = !text;
  }

  function loadSubtitle(trackId) {
    if (!s || !s.info) return;
    var track = (s.info.subtitleTracks || []).filter(function (t) { return t.id === trackId; })[0];
    if (trackId && (!track || !canShowSubtitle(track))) return;
    var previous = s.burnId;
    var overlay = track && (track.available || track.pgsOverlay);
    s.pendingSubtitleId = null;
    s.subtitleId = trackId;
    s.burnId = track && !overlay && track.burnIn ? track.id : null;
    s.textSub = track && overlay
      ? { id: track.id, kind: track.available ? "text" : "pgs", seconds: track.pageSeconds || (track.pgsOverlay ? 30 : 0), pages: {} }
      : null;
    s.lastImageKey = "";
    renderSubtitles(s.position);
    if (s.started && previous !== s.burnId) start(s.position);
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

  function pickSubtitle(info, mode) {
    var tracks = (info.subtitleTracks || []).filter(function (t) {
      return canShowSubtitle(t, mode);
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
        return t.language === lang && !t.forced && t.available;
      })[0] || tracks.filter(function (t) {
        return t.language === lang && !t.forced && t.pgsOverlay;
      })[0];
      if (match) return match.id;
    }
    var forced = tracks.filter(function (t) {
      return t.forced;
    })[0];
    return forced ? forced.id : null;
  }

  /** "direct": the original file via the TV's own decoder. "media": MP4 byte ranges. "live": continuous MPEG-TS. "hls": segmented fallback. */
  function chooseMode(info, track) {
    // Over the chosen quality (the host's TV Sharing cap on Auto), only the converted stream keeps the bitrate down.
    if (isCapped(info)) return L.hasNativePlayer() ? "live" : "hls";
    var native = L.hasNativePlayer();
    if (native && api.pref("directPlay", true) && (!track || tvDecodes(track))) return "direct";
    if (info.delivery === "original") return "media";
    return native ? "live" : "hls";
  }

  /** The stream URL for a mode. The movie page prepares the same URL, so Play can claim that stream. */
  function buildUrl(token, movieId, mode, info, audio, startSec, burnId) {
    var id = encodeURIComponent(movieId);
    var quality = info.quality && info.quality !== "auto" ? "quality=" + encodeURIComponent(info.quality) : "";
    if (mode === "media") return api.streamUrl(token, "/media/" + id);
    if (mode === "direct") return api.streamUrl(token, "/file/" + id + (quality ? "?" + quality : ""));
    var params = [];
    if (audio) params.push("audio=" + encodeURIComponent(audio.id));
    if (mode === "live") {
      params.push("start=" + Math.max(0, startSec).toFixed(3));
      if (burnId) params.push("subtitle=" + encodeURIComponent(burnId));
    }
    if (quality) params.push(quality);
    return api.streamUrl(token, (mode === "live" ? "/live/" + id + ".ts" : "/hls/" + id + "/master.m3u8") +
      (params.length ? "?" + params.join("&") : ""));
  }

  function sourceUrl() {
    return buildUrl(s.token, s.movie.id, s.mode, s.info, s.audio, s.offset, s.burnId);
  }

  function isCapped(info) {
    return Boolean(info && info.delivery === "hls" && info.playback && (info.playback.capped || info.playback.mode === "transcoded"));
  }

  function isUhd() {
    var p = s.info && s.info.playback;
    return Boolean(p && (p.width > 1920 || p.height > 1080));
  }

  // ---------- Opening and recovery ----------

  function updateSpinner() {
    if (!s || !el.error.hidden) {
      el.spinner.hidden = true;
      return;
    }
    var show = s.loading || s.seekSpinner || (!s.paused && (s.buffering || s.awaitingPlayback || s.stalled));
    el.spinner.hidden = !show;
  }

  function resolveLiveStart(url, startSec) {
    if (typeof api.headHeader !== "function") return Promise.resolve(startSec);
    return api.headHeader(url, "X-Lumex-Start-Sec", 3000).then(
      function (raw) {
        if (raw === null || raw === undefined || raw === "") return startSec;
        var parsed = Number(raw);
        if (typeof parsed === "number" && isFinite(parsed) && parsed >= 0 && parsed <= startSec + 10) {
          return parsed;
        }
        return startSec;
      },
      function () {
        return startSec;
      }
    );
  }

  function start(startSec) {
    var mine = s;
    if (s.upNext && s.upNext.ended) cancelUpNext();
    endSeek();
    setStatus("loading");
    s.loading = true;
    s.buffering = false;
    s.stalled = false;
    s.lastTimeSec = null;
    s.lastAdvanceAt = Date.now();
    var attempt = (s.attempt = (s.attempt || 0) + 1);
    var keepPaused = s.paused;
    s.awaitingPlayback = !keepPaused;
    updateSpinner();
    s.started = false;
    s.offset = s.mode === "live" ? Math.max(0, startSec) : 0;
    s.startSeekTarget = s.mode !== "live" && startSec > 1 ? startSec : 0;
    s.startSeekUntil = s.startSeekTarget ? Date.now() + START_SEEK_GRACE_MS : 0;
    var url = sourceUrl();

    function openStream(streamUrl) {
      return s.engine
        .open(streamUrl, s.mode === "live" ? 0 : startSec, { uhd: isUhd(), adaptive: s.mode === "hls" })
        .then(function () {
          if (s !== mine || s.attempt !== attempt) return;
          s.started = true;
          s.loading = false;
          s.lastAdvanceAt = Date.now();
          if (!s.pendingSubtitleId) renderSubtitles(s.position);
          s.recovered = false;
          if (s.mode === "direct" && s.audioPosition > 0) s.engine.selectAudio(s.audioPosition);
          if (keepPaused) {
            s.awaitingPlayback = false;
            s.engine.pause();
          } else {
            setStatus("playing");
          }
          updateSpinner();
          renderInfo();
        })
        .catch(function (err) {
          if (s !== mine || s.attempt !== attempt) return;
          handleFailure(err && err.message);
        });
    }

    if (s.mode === "live" && startSec > 0 && !isCapped(s.info)) {
      return resolveLiveStart(url, startSec).then(function (snapped) {
        if (s !== mine || s.attempt !== attempt) return;
        s.offset = snapped;
        s.position = snapped;
        if (hudVisible()) drawTimeline(s.position);
        return openStream(url);
      });
    }
    return openStream(url);
  }

  function handleFailure(message) {
    if (!s) return;
    var at = s.position;
    if (s.mode === "live") {
      if (s.burnId) {
        s.burnId = s.subtitleId = null;
        L.toast("Image subtitles failed. Continuing without subtitles.");
        return start(at);
      }
      // Older hosts and some AVPlay versions may reject chunked MPEG-TS.
      s.mode = "hls";
      return start(at);
    }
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
          if (s.textSub) {
            s.textSub.pages = {};
            s.textSub.page = undefined;
          }
          start(at);
        },
        function (err) {
          if (s === mine) showError(hostGone(err) ? "offline" : message);
        }
      );
    }
    showError(message);
  }

  /** True when the host did not answer at all (TV access off, computer asleep, network down). */
  function hostGone(err) {
    if (!err) return false;
    return err.code === "network" || err.code === "timeout" || err.status === 502 || err.status === 503 || err.status === 504;
  }

  function showError(message) {
    if (s) {
      if (s.upNext && !el.upNext.hidden) cancelUpNext();
      s.loading = false;
      s.buffering = false;
      s.awaitingPlayback = false;
      s.stalled = false;
      endSeek();
    }
    setStatus("error", message);
    el.errorText.textContent =
      message === "offline"
        ? "Lumex isn't answering. Check that TV access is on, then try again."
        : "This movie could not be played." + (message ? " (" + message + ")" : "");
    el.error.hidden = false;
    updateSpinner();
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

  /** Hides the HUD unless something keeps it up. Whatever ends that condition calls restartHudTimer(). */
  function hideHud() {
    hudTimer = null;
    if (!s || s.paused || s.scrub || !el.upNext.hidden || !el.menu.hidden || !el.error.hidden || !el.infoPanel.hidden) return;
    el.player.classList.remove("hud-visible");
  }

  /** A condition that kept the HUD up has ended: hide it HUD_HIDE_MS from now, if it is showing. */
  function restartHudTimer() {
    if (!s || !hudVisible()) return;
    clearTimeout(hudTimer);
    hudTimer = setTimeout(hideHud, HUD_HIDE_MS);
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

  /**
   * Moves the scrub preview; one seek commits after SCRUB_COMMIT_MS without another step.
   * Held keys speed up (10s, 30s, 60s, 180s); `fixed` keeps every step at SKIP_SEC, for the
   * on-screen skip buttons, where each press should mean exactly 10s.
   */
  function scrubBy(direction, big, fixed) {
    if (!s || !s.started) return;
    var now = Date.now();
    if (!s.scrub) {
      if (s.engine.beginScrub) s.engine.beginScrub();
      s.scrub = { from: s.position, target: s.position, count: 0, at: 0 };
    }
    var sc = s.scrub;
    sc.count = now - sc.at > 450 ? 1 : sc.count + 1;
    sc.at = now;
    var step = fixed ? SKIP_SEC : big ? 30 : sc.count <= 3 ? SKIP_SEC : sc.count <= 10 ? 30 : sc.count <= 20 ? 60 : 180;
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
    restartHudTimer();
    seekTo(target);
  }

  function seekTo(sec) {
    if (!s || !s.started) return;
    var mine = s;
    endSeek();
    s.startSeekTarget = 0;
    s.startSeekUntil = 0;
    if (s.mode === "live") {
      s.position = Math.max(0, sec);
      drawTimeline(s.position);
      return start(s.position);
    }
    var id = (seekSeq += 1);
    s.seekId = id;
    // listener.time ignores the engine's pre-seek times until the seek lands near here.
    s.seeking = { target: sec };
    s.position = sec;
    s.stalled = false;
    s.lastTimeSec = null;
    s.lastAdvanceAt = Date.now();
    s.seekSpinnerTimer = setTimeout(function () {
      if (s === mine && s.seekId === id) {
        s.seekSpinner = true;
        updateSpinner();
      }
    }, SEEK_SPINNER_DELAY_MS);
    drawTimeline(sec);
    s.engine.seek(sec).then(function () {
      if (s !== mine || s.seekId !== id) return; // closed, restarted or superseded by a newer seek
      var hadSpinner = s.seekSpinner;
      endSeek();
      s.lastAdvanceAt = Date.now();
      if (!s.paused && (hadSpinner || s.buffering)) s.awaitingPlayback = true;
      updateSpinner();
      reportState();
    });
  }

  /** Forgets the in-flight seek (its result is then ignored) and cancels its delayed spinner. */
  function endSeek() {
    if (!s) return;
    clearTimeout(s.seekSpinnerTimer);
    s.seekSpinnerTimer = null;
    s.seekSpinner = false;
    s.seeking = null;
    s.seekId = 0;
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

  var SUBTITLE_SIZES = [36, 46, 58];
  var SUBTITLE_SIZE_LABELS = ["Small", "Medium", "Large"];
  /** Raised positions, in percent of the screen height; per movie, like the desktop players. */
  var SUBTITLE_RAISE_MAX = 50;
  var SUBTITLE_RAISE_STEP = 5;
  var SUBTITLE_POSITIONS_KEPT = 200;

  function subtitleSizeIndex() {
    var index = SUBTITLE_SIZES.indexOf(api.pref("subtitleSize", 46));
    return index < 0 ? 1 : index;
  }

  function applySubtitleAppearance(target) {
    target.style.fontSize = SUBTITLE_SIZES[subtitleSizeIndex()] + "px";
    target.classList.toggle("has-background", api.pref("subtitleBackground", false) === true);
    target.classList.toggle("is-yellow", api.pref("subtitleYellow", false) === true);
  }

  function subtitleRaise() {
    var saved = s && (api.pref("subtitlePositions", {}) || {})[s.movie.id];
    return typeof saved === "number" && saved > 0 && saved <= SUBTITLE_RAISE_MAX ? saved : 0;
  }

  function setSubtitleRaise(raise) {
    if (!s) return;
    var all = {};
    var old = api.pref("subtitlePositions", {}) || {};
    var ids = Object.keys(old).filter(function (id) { return id !== s.movie.id; });
    ids.slice(Math.max(0, ids.length - SUBTITLE_POSITIONS_KEPT + 1)).forEach(function (id) { all[id] = old[id]; });
    if (raise > 0) all[s.movie.id] = raise;
    api.setPref("subtitlePositions", all);
    applySubtitlePosition();
  }

  function applySubtitlePosition() {
    var px = Math.round(subtitleRaise() * 10.8);
    var layer = el.subText.parentNode;
    layer.style.bottom = px ? 90 + px + "px" : "";
    if (el.subImage) {
      el.subImage.style.webkitTransform = px ? "translate3d(0, " + -px + "px, 0)" : "";
      el.subImage.style.transform = px ? "translate3d(0, " + -px + "px, 0)" : "";
    }
  }

  function subtitleSettingItems() {
    var size = subtitleSizeIndex();
    var raise = subtitleRaise();
    var yellow = api.pref("subtitleYellow", false) === true;
    var background = api.pref("subtitleBackground", false) === true;
    function setSize(index) {
      api.setPref("subtitleSize", SUBTITLE_SIZES[index]);
      applySubtitleAppearance(el.subText);
    }
    function setRaise(value) {
      setSubtitleRaise(Math.max(0, Math.min(SUBTITLE_RAISE_MAX, value)));
    }
    return [
      {
        label: "Size",
        value: SUBTITLE_SIZE_LABELS[size],
        pick: function () { setSize((size + 1) % SUBTITLE_SIZES.length); },
        adjust: function (dir) { setSize(Math.max(0, Math.min(SUBTITLE_SIZES.length - 1, size + dir))); },
      },
      {
        label: "Text color",
        value: yellow ? "Yellow" : "White",
        pick: function () {
          api.setPref("subtitleYellow", !yellow);
          applySubtitleAppearance(el.subText);
        },
      },
      {
        label: "Dark background",
        value: background ? "On" : "Off",
        on: background,
        pick: function () {
          api.setPref("subtitleBackground", !background);
          applySubtitleAppearance(el.subText);
        },
      },
      {
        label: "Position",
        value: raise ? raise + "% up" : "Bottom",
        note: "For this movie",
        pick: function () { setRaise(raise >= SUBTITLE_RAISE_MAX ? 0 : raise + SUBTITLE_RAISE_STEP); },
        adjust: function (dir) { setRaise(raise + dir * SUBTITLE_RAISE_STEP); },
      },
    ];
  }

  /** Values match WebShareQuality in app/src/shared/web-share-protocol.ts. */
  var QUALITIES = [
    { value: "auto", label: "Auto", note: "Follows the limit set in Lumex" },
    { value: "original", label: "Original", note: "No limit" },
    { value: "80mbps", label: "80 Mbps" },
    { value: "60mbps", label: "60 Mbps" },
    { value: "40mbps", label: "40 Mbps" },
    { value: "30mbps", label: "30 Mbps" },
    { value: "20mbps", label: "20 Mbps" },
    { value: "1080p", label: "1080p", note: "Up to 15 Mbps" },
    { value: "720p", label: "720p", note: "Up to 8 Mbps" },
  ];

  function qualityLabel(value) {
    var hit = QUALITIES.filter(function (q) { return q.value === value; })[0];
    return hit ? hit.label : value;
  }

  /** Older hosts do not report a quality, and MP4s always play as they are. */
  function canPickQuality() {
    return Boolean(s && s.info && s.info.quality && s.info.delivery === "hls");
  }

  function trackItems(kind) {
    var items = [];
    if (kind === "quality") {
      return QUALITIES.map(function (q) {
        return { label: q.label, note: q.note, on: s.info.quality === q.value, pick: function () { switchQuality(q.value); } };
      });
    }
    if (kind === "audio") {
      (s.info.audioTracks || []).forEach(function (t, i) {
        var note = s.mode === "direct" && !tvDecodes(t) ? "Converted by Lumex" : "";
        items.push({ label: t.label, note: note, on: s.audio && s.audio.id === t.id, pick: function () { switchAudio(t, i); } });
      });
    } else {
      items.push({ label: "Off", on: !s.subtitleId, pick: function () { switchSubtitle(null); } });
      (s.info.subtitleTracks || []).forEach(function (t) {
        items.push({
          label: t.label + (t.forced && !t.renamed ? " (forced)" : ""),
          note: !canShowSubtitle(t) ? "Unavailable" : (!t.available && !t.pgsOverlay && t.burnIn) ? "Drawn by Lumex" : "",
          disabled: !canShowSubtitle(t),
          on: s.subtitleId === t.id,
          pick: function () { switchSubtitle(t); },
        });
      });
    }
    return items;
  }

  /** kind is "audio", "quality", "subtitles" or "subtitle-settings"; focusIndex keeps focus on a setting while it changes. */
  function openMenu(kind, focusIndex) {
    if (!s || !s.info || (kind === "quality" && !canPickQuality())) return;
    var settings = kind === "subtitle-settings";
    var items = settings ? subtitleSettingItems() : trackItems(kind);
    el.menu.innerHTML = "";
    el.menu.lumexKind = kind;
    el.menu.classList.toggle("is-settings", settings);
    var head = document.createElement("div");
    head.className = "menu-head";
    var title = document.createElement("h3");
    title.textContent = kind === "audio" ? "Audio" : kind === "quality" ? "Quality" : settings ? "Subtitle settings" : "Subtitles";
    head.appendChild(title);
    var headBtn = null;
    if (kind !== "audio" && kind !== "quality") {
      headBtn = document.createElement("button");
      headBtn.className = "menu-head-btn";
      headBtn.setAttribute("data-focus", "");
      headBtn.tabIndex = -1;
      headBtn.type = "button";
      headBtn.textContent = settings ? "Back" : "Settings";
      headBtn.addEventListener("click", function () {
        openMenu(settings ? "subtitles" : "subtitle-settings", settings ? undefined : 0);
        if (settings) nav.focus(el.menu.querySelector(".menu-head-btn"));
      });
      head.appendChild(headBtn);
    }
    el.menu.appendChild(head);
    var list = document.createElement("div");
    list.className = "menu-list";
    list.setAttribute("data-scroll-y", "120");
    var focusEl = null;
    items.forEach(function (item, index) {
      var b = document.createElement("button");
      b.className = "menu-item" + (item.on ? " is-on" : "") + (settings ? " is-setting" : "");
      b.setAttribute("data-focus", "");
      b.tabIndex = -1;
      if (item.disabled) b.disabled = true;
      var label = document.createElement("span");
      label.textContent = item.label;
      b.appendChild(label);
      if (item.value) {
        var value = document.createElement("em");
        value.className = "menu-value" + (item.adjust ? " is-adjustable" : "");
        value.textContent = item.value;
        b.appendChild(value);
      }
      if (item.note) {
        var note = document.createElement("small");
        note.textContent = item.note;
        b.appendChild(note);
      }
      b.lumexAdjust = item.adjust
        ? function (dir) {
            item.adjust(dir);
            openMenu(kind, index);
          }
        : null;
      b.addEventListener("click", function () {
        if (settings) {
          item.pick();
          openMenu(kind, index);
          return;
        }
        closeMenu();
        item.pick();
      });
      list.appendChild(b);
      if (settings) {
        if (index === focusIndex) focusEl = b;
      } else if (item.on || !focusEl) focusEl = item.on ? b : focusEl || b;
    });
    hideInfo();
    el.menu.appendChild(list);
    el.menu.hidden = false;
    s.menuReturn = kind === "audio" ? el.audioBtn : kind === "quality" ? el.qualityBtn : el.subsBtn;
    nav.setScope(el.menu);
    showHud(true);
    nav.focus(focusEl || list.querySelector(".menu-item") || headBtn);
  }

  /** Left and Right change a focused setting such as Size or Position. */
  function adjustMenuSetting(name) {
    var focused = nav.current();
    if (!focused || !focused.lumexAdjust || !el.menu.contains(focused)) return false;
    focused.lumexAdjust(name === "left" ? -1 : 1);
    return true;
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

  /** Changes the quality for this TV and reloads at the same spot when that changes the stream. */
  function switchQuality(quality) {
    if (!canPickQuality() || api.pref("quality", "auto") === quality) return;
    var mine = s;
    var before = s.info.quality;
    api.setQuality(quality);
    api.movie(s.movie.id).then(
      function (info) {
        if (s === mine && api.pref("quality", "auto") === quality) applyQuality(info);
      },
      function () {
        if (api.pref("quality", "auto") !== quality) return;
        api.setQuality(before);
        if (s === mine) L.toast("Could not change the quality.");
      }
    );
  }

  function applyQuality(info) {
    var sent = function (i) { return isCapped(i) ? JSON.stringify(i.playback.capped || {}) : ""; };
    var same = sent(info) === sent(s.info);
    s.info = info;
    if (same) return renderInfo();
    var tracks = info.audioTracks || [];
    s.audio = tracks.filter(function (t) { return s.audio && t.id === s.audio.id; })[0] || pickAudio(info, !isCapped(info));
    s.audioPosition = Math.max(0, tracks.indexOf(s.audio));
    s.mode = chooseMode(info, s.audio);
    // The TV already failed to open this original once.
    if (s.mode === "direct" && s.directFailed) s.mode = "hls";
    var wanted = s.pendingSubtitleId || s.subtitleId;
    var subtitle = (info.subtitleTracks || []).filter(function (t) { return t.id === wanted; })[0];
    var keep = subtitle && canShowSubtitle(subtitle);
    s.started = false; // One restart below, also when a drawn-in subtitle comes or goes.
    loadSubtitle(keep ? subtitle.id : null);
    if (wanted && !keep) L.toast("This subtitle only works on a lower quality. Subtitles are off.");
    start(s.position);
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
        : s.mode === "live"
        ? p.mode === "transcoded"
          ? "Converted by Lumex (MPEG-TS)"
          : "Repackaged by Lumex (MPEG-TS, original video)"
        : p.mode === "transcoded"
        ? "Converted by Lumex (video re-encoded)"
        : "Repackaged by Lumex (original video)";
    rows.push(["Playback", modeLabel]);
    var video = [p.videoCodec, p.width && p.height ? p.width + "×" + p.height : "", p.hdr || ""].filter(Boolean).join(" · ");
    if (video) rows.push(["Video", video]);
    if (s.audio) {
      var delivered = s.mode === "hls" ? s.audio.delivered : "";
      if (s.mode === "live" && !/^(aac|ac-3|e-ac-3|mp3)( atmos)?$/.test(audioCodec(s.audio))) delivered = "AC-3";
      rows.push(["Audio", s.audio.label + (delivered && delivered !== "copy" ? " → " + delivered.toUpperCase() : "")]);
    }
    if (p.container) rows.push(["Container", p.container]);
    if (canPickQuality()) rows.push(["Quality", qualityLabel(s.info.quality)]);
    if (p.bitrateKbps) {
      var bitrate = (p.bitrateKbps / 1000).toFixed(1) + " Mbps";
      if ((s.mode === "live" || s.mode === "hls") && p.capped && p.capped.maxBitrateMbps > 0 && p.bitrateKbps > p.capped.maxBitrateMbps * 1000) {
        bitrate += " → max " + p.capped.maxBitrateMbps + " Mbps";
      }
      rows.push(["Source rate", bitrate]);
    }
    rows.push(["Live bitrate", s.liveRate || "—"]);
    rows.push(["Player", L.hasNativePlayer() ? "Samsung AVPlay" : "HTML5 video"]);
    el.infoBody.innerHTML = "";
    rows.forEach(function (r) {
      var dt = document.createElement("dt");
      dt.textContent = r[0];
      var dd = document.createElement("dd");
      dd.textContent = r[1];
      if (r[0] === "Live bitrate") el.liveRate = dd;
      el.infoBody.appendChild(dt);
      el.infoBody.appendChild(dd);
    });
  }

  function hideInfo() {
    el.infoPanel.hidden = true;
    clearTimeout(s.rateTimer);
    s.ratePoll = null;
  }

  function watchRate() {
    var mine = s;
    function update(data) {
      if (s !== mine || mine.ratePoll !== poll) return;
      var rate = data && data.bitsPerSecond;
      mine.liveRate = typeof rate === "number" && isFinite(rate) && rate >= 0
        ? (rate / 1000000).toFixed(1) + " Mbps" : "—";
      if (el.liveRate) el.liveRate.textContent = mine.liveRate;
      mine.rateTimer = setTimeout(poll, 1000);
    }
    function poll() {
      api.streamRate().then(update, function () { update(null); });
    }
    mine.ratePoll = poll;
    poll();
  }

  function toggleInfo() {
    var opening = el.infoPanel.hidden;
    if (opening) {
      closeMenu();
      el.infoPanel.hidden = false;
      watchRate();
    } else hideInfo();
    showHud(opening);
  }

  // ---------- State reports (resume position, phone remote) ----------

  /**
   * Reports only when the status or error differs from the last report, so buffering blips and the
   * "playing" event that follows them do not each POST. Position still goes out with the periodic
   * report while playing, after seeks and track changes, and on close.
   */
  function setStatus(status, error) {
    if (!s) return;
    s.status = status;
    s.error = error;
    if (stateKey() !== s.reportedKey) reportState();
  }

  function stateKey() {
    return s.status + "|" + (s.error ? String(s.error) : "");
  }

  function reportState() {
    if (!s) return Promise.resolve();
    var rawPos = Math.max(0, s.position || 0);
    var pos = s.resumeAnchor ? s.resumeAnchor.persist(rawPos, s.status === "ended") : rawPos;
    var body = {
      sessionSeq: s.seq,
      movieId: s.movie.id,
      status: s.status,
      positionSec: pos,
      volume: 1,
      muted: false,
    };
    if (s.duration > 0) body.durationSec = s.duration;
    if (s.error) body.error = String(s.error).slice(0, 200);
    if (s.audio) body.audioTrackId = s.audio.id;
    body.subtitleTrackId = s.subtitleId || null;
    if (s.started && (s.status === "paused" || s.status === "ended")) s.progressReports[s.movie.id] = body;
    s.reportedKey = stateKey();
    var p = api.reportState(body).catch(function () {});
    s.lastReport = p;
    return p;
  }

  // ---------- Up next (TV episodes) ----------

  function showUpNext() {
    if (!s || !s.next || s.upNext) return;
    var next = s.next;
    s.upNext = { left: UP_NEXT_COUNTDOWN, cancelled: false };
    api.warmStreamToken(next.id).catch(function () {});
    el.upNextTitle.textContent = next.episode
      ? "S" + next.episode.season + " E" + next.episode.episode + (next.episode.title ? " · " + next.episode.title : "")
      : next.title;
    el.upNextCount.textContent = "";
    drawUpNextBar(false);
    el.upNext.hidden = false;
    s.upNextReturn = nav.current();
    nav.focus(el.upNextPlay);
  }

  function cancelUpNext() {
    if (!s || !s.upNext || el.upNext.hidden) return false;
    s.upNext.cancelled = true;
    cancelNextPrefetch(s);
    el.upNext.hidden = true;
    clearInterval(s.upNext.timer);
    nav.focus(s.upNextReturn && document.body.contains(s.upNextReturn) ? s.upNextReturn : el.seek);
    restartHudTimer();
    return true;
  }

  function cancelNextPrefetch(session) {
    var warm = session.nextPrefetch;
    if (!warm) return;
    session.nextPrefetch = null;
    api.cancelPrefetch(warm.id, warm.server, "episode").catch(function () {});
  }

  function playNext() {
    if (!s || !s.next) return;
    var next = s.next;
    var onExit = s.onExit;
    var resolveNext = s.resolveNext;
    s.status = "ended";
    s.position = s.duration || s.position;
    reportState();
    var progressReports = s.progressReports;
    s.nextPrefetch = null; // Hand the host RAM window to playback.
    close(true);
    open(next, 0, onExit, resolveNext, { progressReports: progressReports });
  }

  function reducedMotion() {
    return document.body.classList.contains("reduced-motion");
  }

  /**
   * The bar under "Starts in N": hidden and full until the countdown starts, then it drains over
   * UP_NEXT_COUNTDOWN seconds (a scaleX transition; with reduced motion, one step per second instead).
   */
  function drawUpNextBar(counting) {
    var bar = el.upNextBar;
    bar.style.transition = "";
    bar.style.transform = "scaleX(1)";
    el.upNext.classList.toggle("is-counting", counting);
    if (!counting || reducedMotion()) return;
    void bar.offsetWidth; // commit the full bar so the drain below transitions from it
    bar.style.transition = "transform " + UP_NEXT_COUNTDOWN + "s linear";
    bar.style.transform = "scaleX(0)";
  }

  /** The movie ended: count down to the next episode unless it was cancelled. */
  function endWithUpNext() {
    if (!s.upNext) showUpNext();
    if (s.upNext.cancelled) return false;
    var u = s.upNext;
    if (u.ended) return true;
    u.ended = true;
    var session = s;
    var warm = { id: s.next.id, server: api.server };
    session.nextPrefetch = warm;
    api.prefetch(warm.id, "episode").then(function (result) {
      if (session.nextPrefetch !== warm) return;
      session.nextPrefetch = null;
      if (result && result.ready === true && s === session && api.server === warm.server) {
        return api.warmMovie(warm.id);
      }
    }).catch(function () {
      if (session.nextPrefetch === warm) session.nextPrefetch = null;
    });
    el.upNextCount.textContent = "Starts in " + u.left;
    drawUpNextBar(true);
    u.timer = setInterval(function () {
      u.left -= 1;
      if (!s || s.upNext !== u || u.cancelled) return clearInterval(u.timer);
      el.upNextCount.textContent = "Starts in " + u.left;
      if (reducedMotion()) el.upNextBar.style.transform = "scaleX(" + Math.max(0, u.left) / UP_NEXT_COUNTDOWN + ")";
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
      if (name === "back") {
        if (el.menu.lumexKind === "subtitle-settings") {
          openMenu("subtitles");
          return true;
        }
        return closeMenu();
      }
      if ((name === "left" || name === "right") && adjustMenuSetting(name)) return true;
      if (name === "info") {
        toggleInfo();
        return true;
      }
      if (name === "red") {
        openMenu("audio");
        return true;
      }
      if (name === "green") {
        openMenu("subtitles");
        return true;
      }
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
          s.lastAdvanceAt = Date.now();
          if (s.engine.endScrub) s.engine.endScrub();
          drawTimeline(s.position);
          restartHudTimer();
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
        // On a skip button, Enter clicks it again so presses add up instead of committing.
        if (s.scrub && focused !== el.backBtn && focused !== el.forwardBtn) {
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
        if (name === "down" && focused === el.seek) {
          // Down from the timeline lands on the last control used, or Play, never wherever geometry happens to point.
          var last = el.controls.lumexLast;
          nav.focus(last && el.controls.contains(last) ? last : el.playBtn);
          showHud();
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
      sec += s.offset || 0;
      if (s.startSeekTarget > 1) {
        if (sec < s.startSeekTarget - 5 && Date.now() < s.startSeekUntil) return; // pre-seek 0 tick right after play()
        s.startSeekTarget = 0;
        s.startSeekUntil = 0;
      }
      if (s.seeking) {
        if (Math.abs(sec - s.seeking.target) > SEEK_SETTLE_SEC) return; // pre-seek time, still in flight
        s.seeking = null;
      }
      s.position = sec;
      var advanced = s.lastTimeSec === null || Math.abs(sec - s.lastTimeSec) > 0.05;
      if (advanced) {
        s.lastTimeSec = sec;
        s.lastAdvanceAt = Date.now();
        if (s.stalled) {
          s.stalled = false;
          if (!s.buffering && !s.paused) setStatus("playing");
        }
      }
      if (s.awaitingPlayback) s.awaitingPlayback = false;
      updateSpinner();
      if (hudVisible()) drawTimeline(sec);
      if (s.pendingSubtitleId) {
        var pendingSub = s.pendingSubtitleId;
        s.pendingSubtitleId = null;
        loadSubtitle(pendingSub);
        reportState();
      } else {
        renderSubtitles(sec);
      }
      if (s.next && !s.upNext && s.duration > 300 && s.duration - sec <= UP_NEXT_SEC && sec > 60) showUpNext();
    },
    buffering: function (on) {
      if (!s) return;
      s.buffering = Boolean(on);
      if (!on) s.lastAdvanceAt = Date.now();
      updateSpinner();
      if (s.started) setStatus(on ? "buffering" : s.paused ? "paused" : "playing");
    },
    playing: function () {
      if (!s) return;
      var wasPaused = s.paused;
      s.paused = false;
      s.lastAdvanceAt = Date.now();
      updateSpinner();
      setPlayIcon();
      if (s.started) setStatus("playing");
      if (wasPaused) restartHudTimer();
    },
    paused: function () {
      if (!s) return;
      s.paused = true;
      s.buffering = false;
      s.awaitingPlayback = false;
      s.stalled = false;
      updateSpinner();
      setPlayIcon();
      setStatus("paused");
      showHud(true);
    },
    ended: function () {
      if (!s) return;
      // A broken chunked connection can look like EOF. Never mark a partial movie watched.
      if (s.mode === "live" && (!s.started || (s.duration && s.position + 10 < s.duration))) {
        return handleFailure("early_eof");
      }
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
  function open(movie, startSec, onExit, resolveNext, opts) {
    if (s) close(true);
    applySubtitleAppearance(el.subText);
    opts = opts || {};
    var resumePoint = opts.resumePoint > MIN_RESUME_SEC ? opts.resumePoint : 0;
    var actualStart = resumePoint > 0 && !(typeof startSec === "number" && startSec >= 0) ? resumeStart(resumePoint) : startSec || 0;
    // Increases across app launches too, so the host never drops this session's reports as stale.
    sessionSeq = Math.max(sessionSeq + 1, Date.now());
    s = {
      movie: movie,
      seq: sessionSeq,
      startSec: actualStart,
      resumePoint: resumePoint,
      resumeAnchor: resumePoint > 0 ? createResumeAnchor(actualStart, resumePoint) : null,
      position: actualStart,
      duration: movie.durationSec || 0,
      onExit: onExit,
      resolveNext: resolveNext,
      next: resolveNext ? resolveNext(movie) : null,
      status: "loading",
      loading: true,
      buffering: false,
      awaitingPlayback: false,
      stalled: false,
      seekSpinner: false,
      lastTimeSec: null,
      lastAdvanceAt: Date.now(),
      paused: false,
      lastReport: null,
      progressReports: opts.progressReports || Object.create(null),
    };
    applySubtitlePosition();
    var mine = s;
    var sessionListener = {};
    Object.keys(listener).forEach(function (name) {
      sessionListener[name] = function () {
        if (s === mine) listener[name].apply(null, arguments);
      };
    });
    mine.engine = L.createEngine(sessionListener);
    el.title.textContent = movie.title + (movie.year ? " (" + movie.year + ")" : "");
    el.error.hidden = true;
    el.menu.hidden = true;
    el.qualityBtn.hidden = true;
    hideInfo();
    el.subText.hidden = true;
    clearImageSubtitles();
    el.upNext.hidden = true;
    updateSpinner();
    document.body.classList.add("is-playing");
    L.showScreen("player");
    nav.setScope(el.player);
    unbindKeys = nav.onKey(onKey);
    showHud();
    el.controls.lumexLast = null;
    nav.focus(el.seek);
    drawTimeline(s.position);
    setPlayIcon();
    clockTimer = setInterval(function () {
      el.clock.textContent = clock();
    }, 15000);
    reportTimer = setInterval(function () {
      if (s && s.status === "playing") reportState();
    }, STATE_REPORT_MS);
    stallTimer = setInterval(function () {
      if (!s) return;
      if (!s.started || s.paused || s.scrub || s.seeking || s.loading || !el.error.hidden) {
        if (s.stalled) {
          s.stalled = false;
          updateSpinner();
        }
        return;
      }
      if (!s.stalled && Date.now() - s.lastAdvanceAt >= STALL_TIMEOUT_MS) {
        s.stalled = true;
        updateSpinner();
        setStatus("buffering");
      }
    }, 500);

    Promise.all([api.movie(movie.id), api.streamToken(movie.id)])
      .then(function (out) {
        if (s !== mine) return;
        s.info = out[0];
        el.qualityBtn.hidden = !canPickQuality();
        s.token = out[1].token;
        var directPossible = L.hasNativePlayer() && api.pref("directPlay", true) && !isCapped(s.info);
        s.audio = pickAudio(s.info, directPossible);
        s.audioPosition = Math.max(0, (s.info.audioTracks || []).indexOf(s.audio));
        s.mode = chooseMode(s.info, s.audio);
        var initialSub = pickSubtitle(s.info, s.mode);
        var initialTrack = initialSub
          ? (s.info.subtitleTracks || []).filter(function (t) { return t.id === initialSub; })[0]
          : null;
        if (initialTrack && (initialTrack.available || initialTrack.pgsOverlay)) {
          // Start playback without overlay subtitles, then enable them once the movie has started.
          loadSubtitle(null);
          s.pendingSubtitleId = initialSub;
        } else {
          loadSubtitle(initialSub);
        }
        return start(s.startSec);
      })
      .catch(function (err) {
        if (s === mine) showError(hostGone(err) ? "offline" : err && err.code);
      });
  }

  function close(silent) {
    if (!s) return;
    var done = s;
    hideInfo();
    if (done.scrub) clearTimeout(done.scrub.timer);
    clearTimeout(done.seekSpinnerTimer);
    if (done.upNext) clearInterval(done.upNext.timer);
    cancelNextPrefetch(done);
    el.upNext.hidden = true;
    var flush = null;
    if (done.status !== "ended" && done.started) {
      done.status = "paused";
      flush = reportState();
    } else if (done.lastReport) {
      flush = done.lastReport;
    }
    var at = done.position;
    s = null;
    clearInterval(clockTimer);
    clearInterval(reportTimer);
    clearInterval(stallTimer);
    clearTimeout(hudTimer);
    el.spinner.hidden = true;
    if (unbindKeys) unbindKeys();
    unbindKeys = null;
    done.engine.destroy();
    document.body.classList.remove("is-playing");
    el.player.classList.remove("hud-visible");
    var sendIdle = function () {
      return api
        .reportState({ sessionSeq: done.seq, movieId: done.movie.id, status: "idle", positionSec: 0, volume: 1, muted: false })
        .catch(function () {});
    };
    var settled = flush ? flush.then(sendIdle, sendIdle) : sendIdle();
    if (!silent && done.onExit) done.onExit(at, done.status === "ended", flush || settled, done.progressReports);
  }

  function onVisibility() {
    if (!s || !s.started) return;
    if (document.hidden) {
      s.engine.suspend();
      s.status = "paused";
      reportState();
    } else if (!s.engine.restore()) {
      start(s.position);
    } else {
      s.lastAdvanceAt = Date.now();
      setStatus(s.paused ? "paused" : "playing");
    }
  }

  function init() {
    el.player = $("player");
    el.spinner = $("spinner");
    el.subText = $("subText");
    el.subImage = $("subImage");
    el.title = $("hudTitle");
    el.clock = $("hudClock");
    el.seek = $("seekBar");
    el.fill = $("seekFill");
    el.thumb = $("seekThumb");
    el.bubble = $("seekBubble");
    el.timeNow = $("timeNow");
    el.timeLeft = $("timeLeft");
    el.playBtn = $("hudPlay");
    el.controls = $("hudControls");
    el.audioBtn = $("hudAudio");
    el.subsBtn = $("hudSubs");
    el.qualityBtn = $("hudQuality");
    el.menu = $("hudMenu");
    el.infoPanel = $("infoPanel");
    el.infoBody = $("infoBody");
    el.error = $("playerError");
    el.upNext = $("upNext");
    el.upNextTitle = $("upNextTitle");
    el.upNextCount = $("upNextCount");
    el.upNextBar = $("upNextBar");
    el.upNextPlay = $("upNextPlay");
    el.upNextPlay.addEventListener("click", playNext);
    $("upNextCancel").addEventListener("click", cancelUpNext);
    el.errorText = $("playerErrorText");

    el.playBtn.addEventListener("click", togglePause);
    // Quick presses add up in the scrub preview and commit as one seek, like Left/Right.
    el.backBtn = $("hudBack");
    el.forwardBtn = $("hudForward");
    el.backBtn.addEventListener("click", function () {
      scrubBy(-1, false, true);
      showHud();
    });
    el.forwardBtn.addEventListener("click", function () {
      scrubBy(1, false, true);
      showHud();
    });
    el.audioBtn.addEventListener("click", function () {
      openMenu("audio");
    });
    el.subsBtn.addEventListener("click", function () {
      openMenu("subtitles");
    });
    el.qualityBtn.addEventListener("click", function () {
      openMenu("quality");
    });
    $("hudInfo").addEventListener("click", toggleInfo);
    $("errRetry").addEventListener("click", function () {
      if (!s) return;
      if (!s.info || !s.token) {
        if (typeof api.clearMovieCache === "function") api.clearMovieCache();
        open(s.movie, s.startSec, s.onExit, s.resolveNext, s.resumePoint ? { resumePoint: s.resumePoint } : undefined);
        return;
      }
      el.error.hidden = true;
      restartHudTimer();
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

  /** Returns the exact /live/:id.ts params when this movie will play in capped MPEG-TS mode, else null. */
  function liveParams(movie, info, resumePointSec) {
    if (!movie || !info) return null;
    var directPossible = L.hasNativePlayer() && api.pref("directPlay", true) && !isCapped(info);
    var audio = pickAudio(info, directPossible);
    if (chooseMode(info, audio) !== "live") return null;
    var start = resumePointSec > MIN_RESUME_SEC ? resumeStart(resumePointSec) : 0;
    var subId = pickSubtitle(info, "live");
    var burnId = null;
    if (subId) {
      var track = (info.subtitleTracks || []).filter(function (t) { return t.id === subId; })[0];
      if (track && !(track.available || track.pgsOverlay) && track.burnIn) burnId = track.id;
    }
    var out = { start: Math.max(0, start) };
    if (audio && audio.id) out.audio = audio.id;
    if (burnId) out.subtitle = burnId;
    if (info.quality && info.quality !== "auto") out.quality = info.quality;
    return out;
  }

  /** Returns the exact AVPlay open spec ({ url, startSec, opts }) for pre-preparing on the movie page. */
  function preprepareSpec(movie, info, token, resumePointSec) {
    if (!movie || !info || !token || !L.hasNativePlayer()) return null;
    var directPossible = api.pref("directPlay", true) && !isCapped(info);
    var audio = pickAudio(info, directPossible);
    var mode = chooseMode(info, audio);
    var actualStart = resumePointSec > MIN_RESUME_SEC ? resumeStart(resumePointSec) : 0;
    var subId = pickSubtitle(info, mode);
    var burnId = null;
    if (subId) {
      var track = (info.subtitleTracks || []).filter(function (t) { return t.id === subId; })[0];
      if (track && !(track.available || track.pgsOverlay) && track.burnIn) burnId = track.id;
    }
    var url = buildUrl(token, movie.id, mode, info, audio, actualStart, burnId);
    var p = info.playback;
    var uhd = Boolean(p && (p.width > 1920 || p.height > 1080));
    return {
      url: url,
      startSec: mode === "live" ? 0 : actualStart,
      opts: { uhd: uhd, adaptive: mode === "hls" },
    };
  }

  L.player = {
    init: init,
    open: open,
    close: close,
    command: command,
    liveParams: liveParams,
    preprepareSpec: preprepareSpec,
    get movieId() {
      return s ? s.movie.id : null;
    },
    applySubtitleAppearance: applySubtitleAppearance,
    parseVtt: parseVtt,
    cueCursor: cueCursor,
    createResumeAnchor: createResumeAnchor,
    resumeStart: resumeStart,
    fmt: fmt,
  };
})();
