/*
 * Lumex TV: playback engines with one interface.
 * AVPlay is Samsung's native player: it decodes MKV, HEVC, HDR10 and Dolby audio itself, so most
 * movies play as the original file with byte-range seeking. The HTML5 <video> engine is the fallback
 * for TVs without AVPlay and for testing the app in a desktop browser.
 *
 * Engine: open(url, startSec, opts) -> Promise, play(), pause(), seek(sec) -> Promise, time(), duration(),
 * audioTrackCount(), selectAudio(index), suspend(), restore(), destroy().
 * Listener: { time(sec), buffering(bool), playing(), paused(), ended(), error(message) }.
 */
(function () {
  "use strict";

  var L = (window.Lumex = window.Lumex || {});

  /** A seek that neither succeeds nor fails within this long resolves false, so callers never hang. */
  var SEEK_TIMEOUT_MS = 10000;
  /** AVPlay can stall in prepare without calling back (a large original over a slow link): fail so the player can fall back. */
  var PREPARE_TIMEOUT_MS = 45000;

  /**
   * Runs start(settle) and resolves with the first settle(ok) call, or false after SEEK_TIMEOUT_MS.
   * start may return a cleanup function, which runs once however the seek settles.
   */
  function boundedSeek(start) {
    return new Promise(function (resolve) {
      var settled = false;
      var cleanup = null;
      var timer = setTimeout(function () {
        settle(false);
      }, SEEK_TIMEOUT_MS);
      function settle(ok) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (cleanup) cleanup();
        resolve(ok);
      }
      try {
        cleanup = start(settle) || null;
      } catch (e) {
        settle(false);
      }
      if (settled && cleanup) cleanup();
    });
  }

  function avplayApi() {
    return window.webapis && window.webapis.avplay ? window.webapis.avplay : null;
  }

  // ---------- AVPlay pre-prepare (single hardware decoder, kept READY & hidden on movie page) ----------

  var PREPREPARE_IDLE_MS = 60000;
  var preprepared = null;
  var activeAvplayOpen = false;

  function configureAvplay(av, opts) {
    av.setDisplayRect(0, 0, 1920, 1080);
    try {
      av.setDisplayMethod("PLAYER_DISPLAY_MODE_LETTER_BOX");
    } catch (e) {
      // Older firmware: letterbox is the default.
    }
    if (opts.uhd) {
      try {
        av.setStreamingProperty("SET_MODE_4K", "TRUE");
      } catch (e) {
        // Not a UHD panel.
      }
    }
    if (opts.adaptive) {
      // Start HLS at the highest variant instead of ramping up from the lowest.
      try {
        av.setStreamingProperty("ADAPTIVE_INFO", "STARTBITRATE=HIGHEST");
      } catch (e) {
        // Not supported on this model.
      }
    }
    // Keep initial pre-roll short over LAN (host already prefetches/buffers in RAM).
    try {
      av.setBufferingParam("PLAYER_BUFFER_FOR_PLAY", "PLAYER_BUFFER_SIZE_IN_SECOND", 1);
      av.setBufferingParam("PLAYER_BUFFER_FOR_RESUME", "PLAYER_BUFFER_SIZE_IN_SECOND", 2);
    } catch (e) {
      // Older firmware may ignore or reject custom buffering params.
    }
  }

  function cancelPreprepareAvplay() {
    var entry = preprepared;
    if (!entry) return;
    preprepared = null;
    entry.cancelled = true;
    clearTimeout(entry.timer);
    clearTimeout(entry.idleTimer);
    if (entry.settle) entry.settle(false);
    var av = avplayApi();
    if (!av || activeAvplayOpen) return;
    try {
      av.stop();
    } catch (e) {
      // Not playing.
    }
    try {
      av.close();
    } catch (e) {
      // Already closed.
    }
  }

  function preprepareAvplay(url, startSec, opts) {
    var av = avplayApi();
    if (!av || !url || activeAvplayOpen) return Promise.resolve(false);
    startSec = startSec || 0;
    opts = opts || {};
    if (preprepared && !preprepared.cancelled && preprepared.url === url && Math.abs(preprepared.startSec - startSec) <= 1) {
      return preprepared.promise;
    }
    cancelPreprepareAvplay();
    var entry = {
      url: url,
      startSec: startSec,
      opts: opts,
      state: "preparing",
      claimed: false,
      cancelled: false,
      timer: null,
      idleTimer: null,
      settle: null,
      promise: null,
    };
    preprepared = entry;
    entry.promise = new Promise(function (resolve) {
      var settled = false;
      function finish(ok) {
        if (settled) return;
        settled = true;
        clearTimeout(entry.timer);
        if (!ok && preprepared === entry) {
          preprepared = null;
          if (!activeAvplayOpen) {
            try { av.stop(); } catch (e) {}
            try { av.close(); } catch (e) {}
          }
        }
        resolve(ok);
      }
      entry.settle = finish;
      try {
        av.open(url);
        av.setListener({
          onbufferingstart: function () {},
          onbufferingprogress: function () {},
          onbufferingcomplete: function () {},
          oncurrentplaytime: function () {},
          onstreamcompleted: function () {},
          onerror: function () {
            if ((preprepared !== entry && !entry.claimed) || entry.cancelled) return;
            entry.state = "failed";
            finish(false);
          },
          onevent: function () {},
          onsubtitlechange: function () {},
          ondrmevent: function () {},
        });
        configureAvplay(av, opts);
      } catch (err) {
        entry.state = "failed";
        finish(false);
        return;
      }
      entry.timer = setTimeout(function () {
        if ((preprepared !== entry && !entry.claimed) || entry.cancelled) return;
        entry.state = "failed";
        finish(false);
      }, PREPARE_TIMEOUT_MS);
      try {
        av.prepareAsync(
          function () {
            if ((preprepared !== entry && !entry.claimed) || entry.cancelled) return;
            entry.state = "ready";
            if (!entry.claimed) {
              entry.idleTimer = setTimeout(function () {
                if (preprepared === entry) cancelPreprepareAvplay();
              }, PREPREPARE_IDLE_MS);
            }
            finish(true);
          },
          function () {
            if ((preprepared !== entry && !entry.claimed) || entry.cancelled) return;
            entry.state = "failed";
            finish(false);
          }
        );
      } catch (err) {
        entry.state = "failed";
        finish(false);
      }
    });
    return entry.promise;
  }

  document.addEventListener("visibilitychange", function () {
    if (document.hidden && !activeAvplayOpen) cancelPreprepareAvplay();
  });

  // ---------- AVPlay ----------

  function AvplayEngine(listener) {
    this.av = avplayApi();
    this.listener = listener;
    this.object = document.getElementById("avplayer");
    this.lastSec = 0;
    this.opened = false;
  }

  AvplayEngine.prototype.open = function (url, startSec, opts) {
    var self = this;
    var av = this.av;
    var listener = this.listener;
    opts = opts || {};
    startSec = startSec || 0;
    this.close();
    this.object.classList.add("is-active");
    var gen = (this.openGen = (this.openGen || 0) + 1);
    return new Promise(function (resolveOpen, rejectOpen) {
      var done = false;
      var timer = null;
      function current() {
        return !done && gen === self.openGen;
      }
      function resolve() {
        if (!current()) return;
        done = true;
        clearTimeout(timer);
        resolveOpen();
      }
      function reject(err) {
        if (!current()) return;
        done = true;
        clearTimeout(timer);
        rejectOpen(err);
      }
      function attachListeners() {
        av.setListener({
          onbufferingstart: function () {
            if (gen !== self.openGen) return;
            self.buffering = true;
            listener.buffering(true);
          },
          onbufferingprogress: function (percent) {
            if (gen !== self.openGen) return;
            if (!self.buffering && typeof percent === "number" && percent < 100) {
              self.buffering = true;
              listener.buffering(true);
            }
          },
          onbufferingcomplete: function () {
            if (gen !== self.openGen) return;
            self.buffering = false;
            listener.buffering(false);
            if (self.pendingSeek) self.pendingSeek.finish();
          },
          oncurrentplaytime: function (ms) {
            if (gen !== self.openGen) return;
            var sec = ms / 1000;
            if (self.buffering && !self.pendingSeek && Math.abs(sec - self.lastSec) > 0.05) {
              self.buffering = false;
              listener.buffering(false);
            }
            self.lastSec = sec;
            listener.time(self.lastSec);
          },
          onstreamcompleted: function () {
            if (gen !== self.openGen) return;
            listener.ended();
          },
          onerror: function (type) {
            if (gen !== self.openGen) return;
            listener.error(String(type || "PLAYER_ERROR"));
          },
          onevent: function () {},
          onsubtitlechange: function () {},
          ondrmevent: function () {},
        });
      }
      function startPrepared() {
        if (!current()) return;
        var begin = function () {
          if (!current()) return;
          try {
            av.play();
            listener.playing();
            resolve();
          } catch (err) {
            reject(new Error((err && err.name) || "play_failed"));
          }
        };
        if (startSec > 1) {
          var targetMs = Math.floor(startSec * 1000);
          av.seekTo(targetMs, begin, function () {
            // Some Tizen firmware rejects seekTo in READY state (e.g. HLS or certain containers);
            // start playback first and seek immediately once PLAYING.
            if (!current()) return;
            try {
              av.play();
              listener.playing();
              av.seekTo(targetMs, resolve, resolve);
            } catch (err) {
              reject(new Error((err && err.name) || "play_failed"));
            }
          });
        } else {
          begin();
        }
      }
      function openFresh() {
        if (!current()) return;
        try {
          av.open(url);
          self.opened = true;
          activeAvplayOpen = true;
          attachListeners();
          configureAvplay(av, opts);
        } catch (err) {
          reject(new Error((err && err.name) || "open_failed"));
          return;
        }
        timer = setTimeout(function () {
          if (!current()) return;
          reject(new Error("prepare_timeout"));
          self.close();
        }, PREPARE_TIMEOUT_MS);
        av.prepareAsync(
          function () {
            if (!current()) return;
            startPrepared();
          },
          function (err) {
            reject(new Error((err && err.name) || "prepare_failed"));
          }
        );
      }

      // Reuse an already pre-prepared (or still-preparing) AVPlay session for this exact stream.
      var claimed = preprepared;
      if (claimed && !claimed.cancelled && claimed.url === url && Math.abs(claimed.startSec - startSec) <= 1 && claimed.state !== "failed") {
        claimed.claimed = true;
        preprepared = null;
        clearTimeout(claimed.idleTimer);
        self.opened = true;
        activeAvplayOpen = true;
        if (claimed.state === "ready") {
          try {
            attachListeners();
          } catch (e) {
            // Keep going; av.play() will verify state.
          }
          startPrepared();
          return;
        }
        claimed.promise.then(function (ok) {
          if (!current()) return;
          if (ok) {
            try {
              attachListeners();
            } catch (e) {}
            startPrepared();
            return;
          }
          self.opened = false;
          activeAvplayOpen = false;
          openFresh();
        });
        return;
      }
      if (claimed) cancelPreprepareAvplay();
      openFresh();
    });
  };

  AvplayEngine.prototype.play = function () {
    try {
      if (this.holding) this.resumeAfterSeek = true;
      else this.av.play();
      this.listener.playing();
    } catch (e) {
      // Not prepared yet.
    }
  };

  AvplayEngine.prototype.pause = function () {
    try {
      if (this.holding) this.resumeAfterSeek = false;
      else this.av.pause();
      this.buffering = false;
      this.listener.buffering(false);
      this.listener.paused();
    } catch (e) {
      // Not playing.
    }
  };

  // Keep the temporary native pause separate from the user's play/pause choice.
  AvplayEngine.prototype.beginScrub = function () {
    this.scrubbing = true;
    if (this.holding) return;
    try {
      this.resumeAfterSeek = this.av.getState() === "PLAYING";
      if (this.resumeAfterSeek) this.av.pause();
      this.holding = true;
    } catch (e) {
      // Still allow the seek if firmware rejects pause during a transition.
    }
  };

  AvplayEngine.prototype.endScrub = function () {
    this.scrubbing = false;
    if (this.pendingSeek || !this.holding) return;
    this.holding = false;
    if (this.resumeAfterSeek) this.play();
  };

  AvplayEngine.prototype.seek = function (sec) {
    var self = this;
    this.beginScrub();
    this.scrubbing = false;
    var request = {};
    this.pendingSeek = request;
    return boundedSeek(function (settle) {
      var landed = false;
      request.finish = function () {
        if (landed && !self.buffering) settle(true);
      };
      self.av.seekTo(
        Math.max(0, Math.floor(sec * 1000)),
        function () {
          landed = true;
          request.finish();
        },
        function () {
          settle(false);
        }
      );
    }).then(function (ok) {
      if (self.pendingSeek !== request) return false;
      self.pendingSeek = null;
      if (ok) self.lastSec = sec;
      if (!self.scrubbing) self.endScrub();
      return ok;
    });
  };

  AvplayEngine.prototype.time = function () {
    try {
      return this.av.getCurrentTime() / 1000;
    } catch (e) {
      return this.lastSec;
    }
  };

  AvplayEngine.prototype.duration = function () {
    try {
      return this.av.getDuration() / 1000;
    } catch (e) {
      return 0;
    }
  };

  AvplayEngine.prototype.isPaused = function () {
    try {
      return this.av.getState() === "PAUSED";
    } catch (e) {
      return false;
    }
  };

  /** AVPlay's audio tracks, in file order (matches the host's track list for the original file). */
  AvplayEngine.prototype.audioTrackIndexes = function () {
    try {
      return this.av
        .getTotalTrackInfo()
        .filter(function (t) {
          return t.type === "AUDIO";
        })
        .map(function (t) {
          return t.index;
        });
    } catch (e) {
      return [];
    }
  };

  AvplayEngine.prototype.selectAudio = function (position) {
    var indexes = this.audioTrackIndexes();
    if (position < 0 || position >= indexes.length) return false;
    try {
      this.av.setSelectTrack("AUDIO", indexes[position]);
      return true;
    } catch (e) {
      return false;
    }
  };

  AvplayEngine.prototype.suspend = function () {
    try {
      this.av.suspend();
    } catch (e) {
      // Nothing open.
    }
  };

  AvplayEngine.prototype.restore = function () {
    try {
      this.av.restore();
      return true;
    } catch (e) {
      return false;
    }
  };

  AvplayEngine.prototype.close = function () {
    // Late callbacks from the open being closed must not start playback.
    this.openGen = (this.openGen || 0) + 1;
    this.pendingSeek = null;
    this.holding = this.scrubbing = this.buffering = false;
    if (!this.opened) return;
    this.opened = false;
    activeAvplayOpen = false;
    try {
      this.av.stop();
    } catch (e) {
      // Already stopped.
    }
    try {
      this.av.close();
    } catch (e) {
      // Already closed.
    }
  };

  AvplayEngine.prototype.destroy = function () {
    this.close();
    this.object.classList.remove("is-active");
  };

  // ---------- HTML5 video ----------

  function VideoEngine(listener) {
    var video = (this.video = document.getElementById("video"));
    this.listener = listener;
    this.handlers = {
      loadstart: function () {
        listener.buffering(true);
      },
      timeupdate: function () {
        if (!video.paused && !video.seeking && video.readyState >= 3) {
          listener.buffering(false);
        }
        listener.time(video.currentTime);
      },
      waiting: function () {
        if (!video.paused && !video.ended) listener.buffering(true);
      },
      stalled: function () {
        if (!video.paused && !video.ended && video.readyState < 3) listener.buffering(true);
      },
      canplay: function () {
        if (!video.seeking) listener.buffering(false);
      },
      seeked: function () {
        if (video.paused || video.readyState >= 3) listener.buffering(false);
      },
      playing: function () {
        listener.buffering(false);
        listener.playing();
      },
      pause: function () {
        listener.buffering(false);
        listener.paused();
      },
      ended: function () {
        listener.buffering(false);
        listener.ended();
      },
      error: function () {
        var code = video.error ? video.error.code : 0;
        listener.error("MEDIA_ERR_" + code);
      },
    };
  }

  VideoEngine.prototype.open = function (url, startSec) {
    var video = this.video;
    var handlers = this.handlers;
    this.destroy();
    Object.keys(handlers).forEach(function (k) {
      video.addEventListener(k, handlers[k]);
    });
    video.classList.add("is-active");
    return new Promise(function (resolve, reject) {
      var done = false;
      function ready() {
        if (done) return;
        done = true;
        video.removeEventListener("loadedmetadata", ready);
        if (startSec > 1) video.currentTime = startSec;
        var p = video.play();
        if (video.readyState < 3 || video.seeking) listener.buffering(true);
        if (p && p.then) p.then(resolve, reject);
        else resolve();
      }
      function failed() {
        if (done) return;
        done = true;
        reject(new Error("MEDIA_ERR_" + (video.error ? video.error.code : 0)));
      }
      video.addEventListener("loadedmetadata", ready);
      video.addEventListener("error", failed, { once: true });
      video.src = url;
      video.load();
    });
  };

  VideoEngine.prototype.play = function () {
    var p = this.video.play();
    if (p && p.catch) p.catch(function () {});
  };

  VideoEngine.prototype.pause = function () {
    this.video.pause();
  };

  VideoEngine.prototype.seek = function (sec) {
    var video = this.video;
    return boundedSeek(function (settle) {
      function onSeeked() {
        settle(true);
      }
      function onError() {
        settle(false);
      }
      function cleanup() {
        video.removeEventListener("seeked", onSeeked);
        video.removeEventListener("error", onError);
      }
      video.addEventListener("seeked", onSeeked);
      video.addEventListener("error", onError);
      try {
        video.currentTime = Math.max(0, sec);
      } catch (e) {
        cleanup();
        throw e;
      }
      return cleanup;
    });
  };

  VideoEngine.prototype.time = function () {
    return this.video.currentTime || 0;
  };

  VideoEngine.prototype.duration = function () {
    var d = this.video.duration;
    return isFinite(d) ? d : 0;
  };

  VideoEngine.prototype.isPaused = function () {
    return this.video.paused;
  };

  VideoEngine.prototype.audioTrackIndexes = function () {
    var tracks = this.video.audioTracks;
    var out = [];
    if (tracks) for (var i = 0; i < tracks.length; i += 1) out.push(i);
    return out;
  };

  VideoEngine.prototype.selectAudio = function (position) {
    var tracks = this.video.audioTracks;
    if (!tracks || position >= tracks.length) return false;
    for (var i = 0; i < tracks.length; i += 1) tracks[i].enabled = i === position;
    return true;
  };

  VideoEngine.prototype.suspend = function () {
    this.video.pause();
  };

  VideoEngine.prototype.restore = function () {
    return true;
  };

  VideoEngine.prototype.destroy = function () {
    var video = this.video;
    var handlers = this.handlers;
    Object.keys(handlers).forEach(function (k) {
      video.removeEventListener(k, handlers[k]);
    });
    video.pause();
    video.removeAttribute("src");
    try {
      video.load();
    } catch (e) {
      // Nothing loaded.
    }
    video.classList.remove("is-active");
  };

  L.createEngine = function (listener) {
    return avplayApi() ? new AvplayEngine(listener) : new VideoEngine(listener);
  };
  L.hasNativePlayer = function () {
    return Boolean(avplayApi());
  };
  L.preprepareAvplay = preprepareAvplay;
  L.cancelPreprepareAvplay = cancelPreprepareAvplay;
})();
