/*
 * Lumex TV: screens (setup, home, movie page, settings) and the glue to the host.
 * Same look as the Lumex desktop and web apps: black, neutral grays, artwork first.
 */
(function () {
  "use strict";

  var L = (window.Lumex = window.Lumex || {});
  var api = L.api;
  var nav = L.nav;

  var $ = function (id) {
    return document.getElementById(id);
  };

  var state = {
    library: null,
    byId: {},
    session: null,
    tab: "home",
    sort: "added",
    detailId: null,
    detailReturn: null,
    detailStack: [],
    events: null,
    episodesByShow: {},
    homeStale: {}, // Shelves to rebuild when the movie page closes: "watchlist", "favorites".
    offline: false, // The host's event stream is down: Web Sharing is off or the computer is unreachable.
    altServer: null, // While offline: another saved computer that is sharing right now.
  };

  // Bumped whenever the TV drops its connection or switches computers; late answers check it.
  var epoch = 0;

  var libraryVersion = 0;
  var moviesRenderedKey = null;
  var ua = navigator.userAgent || "";
  var chromeMatch = /Chrome\/(\d+)/.exec(ua);
  var isOldTv = Boolean((chromeMatch && Number(chromeMatch[1]) < 60) || /\bTizen\s+[234]\./i.test(ua));
  var defaultReducedMotion = Boolean(L.reducedMotion);

  function resetPaneScroll(el) {
    if (!el) return;
    if (typeof nav.resetScroll === "function") nav.resetScroll(el);
    else el.scrollTop = 0;
  }

  function applyReducedMotion(on) {
    L.reducedMotion = Boolean(on);
    document.body.classList.toggle("reduced-motion", L.reducedMotion);
  }

  // ---------- Small helpers ----------

  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === undefined || v === null || v === false) return;
        if (k === "class") el.className = v;
        else if (k === "text") el.textContent = v;
        else if (k === "onclick") el.addEventListener("click", v);
        else el.setAttribute(k, v === true ? "" : v);
      });
    }
    (children || []).forEach(function (c) {
      if (c) el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return el;
  }

  function runtime(sec) {
    if (!(sec > 0)) return "";
    var m = Math.round(sec / 60);
    return m >= 60 ? Math.floor(m / 60) + " h " + (m % 60) + " min" : m + " min";
  }

  var toastTimer = null;
  var toastHideTimer = null;
  var toastRaf = null;
  L.toast = function (text) {
    var t = $("toast");
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    if (toastRaf && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(toastRaf);
    toastRaf = null;
    t.textContent = text;
    if (t.hidden) {
      t.classList.remove("is-visible");
      t.hidden = false;
      if (!L.reducedMotion && typeof window.requestAnimationFrame === "function") {
        toastRaf = window.requestAnimationFrame(function () {
          toastRaf = null;
          t.classList.add("is-visible");
        });
      } else {
        t.classList.add("is-visible");
      }
    } else {
      t.classList.add("is-visible");
    }
    toastTimer = setTimeout(function () {
      t.classList.remove("is-visible");
      if (L.reducedMotion) {
        t.hidden = true;
      } else {
        toastHideTimer = setTimeout(function () {
          t.hidden = true;
        }, 200);
      }
    }, 3500);
  };

  L.showScreen = function (name) {
    Array.prototype.forEach.call(document.querySelectorAll(".screen"), function (el) {
      var show = el.id === name;
      var wasHidden = el.hidden;
      el.hidden = !show;
      if (!show) {
        el.classList.remove("is-entering");
      } else if (wasHidden && name !== "player" && !L.reducedMotion) {
        el.onanimationend = function () {
          el.classList.remove("is-entering");
        };
        el.classList.add("is-entering");
      }
    });
    nav.setScope($(name));
  };

  function clockText() {
    var d = new Date();
    var m = d.getMinutes();
    return d.getHours() + ":" + (m < 10 ? "0" + m : m);
  }

  // ---------- Images ----------

  var observer =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver(
          function (entries) {
            entries.forEach(function (entry) {
              if (!entry.isIntersecting) return;
              observer.unobserve(entry.target);
              loadImage(entry.target);
            });
          },
          { rootMargin: "400px 900px" }
        )
      : null;

  function applyImageSrc(img, url) {
    img.onload = function () {
      img.classList.add("is-loaded");
    };
    img.src = url;
    if (img.complete && img.naturalWidth > 0) img.classList.add("is-loaded");
  }

  function loadImage(img) {
    var path = img.getAttribute("data-src");
    if (!path) return;
    img.removeAttribute("data-src");
    if (typeof api.imageUrl === "function") {
      var direct = api.imageUrl(path);
      if (direct) {
        applyImageSrc(img, direct);
        return;
      }
    }
    api.image(path).then(function (url) {
      if (!url) return;
      applyImageSrc(img, url);
    });
  }

  function lazyImg(path, cls) {
    var img = h("img", { class: cls, alt: "" });
    if (!path) return img;
    img.setAttribute("data-src", path);
    if (observer) observer.observe(img);
    return img;
  }

  var lazyRaf = null;
  var lazyTimer = null;
  var lazyTarget = null;

  function loadVisibleImages(container) {
    if (observer) return;
    var root = container;
    if (!root) {
      if (!$("detail").hidden) root = $("detailPane");
      else if (!$("home").hidden) root = $("view" + state.tab.charAt(0).toUpperCase() + state.tab.slice(1));
    }
    if (!root || (root.offsetWidth === 0 && root.offsetHeight === 0)) return;
    var minY = -480;
    var maxY = 1080 + 480;
    var minX = -900;
    var maxX = 1920 + 900;
    var shelves = root.querySelectorAll(".shelf");
    if (shelves.length) {
      for (var s = 0; s < shelves.length; s += 1) {
        var sr = shelves[s].getBoundingClientRect();
        if (!(sr.width > 0 && sr.height > 0)) continue;
        if (sr.bottom < minY) continue;
        if (sr.top > maxY) break;
        var simgs = shelves[s].querySelectorAll("img[data-src]");
        for (var i = 0; i < simgs.length; i += 1) {
          var ir = simgs[i].getBoundingClientRect();
          if (!(ir.width > 0 && ir.height > 0)) continue;
          if (ir.right < minX) continue;
          if (ir.left > maxX) break;
          loadImage(simgs[i]);
        }
      }
      return;
    }
    var imgs = root.querySelectorAll("img[data-src]");
    for (var j = 0; j < imgs.length; j += 1) {
      var r = imgs[j].getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      if (r.bottom < minY) continue;
      if (r.top > maxY) break;
      if (r.right < minX || r.left > maxX) continue;
      loadImage(imgs[j]);
    }
  }

  function scheduleVisibleImages(container) {
    if (observer) return;
    lazyTarget = lazyTarget && lazyTarget !== container ? null : container || null;
    if (!lazyRaf) {
      var run = function () {
        lazyRaf = null;
        var target = lazyTarget;
        lazyTarget = null;
        loadVisibleImages(target);
      };
      if (typeof window.requestAnimationFrame === "function") {
        lazyRaf = window.requestAnimationFrame(run);
      } else {
        lazyRaf = setTimeout(run, 16);
      }
    }
    if (!L.reducedMotion) {
      clearTimeout(lazyTimer);
      lazyTimer = setTimeout(function () {
        lazyTimer = null;
        loadVisibleImages(container || null);
      }, 250);
    }
  }

  // ---------- Library ----------

  function isEpisode(m) {
    return Boolean(m.episode);
  }

  /** A show's episodes in order, from the index loadLibrary() builds. Callers must not modify it. */
  function episodesOf(showKey) {
    return state.episodesByShow[showKey] || [];
  }

  function indexEpisodes(movies) {
    var index = Object.create(null);
    movies.forEach(function (m) {
      if (!m.episode) return;
      (index[m.episode.showKey] || (index[m.episode.showKey] = [])).push(m);
    });
    Object.keys(index).forEach(function (key) {
      index[key].sort(function (a, b) {
        return a.episode.season - b.episode.season || a.episode.episode - b.episode.episode;
      });
    });
    return index;
  }

  /** The episode after this one in its show, or null. Used for Up next. */
  function nextEpisode(movie) {
    if (!movie || !movie.episode || !state.library) return null;
    var list = episodesOf(movie.episode.showKey);
    for (var i = 0; i < list.length - 1; i += 1) {
      if (list[i].id === movie.id) return list[i + 1].playable ? list[i + 1] : null;
    }
    return null;
  }

  /** One card per show: the episode in progress, else the first unwatched one. */
  function showsUpNext() {
    var seen = {};
    var out = [];
    state.library.movies.forEach(function (m) {
      if (!m.episode || seen[m.episode.showKey]) return;
      seen[m.episode.showKey] = true;
      var list = episodesOf(m.episode.showKey);
      var pick =
        list.filter(function (e) {
          return e.resumeSec > 0;
        })[0] ||
        list.filter(function (e) {
          return !e.watched;
        })[0];
      if (pick) out.push(pick);
    });
    return out;
  }

  function loadLibrary() {
    if (typeof api.clearMovieCache === "function") api.clearMovieCache();
    var my = epoch;
    return api.library().then(function (lib) {
      if (my !== epoch) throw { code: "stale" };
      libraryVersion += 1;
      state.library = lib;
      state.byId = {};
      lib.movies.forEach(function (m) {
        state.byId[m.id] = m;
      });
      state.episodesByShow = indexEpisodes(lib.movies);
      return lib;
    });
  }

  function moviesOnly() {
    return state.library.movies.filter(function (m) {
      return !isEpisode(m);
    });
  }

  function idsToMovies(ids) {
    return (ids || [])
      .map(function (id) {
        return state.byId[id];
      })
      .filter(Boolean);
  }

  function byAddedDesc(a, b) {
    return String(b.addedAt || "").localeCompare(String(a.addedAt || ""));
  }

  // ---------- Cards ----------

  function progressBar(m) {
    if (!(m.resumeSec > 0 && m.durationSec > 0)) return null;
    var pct = Math.min(100, Math.max(2, (m.resumeSec / m.durationSec) * 100));
    var fill = h("div", { class: "bar-fill" });
    fill.style.width = pct + "%";
    return h("div", { class: "bar card-bar" }, [fill]);
  }

  function watchedMark(m) {
    if (!m.watched) return null;
    var mark = h("span", { class: "watched-mark", "aria-label": "Watched" });
    mark.innerHTML =
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
    return mark;
  }

  function cardLabel(m) {
    if (m.episode) return m.episode.show + ", season " + m.episode.season + " episode " + m.episode.episode;
    return m.title + (m.year ? " (" + m.year + ")" : "");
  }

  function posterCard(m, rowKey) {
    var frame = h("div", { class: "poster-frame" }, [
      h("span", { class: "poster-fallback", text: m.episode ? m.episode.show : m.title }),
      lazyImg(m.posterUrl, "poster-img"),
      watchedMark(m),
      progressBar(m),
    ]);
    var card = h("button", { class: "card poster-card", type: "button", "data-focus": true, "data-id": m.id, "data-key": rowKey + ":" + m.id, "aria-label": cardLabel(m) }, [frame]);
    if (m.episode) card.appendChild(h("span", { class: "card-sub", text: "S" + m.episode.season + " E" + m.episode.episode }));
    return card;
  }

  function wideCard(m, rowKey) {
    var art = m.cardBackdropUrl || m.backdropUrl;
    var frame = h("div", { class: "wide-frame" + (art ? "" : " is-poster") }, [lazyImg(art || m.posterUrl, art ? "wide-img" : "wide-poster")]);
    if (m.logoUrl && !m.episode) frame.appendChild(lazyImg(m.logoUrl, "wide-logo"));
    else frame.appendChild(h("span", { class: "wide-title-text", text: m.episode ? m.episode.show : m.title }));
    var left = m.durationSec > 0 && m.resumeSec > 0 ? Math.max(1, Math.round((m.durationSec - m.resumeSec) / 60)) + " min left" : "";
    var meta = m.episode ? "S" + m.episode.season + " E" + m.episode.episode + (left ? " · " + left : "") : left;
    var bar = progressBar(m);
    if (bar) frame.appendChild(bar);
    var card = h("button", { class: "card wide-card", type: "button", "data-focus": true, "data-id": m.id, "data-wide": true, "data-key": rowKey + ":" + m.id, "aria-label": cardLabel(m) }, [
      frame,
      meta ? h("span", { class: "card-sub", text: meta }) : null,
    ]);
    return card;
  }

  function shelf(key, title, movies, wide) {
    if (!movies.length) return null;
    var track = h("div", { class: "shelf-track" + (wide ? " wide" : ""), "data-scroll-track": true });
    var frag = document.createDocumentFragment();
    movies.forEach(function (m) {
      frag.appendChild(wide ? wideCard(m, key) : posterCard(m, key));
    });
    track.appendChild(frag);
    var scroller = h("div", { class: "shelf-scroller", "data-row": true, "data-scroll-x": "80" }, [track]);
    return h("section", { class: "shelf", "data-anchor": true, "data-shelf": key }, [h("h2", { class: "shelf-title", text: title }), scroller]);
  }

  // ---------- Home ----------

  function continueShelf() {
    return shelf("continue", "Continue Watching", idsToMovies(state.library.continueWatching), true);
  }

  function showsShelf() {
    return shelf("shows", "TV Shows", showsUpNext(), false);
  }

  function watchlistShelf() {
    return shelf("watchlist", "Watchlist", idsToMovies(state.library.watchlist).slice(0, 30), false);
  }

  function favoritesShelf(movies) {
    return shelf(
      "favorites",
      "Favorites",
      movies
        .filter(function (m) {
          return m.favorite;
        })
        .slice(0, 30),
      false
    );
  }

  /** The desktop Home's generated shelves, computed by the host in the owner's shelf order. */
  function generatedShelves() {
    return (state.library.homeShelves || []).map(function (s) {
      return shelf("shelf-" + s.id, s.title, idsToMovies(s.movieIds), false);
    });
  }

  /** Same sections, in the same order, as Home in the desktop app (its All Movies grid is the Movies tab). */
  function renderHome() {
    var movies = moviesOnly();
    var rows = [];
    state.homeStale = {};
    rows.push(continueShelf());
    rows.push(favoritesShelf(movies));
    rows.push(watchlistShelf());
    rows.push(showsShelf());
    rows = rows.concat(generatedShelves());
    var shelves = $("shelves");
    var shelvesTrack = $("shelvesTrack") || shelves;
    shelvesTrack.innerHTML = "";
    resetPaneScroll(shelves);
    var frag = document.createDocumentFragment();
    rows.forEach(function (r) {
      if (r) frag.appendChild(r);
    });
    if (!frag.childNodes.length) {
      frag.appendChild(h("p", { class: "empty", text: "Nothing is shared yet. In Lumex on your computer, choose which movies to share." }));
    }
    shelvesTrack.appendChild(frag);
    scheduleVisibleImages(shelves);
    scheduleContinuePrewarm();
  }

  /**
   * Rebuilds only the shelves that changed (Continue Watching, TV Shows, Watchlist, Favorites), in place,
   * so the other rows keep their scroll position, focus memory and loaded posters.
   */
  function refreshStaleShelves() {
    var stale = state.homeStale;
    state.homeStale = {};
    var shelves = $("shelves");
    var shelvesTrack = $("shelvesTrack") || shelves;
    if (shelvesTrack.querySelector(".empty")) {
      renderHome();
      return;
    }
    var cur = document.activeElement;
    var activeKey = cur && shelvesTrack.contains(cur) ? cur.getAttribute("data-key") : null;
    // Where each shelf goes if it is new: before the first of these that is on screen.
    var after = {
      continue: ["favorites", "watchlist", "shows"],
      favorites: ["watchlist", "shows"],
      watchlist: ["shows"],
      shows: [],
    };
    var focusLost = false;
    [
      ["continue", continueShelf],
      ["shows", showsShelf],
      ["watchlist", watchlistShelf],
      ["favorites", favoritesShelf],
    ].forEach(function (entry) {
      var key = entry[0];
      if (!stale[key]) return;
      var fresh = entry[1](moviesOnly());
      var old = shelvesTrack.querySelector('[data-shelf="' + key + '"]');
      if (old && cur && old.contains(cur)) focusLost = true;
      if (old && fresh) shelvesTrack.replaceChild(fresh, old);
      else if (old) shelvesTrack.removeChild(old);
      else if (fresh) {
        var next = null;
        after[key].forEach(function (k) {
          next = next || shelvesTrack.querySelector('[data-shelf="' + k + '"]');
        });
        if (!next) next = shelvesTrack.querySelector('[data-shelf^="shelf-"]');
        shelvesTrack.insertBefore(fresh, next);
      }
    });
    if (!shelvesTrack.children.length) renderHome();
    else scheduleVisibleImages(shelves);
    if (focusLost && !$("home").hidden && state.tab === "home") restoreFocus(activeKey);
  }

  /** Updates the progress bar and watched mark on any rendered cards for a movie without losing focus. */
  function updateCardsForMovie(m) {
    var cards = document.querySelectorAll('.card[data-id="' + String(m.id).replace(/"/g, "") + '"]');
    for (var i = 0; i < cards.length; i += 1) {
      var card = cards[i];
      var frame = card.querySelector(".poster-frame") || card.querySelector(".wide-frame");
      if (!frame) continue;
      var oldBar = frame.querySelector(".card-bar");
      var newBar = progressBar(m);
      if (oldBar && newBar) frame.replaceChild(newBar, oldBar);
      else if (oldBar) frame.removeChild(oldBar);
      else if (newBar) frame.appendChild(newBar);
      if (frame.classList.contains("poster-frame")) {
        var oldMark = frame.querySelector(".watched-mark");
        var newMark = watchedMark(m);
        if (oldMark && !newMark) frame.removeChild(oldMark);
        else if (!oldMark && newMark) frame.appendChild(newMark);
      }
    }
  }

  /** Applies a live "progress" SSE event (from desktop playback or another synced device). */
  var progressRevisions = Object.create(null);
  var progressRevision = 0;
  var deferredProgress = Object.create(null);
  var deferredContinue = false;
  var playbackGeneration = 0;

  function applyProgressUpdate(data) {
    if (!state.library || !data || !Array.isArray(data.updates)) return;
    var detailChanged = false;
    var showsChanged = false;
    var changed = [];
    data.updates.forEach(function (u) {
      if (!u || !u.movieId) return;
      var m = state.byId[u.movieId];
      if (!m) return;
      if (u.resumeSec > 0) m.resumeSec = u.resumeSec;
      else delete m.resumeSec;
      if (u.durationSec > 0) m.durationSec = u.durationSec;
      if (u.watched) m.watched = true;
      else delete m.watched;
      progressRevisions[m.id] = ++progressRevision;
      changed.push(m);
      if (state.detailId === m.id) detailChanged = true;
      if (m.episode) showsChanged = true;
    });
    if (Array.isArray(data.continueWatching)) {
      state.library.continueWatching = data.continueWatching;
      progressRevision += 1;
    }
    if (!changed.length && !Array.isArray(data.continueWatching)) return;
    if (L.player.movieId) {
      changed.forEach(function (m) { deferredProgress[m.id] = true; });
      deferredContinue = deferredContinue || Array.isArray(data.continueWatching);
      return;
    }
    renderProgress(changed, detailChanged, showsChanged);
  }

  function renderProgress(changed, detailChanged, showsChanged) {
    changed.forEach(updateCardsForMovie);
    state.homeStale.continue = true;
    if (showsChanged) state.homeStale.shows = true;
    if (!$("detail").hidden && detailChanged && state.detailId && state.byId[state.detailId]) {
      var detailMovie = state.byId[state.detailId];
      var playDialogOpen = !$("playDialog").hidden && playDialogMovie && playDialogMovie.id === detailMovie.id;
      var actions = $("detailActions");
      var btns = actions ? Array.prototype.slice.call(actions.querySelectorAll("[data-focus]")) : [];
      var focusIdx = btns.indexOf(document.activeElement);
      renderDetail(detailMovie, true);
      if (playDialogOpen) {
        if (detailMovie.resumeSec > 0) {
          updatePlayDialog(detailMovie);
        } else {
          closePlayDialog(true);
        }
      } else {
        var nextBtns = actions ? Array.prototype.slice.call(actions.querySelectorAll("[data-focus]")) : [];
        if (focusIdx >= 0 && nextBtns.length) nav.focus(nextBtns[focusIdx] || nextBtns[0]);
      }
    } else if (!$("home").hidden && state.tab === "home") {
      refreshStaleShelves();
    }
  }

  // ---------- Spotlight and backdrop ----------

  var spotTimer = null;
  var backdropSide = "A";
  var currentBackdrop = null;

  function setBackdrop(path) {
    if (path === currentBackdrop) return;
    currentBackdrop = path;
    var next = backdropSide === "A" ? $("backdropB") : $("backdropA");
    var prev = backdropSide === "A" ? $("backdropA") : $("backdropB");
    if (!path) {
      prev.classList.remove("is-loaded");
      return;
    }
    var apply = function (url) {
      if (currentBackdrop !== path || !url) return;
      var done = function () {
        if (currentBackdrop !== path) return;
        next.classList.add("is-loaded");
        prev.classList.remove("is-loaded");
        backdropSide = backdropSide === "A" ? "B" : "A";
      };
      next.onload = done;
      next.src = url;
      if (next.complete && next.naturalWidth > 0) done();
    };
    var direct = typeof api.imageUrl === "function" ? api.imageUrl(path) : null;
    if (direct) apply(direct);
    else api.image(path, true).then(apply);
  }

  function titleBlock(target, m) {
    target.innerHTML = "";
    var text = h("h1", { class: "title-text", text: m.episode ? m.episode.show : m.title });
    target.appendChild(text);
    if (m.logoUrl && !m.episode) {
      var apply = function (url) {
        if (!url || !target.contains(text)) return;
        var img = h("img", { class: "title-logo", alt: m.title });
        var done = function () {
          if (target.contains(text)) target.replaceChild(img, text);
        };
        img.onload = done;
        img.src = url;
        if (img.complete && img.naturalWidth > 0) done();
      };
      var direct = typeof api.imageUrl === "function" ? api.imageUrl(m.logoUrl) : null;
      if (direct) apply(direct);
      else api.image(m.logoUrl, true).then(apply);
    }
  }

  function spotlight(m) {
    clearTimeout(spotTimer);
    if (state.tab !== "home" || $("home").hidden) return;
    spotTimer = setTimeout(function () {
      if (state.tab !== "home" || $("home").hidden) return;
      titleBlock($("spotTitle"), m);
      var meta = $("spotMeta");
      meta.innerHTML = "";
      meta.appendChild(detailMetaLine(m));
      setBackdrop((L.reducedMotion || isOldTv ? m.cardBackdropUrl || m.backdropUrl : m.backdropUrl || m.cardBackdropUrl) || null);
    }, 250);
  }

  // ---------- Movies grid and search ----------

  function fillGrid(grid, movies, key) {
    grid.innerHTML = "";
    var frag = document.createDocumentFragment();
    movies.forEach(function (m) {
      frag.appendChild(posterCard(m, key));
    });
    grid.appendChild(frag);
  }

  function renderMovies() {
    var key = libraryVersion + ":" + state.sort;
    if (moviesRenderedKey !== key) {
      var list = moviesOnly().slice();
      if (state.sort === "added") list.sort(byAddedDesc);
      else if (state.sort === "year")
        list.sort(function (a, b) {
          return (b.year || 0) - (a.year || 0);
        });
      else if (state.sort === "rating")
        list.sort(function (a, b) {
          return (b.rating || 0) - (a.rating || 0);
        });
      fillGrid($("moviesGrid"), list, "movies");
      moviesRenderedKey = key;
      resetPaneScroll($("moviesPane"));
    }
    Array.prototype.forEach.call(document.querySelectorAll("[data-sort]"), function (b) {
      b.classList.toggle("is-on", b.getAttribute("data-sort") === state.sort);
    });
    scheduleVisibleImages($("moviesGrid"));
  }

  function searchHaystack(m) {
    return [m.title, m.year, m.director, (m.genres || []).join(" "), (m.cast || []).join(" "), m.episode ? m.episode.show : ""]
      .join(" ")
      .toLowerCase();
  }

  function renderSearch() {
    var q = $("searchInput").value.trim().toLowerCase();
    var words = q.split(/\s+/).filter(Boolean);
    var hits = !words.length
      ? []
      : state.library.movies.filter(function (m) {
          var hay = searchHaystack(m);
          return words.every(function (w) {
            return hay.indexOf(w) >= 0;
          });
        });
    fillGrid($("searchGrid"), hits.slice(0, 120), "search");
    $("searchEmpty").hidden = !words.length || hits.length > 0;
    scheduleVisibleImages($("searchGrid"));
  }

  // ---------- Tabs ----------

  function setTab(tab, focusTab) {
    cancelFocusPrefetchTimer();
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll("[data-tab]"), function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-tab") === tab);
    });
    ["Home", "Movies", "Search", "Settings"].forEach(function (name) {
      $("view" + name).hidden = name.toLowerCase() !== tab;
    });
    $("home").classList.toggle("is-home-tab", tab === "home");
    if (tab === "home") scheduleVisibleImages($("shelves"));
    if (tab === "movies") renderMovies();
    if (tab === "search") scheduleVisibleImages($("searchGrid"));
    if (tab === "settings") renderSettings();
    if (tab !== "home") setBackdrop(null);
    if (focusTab) nav.focus(document.querySelector('[data-tab="' + tab + '"]'));
  }

  // ---------- Preloading (Layer 1 host prefetch + Layer 2 movie info warm) ----------

  var DETAIL_PREFETCH_DWELL_MS = 350;
  var FOCUS_PREFETCH_DWELL_MS = 500;
  var CONTINUE_PREFETCH_LIMIT = 5;
  var CONTINUE_PREFETCH_START_MS = 1500;
  var CONTINUE_PREFETCH_GAP_MS = 600;
  var detailPrefetchTimer = null;
  var prefetchedDetailId = null;
  var focusPrefetchTimer = null;
  var prefetchedFocusId = null;
  var continuePrewarmTimer = null;
  var continuePrewarmSeq = 0;
  var preloadSeq = 0;

  function cancelContinuePrewarm() {
    clearTimeout(continuePrewarmTimer);
    continuePrewarmTimer = null;
    continuePrewarmSeq += 1;
  }

  /** Gently pre-warms movieInfo + streamToken for the top 5 Continue Watching items on Home. */
  function scheduleContinuePrewarm() {
    cancelContinuePrewarm();
    if (state.offline || !state.library || !Array.isArray(state.library.continueWatching)) return;
    var list = idsToMovies(state.library.continueWatching)
      .filter(function (m) {
        return m && m.playable;
      })
      .slice(0, CONTINUE_PREFETCH_LIMIT);
    if (!list.length) return;
    var seq = continuePrewarmSeq;
    var index = 0;
    function step() {
      continuePrewarmTimer = null;
      if (seq !== continuePrewarmSeq || state.offline || $("home").hidden || document.body.classList.contains("is-playing")) return;
      if (index >= list.length) return;
      var m = list[index];
      index += 1;
      var tasks = [];
      if (typeof api.warmMovie === "function") {
        tasks.push(api.warmMovie(m.id).catch(function () {}));
      }
      if (typeof api.warmStreamToken === "function") {
        tasks.push(api.warmStreamToken(m.id).catch(function () {}));
      }
      Promise.all(tasks).then(function () {
        if (seq !== continuePrewarmSeq || state.offline || $("home").hidden || document.body.classList.contains("is-playing")) return;
        if (index < list.length) continuePrewarmTimer = setTimeout(step, CONTINUE_PREFETCH_GAP_MS);
      });
    }
    continuePrewarmTimer = setTimeout(step, CONTINUE_PREFETCH_START_MS);
  }

  function cancelActiveFocusPrefetch(keepId) {
    if (prefetchedFocusId && prefetchedFocusId !== keepId) {
      var prevId = prefetchedFocusId;
      prefetchedFocusId = null;
      if (typeof api.cancelPrefetch === "function") api.cancelPrefetch(prevId).catch(function () {});
      if ($("detail").hidden && typeof L.cancelPreprepareAvplay === "function") L.cancelPreprepareAvplay();
    } else if (!keepId && $("detail").hidden && typeof L.cancelPreprepareAvplay === "function") {
      L.cancelPreprepareAvplay();
    }
  }

  function cancelFocusPrefetchTimer(keepId) {
    clearTimeout(focusPrefetchTimer);
    focusPrefetchTimer = null;
    if ($("detail").hidden) {
      preloadSeq += 1;
      cancelActiveFocusPrefetch(keepId || null);
    }
  }

  function cancelDetailPrefetchTimer() {
    clearTimeout(detailPrefetchTimer);
    detailPrefetchTimer = null;
  }

  function cancelActiveDetailPrefetch(keepId) {
    if (prefetchedDetailId && prefetchedDetailId !== keepId) {
      var prevId = prefetchedDetailId;
      prefetchedDetailId = null;
      if (typeof api.cancelPrefetch === "function") api.cancelPrefetch(prevId).catch(function () {});
      if (typeof L.cancelPreprepareAvplay === "function") L.cancelPreprepareAvplay();
    } else if (!keepId && typeof L.cancelPreprepareAvplay === "function") {
      L.cancelPreprepareAvplay();
    }
  }

  function scheduleDetailPrefetch(m) {
    cancelContinuePrewarm();
    cancelDetailPrefetchTimer();
    cancelFocusPrefetchTimer();
    preloadSeq += 1;
    if (!m || !m.playable || state.offline) {
      cancelActiveDetailPrefetch(null);
      return;
    }
    cancelActiveDetailPrefetch(m.id);
    var seq = preloadSeq;
    detailPrefetchTimer = setTimeout(function () {
      detailPrefetchTimer = null;
      if ($("detail").hidden || state.detailId !== m.id || state.offline || seq !== preloadSeq) return;
      prefetchedDetailId = m.id;
      var prefetchedInfo = null;
      var prefetchedToken = null;
      var tasks = [];
      if (typeof api.prefetch === "function") {
        tasks.push(
          api.prefetch(m.id, "page").then(
            function () { return true; },
            function () { return false; }
          )
        );
      }
      if (typeof api.warmStreamToken === "function") {
        tasks.push(
          api.warmStreamToken(m.id).then(
            function (tok) {
              prefetchedToken = tok && tok.token ? tok.token : null;
              return Boolean(prefetchedToken);
            },
            function () { return false; }
          )
        );
      }
      if (typeof api.warmMovie === "function") {
        tasks.push(
          api.warmMovie(m.id).then(
            function (info) {
              prefetchedInfo = info || null;
              if (
                info &&
                !$("detail").hidden &&
                state.detailId === m.id &&
                !state.offline &&
                seq === preloadSeq &&
                typeof api.prefetch === "function" &&
                L.player &&
                typeof L.player.liveParams === "function"
              ) {
                var lp = L.player.liveParams(m, info, m.resumeSec > 0 ? m.resumeSec : 0);
                if (lp) {
                  return api.prefetch(m.id, "page", { live: lp }).then(
                    function () { return true; },
                    function () { return true; }
                  );
                }
              }
              return true;
            },
            function () { return false; }
          )
        );
      }
      if (!tasks.length) return;
      Promise.all(tasks).then(function () {
        if ($("detail").hidden || state.detailId !== m.id || state.offline || seq !== preloadSeq) return;
        if (
          prefetchedInfo &&
          prefetchedToken &&
          typeof L.preprepareAvplay === "function" &&
          L.player &&
          typeof L.player.preprepareSpec === "function"
        ) {
          var spec = L.player.preprepareSpec(m, prefetchedInfo, prefetchedToken, m.resumeSec > 0 ? m.resumeSec : 0);
          if (spec) L.preprepareAvplay(spec.url, spec.startSec, spec.opts);
        }
      });
    }, DETAIL_PREFETCH_DWELL_MS);
  }

  function scheduleFocusPrefetch(m) {
    cancelFocusPrefetchTimer(m && m.id);
    if (!m || !m.playable || state.offline || state.tab !== "home" || $("home").hidden) return;
    var seq = ++preloadSeq;
    focusPrefetchTimer = setTimeout(function () {
      focusPrefetchTimer = null;
      if ($("home").hidden || state.tab !== "home" || state.offline || seq !== preloadSeq) return;
      prefetchedFocusId = m.id;
      var prefetchedInfo = null;
      var prefetchedToken = null;
      var tasks = [];
      if (typeof api.prefetch === "function") {
        tasks.push(api.prefetch(m.id, "hover").catch(function () {}));
      }
      if (typeof api.warmStreamToken === "function") {
        tasks.push(
          api.warmStreamToken(m.id).then(
            function (tok) {
              prefetchedToken = tok && tok.token ? tok.token : null;
            },
            function () {}
          )
        );
      }
      if (typeof api.warmMovie === "function") {
        tasks.push(
          api.warmMovie(m.id).then(
            function (info) {
              prefetchedInfo = info || null;
              if (
                info &&
                !$("home").hidden &&
                state.tab === "home" &&
                !state.offline &&
                seq === preloadSeq &&
                typeof api.prefetch === "function" &&
                L.player &&
                typeof L.player.liveParams === "function"
              ) {
                var lp = L.player.liveParams(m, info, m.resumeSec > 0 ? m.resumeSec : 0);
                if (lp) return api.prefetch(m.id, "hover", { live: lp }).catch(function () {});
              }
            },
            function () {}
          )
        );
      }
      if (!tasks.length) return;
      Promise.all(tasks).then(function () {
        if ($("home").hidden || state.tab !== "home" || state.offline || seq !== preloadSeq) return;
        if (
          prefetchedInfo &&
          prefetchedToken &&
          typeof L.preprepareAvplay === "function" &&
          L.player &&
          typeof L.player.preprepareSpec === "function"
        ) {
          var spec = L.player.preprepareSpec(m, prefetchedInfo, prefetchedToken, m.resumeSec > 0 ? m.resumeSec : 0);
          if (spec) L.preprepareAvplay(spec.url, spec.startSec, spec.opts);
        }
      });
    }, FOCUS_PREFETCH_DWELL_MS);
  }

  // ---------- Movie page ----------

  var DETAIL_BACKDROP_INTERVAL_MS = 8000;
  var detailBackdrops = [];
  var detailBackdropIndex = 0;
  var detailBackdropSide = "A";
  var detailBackdropCurrent = null;
  var detailBackdropTimer = null;
  var lastDetailBackdropById = {};

  function stopDetailBackdropRotation() {
    clearTimeout(detailBackdropTimer);
    detailBackdropTimer = null;
  }

  function renderDetailBackdropDots() {
    var navEl = $("detailBackdropNav");
    if (!navEl) return;
    navEl.innerHTML = "";
    if (detailBackdrops.length < 2) {
      navEl.hidden = true;
      return;
    }
    for (var i = 0; i < detailBackdrops.length; i += 1) {
      navEl.appendChild(h("span", { class: "detail-backdrop-dot" + (i === detailBackdropIndex ? " is-active" : "") }));
    }
    navEl.hidden = false;
  }

  function setDetailBackdropImage(path) {
    if (path === detailBackdropCurrent) return;
    detailBackdropCurrent = path;
    var next = detailBackdropSide === "A" ? $("detailBackdropB") : $("detailBackdropA");
    var prev = detailBackdropSide === "A" ? $("detailBackdropA") : $("detailBackdropB");
    if (!path) {
      if (prev) prev.classList.remove("is-loaded");
      if (next) next.classList.remove("is-loaded");
      return;
    }
    var apply = function (url) {
      if (detailBackdropCurrent !== path || !url) return;
      var done = function () {
        if (detailBackdropCurrent !== path) return;
        next.classList.add("is-loaded");
        prev.classList.remove("is-loaded");
        detailBackdropSide = detailBackdropSide === "A" ? "B" : "A";
      };
      next.onload = done;
      next.src = url;
      if (next.complete && next.naturalWidth > 0) done();
    };
    var direct = typeof api.imageUrl === "function" ? api.imageUrl(path) : null;
    if (direct) apply(direct);
    else api.image(path, true).then(apply);
  }

  function scheduleDetailBackdropRotation() {
    stopDetailBackdropRotation();
    if ($("detail").hidden || document.hidden || detailBackdrops.length < 2) return;
    detailBackdropTimer = setTimeout(function () {
      detailBackdropTimer = null;
      if ($("detail").hidden || document.hidden || detailBackdrops.length < 2) return;
      detailBackdropIndex = (detailBackdropIndex + 1) % detailBackdrops.length;
      setDetailBackdropImage(detailBackdrops[detailBackdropIndex]);
      renderDetailBackdropDots();
      scheduleDetailBackdropRotation();
    }, DETAIL_BACKDROP_INTERVAL_MS);
  }

  function startDetailBackdrops(m) {
    stopDetailBackdropRotation();
    var list = [];
    if (Array.isArray(m.backdropUrls) && m.backdropUrls.length) {
      for (var i = 0; i < m.backdropUrls.length; i += 1) {
        if (m.backdropUrls[i] && list.indexOf(m.backdropUrls[i]) < 0) list.push(m.backdropUrls[i]);
      }
    } else if (m.backdropUrl) {
      list.push(m.backdropUrl);
    } else if (m.cardBackdropUrl) {
      list.push(m.cardBackdropUrl);
    }
    for (var k = list.length - 1; k > 0; k -= 1) {
      var r = Math.floor(Math.random() * (k + 1));
      var tmp = list[k];
      list[k] = list[r];
      list[r] = tmp;
    }
    if (list.length > 1 && list[0] === lastDetailBackdropById[m.id]) {
      var swap = 1 + Math.floor(Math.random() * (list.length - 1));
      var first = list[0];
      list[0] = list[swap];
      list[swap] = first;
    }
    if (list.length) lastDetailBackdropById[m.id] = list[0];
    detailBackdrops = list;
    detailBackdropIndex = 0;
    detailBackdropCurrent = null;
    $("detailBackdropA").classList.remove("is-loaded");
    $("detailBackdropB").classList.remove("is-loaded");
    setDetailBackdropImage(list[0] || null);
    renderDetailBackdropDots();
    scheduleDetailBackdropRotation();
  }

  function runtimeCompact(sec) {
    if (!(sec > 0)) return "";
    var m = Math.round(sec / 60);
    if (m < 60) return m + "m";
    var hrs = Math.floor(m / 60);
    var mins = m % 60;
    return mins ? hrs + "h " + mins + "m" : hrs + "h";
  }

  function detailMetaLine(m) {
    var parts = [];
    if (m.episode) {
      parts.push(h("span", { text: "S" + m.episode.season + " E" + m.episode.episode }));
    }
    if (m.rating) {
      parts.push(
        h("span", { class: "detail-imdb" }, [
          h("span", { class: "detail-rating-star", "aria-hidden": "true", text: "★" }),
          " " + m.rating.toFixed(1) + " ",
          h("span", { class: "detail-imdb-label", text: "IMDb" }),
        ])
      );
    }
    if (m.year) parts.push(h("span", { text: String(m.year) }));
    if (m.durationSec) parts.push(h("span", { text: runtimeCompact(m.durationSec) }));
    if (m.certification) parts.push(h("span", { class: "detail-age-rating", text: m.certification }));
    (m.badges || []).forEach(function (b) {
      if (b === "4K") parts.push(h("span", { class: "detail-uhd", text: "4K" }));
      else parts.push(h("span", { class: "detail-badge-text", text: b }));
    });
    if (m.watched) parts.push(h("span", { class: "detail-badge-watched", text: "Watched" }));
    var frag = document.createDocumentFragment();
    parts.forEach(function (node, i) {
      if (i) frag.appendChild(h("span", { class: "dot", text: "·" }));
      frag.appendChild(node);
    });
    return frag;
  }

  function openDetail(id, fromEl) {
    var m = state.byId[id];
    if (!m) return;
    if (state.detailId && !$("detail").hidden) {
      state.detailStack.push(state.detailId); // From "More like this": Return goes back to this movie.
    } else {
      state.detailStack = [];
      state.detailReturn = fromEl ? fromEl.getAttribute("data-key") : null;
    }
    state.detailId = id;
    renderDetail(m, false);
    L.showScreen("detail");
    scheduleDetailBackdropRotation();
    scheduleVisibleImages($("detailSimilar"));
    nav.focus($("detailActions").querySelector("[data-focus]"));
    scheduleDetailPrefetch(m);
  }

  function renderDetail(m, keepBackdrops) {
    var titleEl = $("detailTitle");
    titleEl.innerHTML = "";
    titleEl.appendChild(h("h1", { text: m.episode ? m.episode.show : m.title }));
    var genresText = m.episode && m.episode.title
      ? m.episode.title + (m.genres && m.genres.length ? " · " + m.genres.slice(0, 3).join(" · ") : "")
      : (m.genres || []).slice(0, 4).join(" · ");
    $("detailGenres").textContent = genresText;
    $("detailOverview").textContent = m.overview || m.tagline || "";
    var meta = $("detailMeta");
    meta.innerHTML = "";
    meta.appendChild(detailMetaLine(m));

    if (!keepBackdrops) startDetailBackdrops(m);

    var resume = m.resumeSec > 0 ? m.resumeSec : 0;
    var prog = $("detailProgress");
    prog.hidden = !(resume && m.durationSec);
    if (!prog.hidden) {
      $("detailProgressFill").style.width = Math.min(100, (resume / m.durationSec) * 100) + "%";
      $("detailProgressText").textContent = runtime(m.durationSec - resume) + " left";
    }

    var actions = $("detailActions");
    actions.innerHTML = "";
    if (m.playable) {
      actions.appendChild(
        h("button", { class: "btn btn-primary btn-lg", type: "button", "data-focus": true, onclick: function () { onDetailPlay(m); } }, [
          playIcon(),
          "Play",
        ])
      );
    } else {
      actions.appendChild(h("p", { class: "unplayable", text: m.unplayableReason || "This file cannot be played on the TV." }));
    }
    if (state.session && !state.session.guest) {
      actions.appendChild(listToggle(m, "favorite", "favorite", "Add to Favorites", "Remove from Favorites", favoriteIcon));
      actions.appendChild(listToggle(m, "watchlist", "inWatchlist", "Add to Watchlist", "Remove from Watchlist", watchlistIcon));
    }

    var facts = $("detailFacts");
    facts.innerHTML = "";
    if (m.director) {
      facts.appendChild(h("p", { text: "Directed by " + m.director }));
    }
    if (m.cast && m.cast.length) {
      facts.appendChild(h("p", { text: "Starring " + m.cast.slice(0, 5).join(", ") }));
    }
    if (m.episode) {
      var next = nextEpisode(m);
      if (next) {
        facts.appendChild(
          h("p", { text: "Next episode S" + next.episode.season + " E" + next.episode.episode + (next.episode.title ? " · " + next.episode.title : "") })
        );
      }
    }

    var similar = $("detailSimilar");
    similar.innerHTML = "";
    var row = shelf("similar", "More Like This", moreLikeThis(m), false);
    if (row) similar.appendChild(row);
    if (!keepBackdrops) resetPaneScroll($("detailPane"));
    scheduleVisibleImages(similar);
  }

  /** Movies in the library that share genres, the director or cast with this one. */
  function moreLikeThis(m) {
    if (m.episode) return [];
    var genres = m.genres || [];
    var cast = m.cast || [];
    return moviesOnly()
      .filter(function (o) {
        return o.id !== m.id;
      })
      .map(function (o) {
        var score = 0;
        (o.genres || []).forEach(function (g) {
          if (genres.indexOf(g) >= 0) score += 2;
        });
        if (m.director && o.director === m.director) score += 3;
        (o.cast || []).forEach(function (c) {
          if (cast.indexOf(c) >= 0) score += 1;
        });
        return { movie: o, score: score + (o.rating || 0) / 10 };
      })
      .filter(function (x) {
        return x.score >= 2;
      })
      .sort(function (a, b) {
        return b.score - a.score;
      })
      .slice(0, 15)
      .map(function (x) {
        return x.movie;
      });
  }

  function playIcon() {
    var span = h("span", { class: "btn-icon" });
    span.innerHTML =
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.8v14.4a1 1 0 0 0 1.5.86l11.6-7.2a1 1 0 0 0 0-1.72L8.5 3.94A1 1 0 0 0 7 4.8Z"/></svg>';
    return span;
  }

  function watchlistIcon(on) {
    return (
      '<svg width="30" height="30" viewBox="0 0 24 24" fill="' +
      (on ? "currentColor" : "none") +
      '" stroke="currentColor" stroke-width="' +
      (on ? "1.8" : "1.9") +
      '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>'
    );
  }

  function favoriteIcon(on) {
    return (
      '<svg width="30" height="30" viewBox="0 0 24 24" fill="' +
      (on ? "currentColor" : "none") +
      '" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.5 6.3-.9Z"/></svg>'
    );
  }

  function listToggle(m, kind, field, offLabel, onLabel, iconFn) {
    var active = Boolean(m[field]);
    var b = h("button", {
      class: "btn btn-icon-only" + (active ? " is-on" : ""),
      type: "button",
      "data-focus": true,
      "data-action": kind,
      "aria-label": active ? onLabel : offLabel,
      "aria-pressed": active ? "true" : "false",
    });
    b.innerHTML = iconFn(active);
    b.addEventListener("click", function () {
      var on = !m[field];
      api.setListed(kind, m.id, on).then(
        function () {
          m[field] = on;
          b.classList.toggle("is-on", on);
          b.setAttribute("aria-label", on ? onLabel : offLabel);
          b.setAttribute("aria-pressed", on ? "true" : "false");
          b.innerHTML = iconFn(on);
          state.homeStale[kind === "watchlist" ? "watchlist" : "favorites"] = true;
          if (kind === "watchlist") {
            var ids = state.library.watchlist || (state.library.watchlist = []);
            var i = ids.indexOf(m.id);
            if (on && i < 0) ids.unshift(m.id);
            if (!on && i >= 0) ids.splice(i, 1);
          }
        },
        function () {
          L.toast("Could not update. Is Lumex still running?");
        }
      );
    });
    return b;
  }

  var playDialogMovie = null;
  var playDialogReturn = null;

  function updatePlayDialog(m) {
    var resume = m && m.resumeSec > 0 ? m.resumeSec : 0;
    var time = L.player.fmt(resume);
    $("playDialogTitle").textContent = m.episode ? m.episode.show : m.title;
    $("playDialogText").textContent = "Resume from " + time + " or start from the beginning?";
    $("playDialogResume").textContent = "Resume " + time;
  }

  function openPlayDialog(m) {
    playDialogMovie = m;
    playDialogReturn = nav.current();
    updatePlayDialog(m);
    $("playDialog").hidden = false;
    nav.setScope($("playDialog"));
    nav.focus($("playDialogResume"));
  }

  function closePlayDialog(restore) {
    if ($("playDialog").hidden) return false;
    $("playDialog").hidden = true;
    playDialogMovie = null;
    var backTo = playDialogReturn;
    playDialogReturn = null;
    if (restore) {
      nav.setScope($("detail").hidden ? $("home") : $("detail"));
      if (backTo && document.body.contains(backTo)) nav.focus(backTo);
      else if (!$("detail").hidden) nav.focus($("detailActions").querySelector("[data-focus]"));
    }
    return true;
  }

  function onDetailPlay(m) {
    if (!m || !m.playable) return;
    if (m.resumeSec > 0) openPlayDialog(m);
    else play(m, 0, false);
  }

  function closeDetail() {
    cancelDetailPrefetchTimer();
    stopDetailBackdropRotation();
    preloadSeq += 1;
    var previous = state.detailStack.pop();
    if (previous && state.byId[previous]) {
      state.detailId = previous;
      renderDetail(state.byId[previous], false);
      nav.focus($("detailActions").querySelector("[data-focus]"));
      scheduleDetailPrefetch(state.byId[previous]);
      return;
    }
    cancelActiveDetailPrefetch(null);
    state.detailId = null;
    refreshStaleShelves(); // Watchlist and Favorites may have changed on the movie page.
    L.showScreen("home");
    restoreFocus(state.detailReturn);
  }

  function restoreFocus(key) {
    var el = key ? document.querySelector('#home [data-key="' + key.replace(/"/g, "") + '"]') : null;
    if (el && el.offsetParent !== null) {
      nav.focus(el);
      return;
    }
    var view = $("view" + state.tab.charAt(0).toUpperCase() + state.tab.slice(1));
    nav.focus((view && view.querySelector(".card")) || document.querySelector('[data-tab="' + state.tab + '"]'));
  }

  // ---------- Playback ----------

  function play(m, startSec, isResume) {
    var generation = ++playbackGeneration;
    var hostEpoch = epoch;
    cancelContinuePrewarm();
    cancelDetailPrefetchTimer();
    cancelFocusPrefetchTimer(m && m.id);
    if (prefetchedFocusId === (m && m.id)) prefetchedFocusId = null;
    stopDetailBackdropRotation();
    preloadSeq += 1;
    if (state.offline) {
      // The event stream can lag a reconnect by a few seconds, so ask the host before refusing.
      api.session().then(
        function () {
          if (hostEpoch !== epoch || generation !== playbackGeneration) return;
          setOffline(false);
          play(m, startSec, isResume);
        },
        function () {
          if (hostEpoch !== epoch || generation !== playbackGeneration) return;
          var alt = altHost();
          L.toast(
            alt
              ? alt.label + " is sharing. Switch to it in Settings."
              : "Lumex isn't sharing right now. Turn on TV access on your computer."
          );
        }
      );
      return;
    }
    cancelActiveDetailPrefetch(m.id);
    if (prefetchedDetailId === m.id) prefetchedDetailId = null;
    var from = state.detailId ? "detail" : "home";
    var focus = L.player.movieId ? playbackReturnFocus : nav.current();
    playbackReturnFocus = focus;
    var returnKey = focus && focus.getAttribute("data-key");
    var useResume = Boolean(isResume && startSec > 0);
    var baseline = progressRevision;
    L.player.open(
      m,
      useResume ? null : startSec || 0,
      function (_at, _ended, flushed, reports) {
        if (hostEpoch !== epoch || generation !== playbackGeneration) return;
        L.showScreen(from);
        if (focus && $(from).contains(focus) && focus.offsetParent !== null) nav.focus(focus);
        else if (from === "detail") nav.focus($("detailActions").querySelector("[data-focus]"));
        else restoreFocus(returnKey);
        if (from === "detail") scheduleDetailBackdropRotation();

        var changed = Object.keys(deferredProgress).map(function (id) { return state.byId[id]; }).filter(Boolean);
        if (changed.length || deferredContinue) {
          renderProgress(changed, changed.some(function (item) { return item.id === state.detailId; }),
            changed.some(function (item) { return Boolean(item.episode); }));
        }
        deferredProgress = Object.create(null);
        deferredContinue = false;

        // A missing progress event can mean a disconnected SSE stream or an unchanged host record.
        // Fall back to the snapshot's progress fields only, preserving cached metadata and the UI.
        function current() {
          return hostEpoch === epoch && generation === playbackGeneration && !L.player.movieId && !state.offline;
        }
        function missingProgress() {
          return Object.keys(reports || {}).filter(function (id) {
            var item = state.byId[id];
            var report = reports[id];
            if (!item || !(progressRevisions[id] > baseline)) return true;
            if (report.status === "ended") return !item.watched || item.resumeSec > 0;
            if (report.positionSec <= 5 && !item.resumeSec) return false;
            return Math.abs((item.resumeSec || 0) - report.positionSec) > 1;
          });
        }
        Promise.resolve(flushed).then(function () {
          if (!current() || !missingProgress().length) return;
          // SSE and the state POST use separate connections and can arrive in either order.
          return new Promise(function (resolve) { setTimeout(resolve, 250); });
        }).then(function () {
          if (!current()) return;
          var missing = missingProgress();
          if (!missing.length) return;
          var revision = progressRevision;
          return api.library().then(function (lib) {
            if (!current()) return;
            applyProgressUpdate({
              updates: lib.movies.filter(function (item) {
                return missing.indexOf(item.id) >= 0 && !(progressRevisions[item.id] > revision);
              }).map(function (item) {
                return { movieId: item.id, resumeSec: item.resumeSec, durationSec: item.durationSec, watched: item.watched };
              }),
              continueWatching: revision === progressRevision ? lib.continueWatching : undefined,
            });
          });
        }).catch(function () {});
      },
      nextEpisode,
      useResume ? { resumePoint: startSec } : undefined
    );
  }

  var playbackReturnFocus = null;

  /** Reloads library metadata and resume points after reconnect or TV wake, updating the visible screen. */
  function refreshSyncedLibrary() {
    if (L.player.movieId || state.offline || !state.library) return;
    var cur = document.activeElement;
    var activeKey = cur && !$("home").hidden ? cur.getAttribute("data-key") : null;
    loadLibrary()
      .then(function () {
        if (L.player.movieId || !state.library) return;
        renderHome();
        if (state.tab === "movies") renderMovies();
        if (state.tab === "search") renderSearch();
        if (!$("detail").hidden && state.detailId && state.byId[state.detailId]) {
          renderDetail(state.byId[state.detailId], true);
          nav.focus($("detailActions").querySelector("[data-focus]"));
        } else if (!$("home").hidden && state.tab === "home" && activeKey) {
          restoreFocus(activeKey);
        }
      })
      .catch(function () {});
  }

  // ---------- Settings and phone remote ----------

  function addressOf(server) {
    return String(server || "").replace(/^https?:\/\//, "");
  }

  function hostByServer(server) {
    var list = api.listHosts();
    for (var i = 0; i < list.length; i += 1) if (list[i].server === server) return list[i];
    return null;
  }

  function labelFor(server) {
    var host = hostByServer(server);
    return host ? host.label : addressOf(server);
  }

  function altHost() {
    return state.offline && state.altServer ? hostByServer(state.altServer) : null;
  }

  function hostButton(text, action, server, cls) {
    return h("button", { class: "btn" + (cls ? " " + cls : ""), type: "button", "data-focus": true, "data-host-action": action, "data-server": server, text: text });
  }

  function renderHosts() {
    var list = $("setHosts");
    var cur = document.activeElement;
    var keepAction = cur && list.contains(cur) ? cur.getAttribute("data-host-action") : null;
    var keepServer = keepAction ? cur.getAttribute("data-server") : null;
    list.innerHTML = "";
    api.listHosts().forEach(function (host) {
      var badge = null;
      if (host.active) badge = state.offline ? ["Not sharing", "is-off"] : ["Connected", "is-on"];
      else if (state.offline && state.altServer === host.server) badge = ["Sharing", "is-on"];
      var title = h("strong", null, [host.label, badge ? h("em", { class: "host-badge " + badge[1], text: badge[0] }) : null]);
      var detail = host.label !== host.address ? host.address : host.active ? "This TV is connected to this computer." : "Paired with this TV.";
      var actions = h("div", { class: "row-actions", "data-row": true }, [
        host.active ? null : hostButton("Switch", "switch", host.server, "btn-primary"),
        hostButton("Disconnect", "disconnect", host.server, "btn-danger"),
      ]);
      list.appendChild(h("div", { class: "settings-row host-row" + (host.active ? " is-active" : "") }, [h("div", null, [title, h("span", { text: detail })]), actions]));
    });
    if (keepAction) {
      var again = list.querySelector('[data-host-action="' + keepAction + '"][data-server="' + String(keepServer).replace(/"/g, "") + '"]');
      nav.focus(again || list.querySelector("[data-focus]") || $("setAddHost"));
    }
  }

  var subtitleSizes = [36, 46, 58];
  var subtitleSizeLabels = ["Small", "Medium", "Large"];

  function subtitleSizeIndex() {
    var index = subtitleSizes.indexOf(api.pref("subtitleSize", 46));
    return index < 0 ? 1 : index;
  }

  function renderSubtitleSettings() {
    $("setSubtitleSize").textContent = subtitleSizeLabels[subtitleSizeIndex()];
    $("setSubtitleColor").textContent = api.pref("subtitleYellow", false) === true ? "Yellow" : "White";
    var background = api.pref("subtitleBackground", false) === true;
    var button = $("setSubtitleBackground");
    button.textContent = background ? "On" : "Off";
    button.classList.toggle("is-on", background);
    button.setAttribute("aria-checked", background ? "true" : "false");
    L.player.applySubtitleAppearance($("subtitlePreview"));
  }

  function renderSettings() {
    renderHosts();
    var on = api.pref("directPlay", true);
    var sw = $("setDirect");
    sw.textContent = on ? "On" : "Off";
    sw.classList.toggle("is-on", on);
    sw.setAttribute("aria-checked", on ? "true" : "false");
    var fast = Boolean(api.pref("reducedMotion", defaultReducedMotion));
    var fastSw = $("setFastUi");
    fastSw.textContent = fast ? "On" : "Off";
    fastSw.classList.toggle("is-on", fast);
    fastSw.setAttribute("aria-checked", fast ? "true" : "false");
    renderSubtitleSettings();
  }

  var phoneReturn = null;

  function showPhoneQr() {
    phoneReturn = nav.current();
    var box = $("qrBox");
    box.innerHTML = "";
    $("qrNote").textContent = "Getting a code…";
    $("phoneDialog").hidden = false;
    nav.setScope($("phoneDialog"));
    nav.focus($("phoneDone"));
    api.invite(false).then(
      function (out) {
        if (!out || !out.ok || !out.qr) throw new Error("invite");
        var ns = "http://www.w3.org/2000/svg";
        var svg = document.createElementNS(ns, "svg");
        svg.setAttribute("viewBox", "0 0 " + out.qr.size + " " + out.qr.size);
        svg.setAttribute("width", "420");
        svg.setAttribute("height", "420");
        svg.setAttribute("shape-rendering", "crispEdges");
        var bg = document.createElementNS(ns, "rect");
        bg.setAttribute("width", String(out.qr.size));
        bg.setAttribute("height", String(out.qr.size));
        bg.setAttribute("fill", "#fff");
        var path = document.createElementNS(ns, "path");
        path.setAttribute("d", out.qr.path);
        path.setAttribute("fill", "#000");
        svg.appendChild(bg);
        svg.appendChild(path);
        box.appendChild(svg);
        $("qrNote").textContent = "The code works once and expires in a few minutes.";
      },
      function () {
        $("qrNote").textContent = "Could not get a code from Lumex. Try again in a moment.";
      }
    );
  }

  function closePhoneQr(cancel) {
    if ($("phoneDialog").hidden) return false;
    $("phoneDialog").hidden = true;
    if (cancel) api.invite(true).catch(function () {});
    L.showScreen(L.player.movieId ? "player" : "home");
    if (phoneReturn && document.body.contains(phoneReturn)) nav.focus(phoneReturn);
    return true;
  }

  // ---------- Events from the host (phone remote, revocation) ----------

  // A drop shorter than this (a reconnect, a network blip) does not show the banner.
  var OFFLINE_GRACE_MS = 3000;
  var offlineTimer = null;

  var ALT_PROBE_MS = 20000;
  var altTimer = null;

  function stopAltProbe() {
    clearTimeout(altTimer);
    altTimer = null;
    state.altServer = null;
  }

  function renderOfflineBanner() {
    var several = api.listHosts().length > 1;
    var alt = altHost();
    $("offlineTitle").textContent = several ? api.hostLabel + " isn't sharing right now" : "Lumex isn't sharing right now";
    $("offlineHint").textContent = alt
      ? alt.label + " is sharing. Switch to it in Settings."
      : "Turn on TV access on your computer. The TV reconnects by itself.";
    if (state.tab === "settings" && !$("home").hidden) renderHosts();
  }

  /** While offline, looks for another saved computer that is sharing, so Settings can offer it. Never switches. */
  function probeAlternates() {
    clearTimeout(altTimer);
    altTimer = null;
    if (!state.offline || api.listHosts().length < 2) return;
    var my = epoch;
    api.findOnlineHost({ exclude: api.server }).then(function (hit) {
      if (my !== epoch || !state.offline) return;
      state.altServer = hit ? hit.host.server : null;
      renderOfflineBanner();
      altTimer = setTimeout(probeAlternates, ALT_PROBE_MS);
    });
  }

  function setOffline(on) {
    clearTimeout(offlineTimer);
    offlineTimer = null;
    var was = state.offline;
    state.offline = on;
    $("offlineBanner").hidden = !on;
    if (on) {
      cancelDetailPrefetchTimer();
      cancelFocusPrefetchTimer();
      prefetchedDetailId = null;
      if (typeof api.clearMovieCache === "function") api.clearMovieCache();
      if (!was) {
        renderOfflineBanner();
        probeAlternates();
      }
    } else {
      stopAltProbe();
    }
    if (was && !on) {
      L.toast("Connected to " + (api.listHosts().length > 1 ? api.hostLabel : "Lumex") + " again.");
      if (state.tab === "settings" && !$("home").hidden) renderHosts();
      // The library and resume positions may have changed while sharing was off.
      refreshSyncedLibrary();
    }
  }

  function startEvents() {
    if (state.events) state.events.close();
    var server = api.server;
    var eventEpoch = epoch;
    state.events = api.events({
      open: function () {
        setOffline(false);
      },
      close: function () {
        if (state.offline || offlineTimer) return;
        offlineTimer = setTimeout(function () {
          setOffline(true);
        }, OFFLINE_GRACE_MS);
      },
      command: function (cmd) {
        if (cmd.type === "play") {
          var m = state.byId[cmd.movieId];
          if (m) {
            if (!$("phoneDialog").hidden) closePhoneQr(false);
            if (!$("playDialog").hidden) closePlayDialog(false);
            if (typeof cmd.startSec === "number") play(m, cmd.startSec, false);
            else play(m, m.resumeSec || 0, Boolean(m.resumeSec > 0));
          }
          return;
        }
        L.player.command(cmd);
      },
      progress: function (data) {
        if (eventEpoch === epoch) applyProgressUpdate(data);
      },
      phoneConnected: function (data) {
        closePhoneQr(false);
        L.toast((data && data.name ? data.name : "A phone") + " is now a remote for this TV.");
      },
      revoked: function () {
        unpaired("This TV was disconnected in Lumex.", server);
      },
    });
  }

  // ---------- Setup and pairing ----------

  var code = "";

  function renderCode() {
    var boxes = $("codeBoxes");
    boxes.innerHTML = "";
    for (var i = 0; i < 6; i += 1) {
      boxes.appendChild(h("span", { class: "code-box" + (i === code.length ? " is-next" : ""), text: code.charAt(i) || "" }));
    }
  }

  function setupStatus(text, tone) {
    var el = $("setupStatus");
    el.textContent = text || "";
    el.setAttribute("data-tone", tone || "");
  }

  /** Drops the live connection to the current computer: events, offline state, prefetch timers. */
  function stopConnection() {
    cancelDetailPrefetchTimer();
    cancelFocusPrefetchTimer();
    prefetchedDetailId = null;
    if (state.events) state.events.close();
    state.events = null;
    clearTimeout(offlineTimer);
    offlineTimer = null;
    stopAltProbe();
    state.offline = false;
    $("offlineBanner").hidden = true;
  }

  /** Forgets everything loaded from the current computer before connecting to another one (or none). */
  function resetSession() {
    epoch += 1;
    stopSearch();
    deferredProgress = Object.create(null);
    deferredContinue = false;
    progressRevisions = Object.create(null);
    stopConnection();
    stopDetailBackdropRotation();
    closePlayDialog(false);
    L.player.close(true);
    if (typeof api.clearMovieCache === "function") api.clearMovieCache();
    state.library = null;
    state.byId = {};
    state.session = null;
    state.detailId = null;
    state.detailReturn = null;
    state.detailStack = [];
    state.episodesByShow = {};
    state.homeStale = {};
    moviesRenderedKey = null;
  }

  /** Connects to a saved computer, dropping whatever the TV was showing from another one. */
  function connectTo(server) {
    resetSession();
    return start(server);
  }

  // Adding a computer from Settings keeps the current one connected until the new one is paired.
  var setupAdding = false;
  var setupLeadHtml = null;

  function hostPick(server, name, address) {
    return h("button", { class: "host-btn", type: "button", "data-focus": true, "data-server": server }, [
      h("span", { class: "host-btn-name", text: name }),
      name !== address ? h("span", { class: "host-btn-addr", text: address }) : null,
    ]);
  }

  function renderSavedHosts(hosts) {
    var list = $("savedHostList");
    list.innerHTML = "";
    hosts.forEach(function (host) {
      list.appendChild(hostPick(host.server, host.label, host.address));
    });
    $("savedHosts").hidden = !hosts.length;
  }

  // Setup keeps looking for a while, because people often open the TV app before they enable TV access.
  var SEARCH_ROUNDS = 10;
  var SEARCH_PAUSE_MS = 4000;
  var stopScan = null;
  var scanTimer = null;

  function stopSearch() {
    clearTimeout(scanTimer);
    if (stopScan) stopScan();
    stopScan = null;
  }

  function startSearch() {
    stopSearch();
    var list = $("foundHostList");
    var found = 0;
    var round = 0;
    list.innerHTML = "";
    $("foundTitle").textContent = "Looking for Lumex on your network…";
    function look() {
      round += 1;
      stopScan = api.discover(
        pendingServer,
        function (host) {
          var btn = hostPick(host.server, host.name, host.address);
          list.appendChild(btn);
          found += 1;
          $("foundTitle").textContent = "Found on your network";
          // Offer the first one, unless the user has already moved somewhere else.
          if (found === 1 && document.activeElement === $("searchAgain")) nav.focus(btn);
        },
        function () {
          stopScan = null;
          if (found) return;
          if (round < SEARCH_ROUNDS) scanTimer = setTimeout(look, SEARCH_PAUSE_MS);
          else $("foundTitle").textContent = "No Lumex found on your network.";
        }
      );
    }
    look();
  }

  function showServerStep(message, tone) {
    L.showScreen("setup");
    $("stepServer").hidden = false;
    $("stepCode").hidden = true;
    var hosts = setupAdding ? [] : api.listHosts();
    renderSavedHosts(hosts);
    $("setupCancel").hidden = !setupAdding;
    if (setupLeadHtml === null) setupLeadHtml = $("setupLead").innerHTML;
    if (setupAdding || hosts.length) {
      $("setupLead").textContent = "To add a computer, enable TV access in Lumex on it.";
    } else {
      $("setupLead").innerHTML = setupLeadHtml;
    }
    $("serverInput").value = setupAdding || hosts.length ? "" : addressOf(api.lastServer);
    setupStatus(message || "", tone || (message ? "error" : ""));
    nav.focus(hosts.length ? $("savedHostList").querySelector("[data-focus]") : $("searchAgain"));
    startSearch();
  }

  /** The pairing screen, with saved computers to pick from. Drops the current connection. */
  function showSetup(message) {
    stopConnection();
    setupAdding = false;
    showServerStep(message);
  }

  /** Settings → Add computer: pair another one while the current computer stays connected. */
  function showAddHost() {
    setupAdding = true;
    showServerStep();
  }

  function cancelAddHost() {
    stopSearch();
    setupAdding = false;
    L.showScreen("home");
    setTab("settings");
    nav.focus($("setAddHost"));
  }

  /** A saved computer picked on the Setup screen: stay here until it answers. */
  function connectSaved(server) {
    var label = labelFor(server);
    setupStatus("Connecting to " + label + "…");
    var my = epoch;
    api.checkHost(server).then(
      function () {
        if (my === epoch && !$("setup").hidden) connectTo(server);
      },
      function (err) {
        if (my !== epoch || $("setup").hidden) return;
        if (err && err.code === "unpaired") {
          api.removeHost(server);
          showServerStep(label + " no longer knows this TV. Choose it here to pair again.");
          return;
        }
        setupStatus(label + " isn't answering. Check that TV access is on. If its address changed, choose it under Found on your network.", "error");
      }
    );
  }

  var pendingServer = null;
  var LAN_ONLY = "The TV only connects on your home network, not through a web address. Enter the TV address shown in Lumex, like 192.168.1.20:47100.";

  function submitServer() {
    var server = api.normalizeServer($("serverInput").value);
    if (!server && api.isOutsideAddress($("serverInput").value)) {
      setupStatus(LAN_ONLY, "error");
      return;
    }
    if (!server) {
      setupStatus("Enter the address shown in Lumex, like 192.168.1.20:47100.", "error");
      return;
    }
    askForCode(server);
  }

  /** Checks that Lumex answers there, then asks for its pairing code. */
  function askForCode(server) {
    setupStatus("Connecting to Lumex…");
    api.probe(server).then(
      function () {
        if ($("setup").hidden) return;
        stopSearch();
        pendingServer = server;
        code = "";
        renderCode();
        $("stepServer").hidden = true;
        $("stepCode").hidden = false;
        setupStatus("Found Lumex at " + server.replace(/^https?:\/\//, "") + ".", "ok");
        nav.focus($("codeBoxes"));
      },
      function () {
        setupStatus("No Lumex at that address. Check that TV access is on and the TV is on the same network.", "error");
      }
    );
  }

  function submitCode() {
    if (code.length !== 6) {
      setupStatus("Type all 6 digits with the number keys.", "error");
      nav.focus($("codeBoxes"));
      return;
    }
    setupStatus("Pairing…");
    api.pair(pendingServer, code, "Samsung TV").then(
      function () {
        setupStatus("");
        setupAdding = false;
        connectTo(pendingServer);
      },
      function (err) {
        code = "";
        renderCode();
        var msg =
          err.code === "expired"
            ? "That code expired. Lumex shows a new one; type it here."
            : err.code === "rate_limited"
            ? "Too many tries. Wait a minute and try again."
            : "That code didn't work. Check the code in Lumex and try again.";
        setupStatus(msg, "error");
        nav.focus($("codeBoxes"));
      }
    );
  }

  function onSetupKey(name) {
    if ($("setup").hidden) return false;
    if (!$("stepCode").hidden) {
      if (/^digit/.test(name)) {
        if (code.length < 6) code += name.slice(5);
        renderCode();
        if (code.length === 6) {
          nav.focus($("pairBtn"));
          submitCode();
        }
        return true;
      }
      if (name === "back") {
        if (code.length) {
          code = code.slice(0, -1);
          renderCode();
        } else {
          showServerStep();
        }
        return true;
      }
      return false;
    }
    if (name === "enter" && document.activeElement === $("serverInput")) {
      // First Enter opens the TV keyboard; Enter on the keyboard's Done moves on.
      if ($("serverInput").value.trim()) submitServer();
      return false;
    }
    if (name === "back") {
      if (setupAdding) cancelAddHost();
      else exitApp();
      return true;
    }
    return false;
  }

  /**
   * The current computer stopped trusting this TV (or the user disconnected it). Forget only that
   * computer, then connect to another saved one that is sharing, or show Setup.
   */
  function unpaired(message, server) {
    if (server && server !== api.server) return; // A late answer from a computer the TV already left.
    api.forget();
    resetSession();
    resumeOrSetup(message);
  }

  function resumeOrSetup(message) {
    if (api.listHosts().length) {
      L.toast(message);
      start();
    } else {
      showSetup(message);
    }
  }

  function disconnectHost(server) {
    var label = labelFor(server);
    if (server !== api.server) {
      api.unpair(server).then(function () {
        L.toast("Disconnected from " + label + ".");
        renderHosts();
        nav.focus($("setHosts").querySelector("[data-focus]") || $("setAddHost"));
      });
      return;
    }
    stopConnection(); // So the host's goodbye does not read as a revocation.
    api.unpair(server).then(function () {
      resetSession();
      if (api.listHosts().length) resumeOrSetup("Disconnected from " + label + ".");
      else showSetup("This TV is disconnected. Enter a new pairing code to connect again.");
    });
  }

  function switchHost(server) {
    var label = labelFor(server);
    L.toast("Connecting to " + label + "…");
    var my = epoch;
    api.checkHost(server).then(
      function () {
        if (my === epoch) connectTo(server);
      },
      function (err) {
        if (my !== epoch) return;
        if (err && err.code === "unpaired") {
          api.removeHost(server);
          renderHosts();
          L.toast(label + " no longer knows this TV. Add it again to pair.");
        } else {
          L.toast(label + " isn't answering. Is TV access on?");
        }
      }
    );
  }

  // ---------- App keys ----------

  function exitApp() {
    try {
      window.tizen.application.getCurrentApplication().exit();
    } catch (e) {
      // Desktop browser: nothing to exit.
    }
  }

  function onAppKey(name) {
    if (!$("phoneDialog").hidden) {
      if (name === "back") return closePhoneQr(true);
      return false;
    }
    if (!$("playDialog").hidden) {
      if (name === "back") return closePlayDialog(true);
      return false;
    }
    if (!$("detail").hidden) {
      if (name === "back") {
        closeDetail();
        return true;
      }
      if (name === "play" || name === "playpause") {
        var m = state.byId[state.detailId];
        if (m && m.playable) onDetailPlay(m);
        return true;
      }
      return false;
    }
    if (!$("home").hidden) {
      if (name === "back") {
        var cur = nav.current();
        var inTabs = cur && cur.closest(".tabs");
        if (state.tab !== "home") {
          setTab("home", true);
          return true;
        }
        if (!inTabs) {
          nav.focus(document.querySelector('[data-tab="home"]'));
          resetPaneScroll($("shelves"));
          return true;
        }
        exitApp();
        return true;
      }
      if (name === "info" || name === "play" || name === "playpause") {
        var card = nav.current();
        var id = card && card.getAttribute("data-id");
        if (id && state.byId[id]) {
          if (name === "info") openDetail(id, card);
          else if (state.byId[id].playable) play(state.byId[id], state.byId[id].resumeSec || 0, Boolean(state.byId[id].resumeSec > 0));
          return true;
        }
      }
      if (name === "pagedown" || name === "pageup") {
        nav.move(name === "pagedown" ? "down" : "up");
        return true;
      }
      if (name === "down" && document.activeElement === $("searchInput")) {
        var first = $("searchGrid").querySelector(".card");
        if (first) nav.focus(first);
        return true;
      }
    }
    return false;
  }

  // ---------- Start ----------

  function startFailure(server, err, hostsBefore) {
    var hosts = api.listHosts();
    if (err && err.code === "unpaired") {
      return server ? labelFor(server) + " no longer knows this TV. Pair it again." : "This TV needs to be paired with Lumex again.";
    }
    if (!hosts.length) return hostsBefore ? "This TV needs to be paired with Lumex again." : "";
    if (server) return labelFor(server) + " isn't answering. Is TV access on?";
    if (hosts.length === 1) return "Lumex is not answering at " + hosts[0].address + ". Is TV access on?";
    return "None of your computers are sharing right now. Turn on TV access on one of them, then choose it here.";
  }

  /**
   * Connects to `server`, or (without one) to the first saved computer that answers: the last one used
   * first, then the others. Shows Setup only when none of them is sharing.
   */
  function start(server) {
    var my = epoch;
    var hostsBefore = api.listHosts().length;
    $("home").classList.add("is-loading");
    L.showScreen("home");
    var found = server
      ? api.checkHost(server).then(function (session) {
          return { host: { server: server }, session: session };
        })
      : api.findOnlineHost();
    return found
      .then(function (hit) {
        if (my !== epoch) throw { code: "stale" };
        if (!hit) throw { code: "none" };
        api.selectHost(hit.host.server);
        state.session = hit.session;
        return loadLibrary();
      })
      .then(function () {
        if (my !== epoch) return;
        $("home").classList.remove("is-loading");
        renderHome();
        setTab("home");
        startEvents();
        var first = $("shelves").querySelector(".card");
        if (first) nav.focus(first);
        else nav.focus(document.querySelector('[data-tab="home"]'));
      })
      .catch(function (err) {
        if (my !== epoch || (err && err.code === "stale")) return;
        if (server && err && err.code === "unpaired") api.removeHost(server);
        $("home").classList.remove("is-loading");
        showSetup(startFailure(server, err, hostsBefore));
      });
  }

  function bind() {
    nav.registerTvKeys();
    nav.onKey(onAppKey);
    nav.onKey(onSetupKey);
    api.onUnpaired(function (server) {
      unpaired("This TV was disconnected in Lumex.", server);
    });
    L.player.init();

    $("serverNext").addEventListener("click", submitServer);
    $("pairBtn").addEventListener("click", submitCode);
    $("changeServer").addEventListener("click", function () {
      showServerStep();
    });
    $("codeBoxes").addEventListener("click", function () {
      if (code.length === 6) submitCode();
    });

    Array.prototype.forEach.call(document.querySelectorAll("[data-tab]"), function (b) {
      b.addEventListener("click", function () {
        setTab(b.getAttribute("data-tab"));
        if (b.getAttribute("data-tab") === "search") nav.focus($("searchInput"));
      });
      b.addEventListener("focus", function () {
        cancelFocusPrefetchTimer();
        if (state.tab === "home") resetPaneScroll($("shelves"));
      });
    });
    document.querySelector('[data-action="phone"]').addEventListener("click", showPhoneQr);
    $("setPhone").addEventListener("click", showPhoneQr);
    $("phoneDone").addEventListener("click", function () {
      closePhoneQr(true);
    });
    $("playDialogResume").addEventListener("click", function () {
      var m = playDialogMovie;
      closePlayDialog(true);
      if (m) play(m, m.resumeSec || 0, Boolean(m.resumeSec > 0));
    });
    $("playDialogRestart").addEventListener("click", function () {
      var m = playDialogMovie;
      closePlayDialog(true);
      if (m) play(m, 0, false);
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-sort]"), function (b) {
      b.addEventListener("click", function () {
        state.sort = b.getAttribute("data-sort");
        renderMovies();
      });
    });
    var searchTimer = null;
    $("searchInput").addEventListener("input", function () {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(renderSearch, 200);
    });
    $("setSubtitleSize").addEventListener("click", function () {
      api.setPref("subtitleSize", subtitleSizes[(subtitleSizeIndex() + 1) % subtitleSizes.length]);
      renderSubtitleSettings();
    });
    $("setSubtitleColor").addEventListener("click", function () {
      api.setPref("subtitleYellow", api.pref("subtitleYellow", false) !== true);
      renderSubtitleSettings();
    });
    $("setSubtitleBackground").addEventListener("click", function () {
      api.setPref("subtitleBackground", api.pref("subtitleBackground", false) !== true);
      renderSubtitleSettings();
    });
    $("setDirect").addEventListener("click", function () {
      api.setPref("directPlay", !api.pref("directPlay", true));
      renderSettings();
    });
    $("setFastUi").addEventListener("click", function () {
      var next = !api.pref("reducedMotion", defaultReducedMotion);
      api.setPref("reducedMotion", next);
      applyReducedMotion(next);
      renderSettings();
    });
    $("setHosts").addEventListener("click", function (event) {
      var btn = event.target && typeof event.target.closest === "function" ? event.target.closest("[data-host-action]") : null;
      if (!btn) return;
      var server = btn.getAttribute("data-server");
      if (btn.getAttribute("data-host-action") === "switch") switchHost(server);
      else disconnectHost(server);
    });
    $("setAddHost").addEventListener("click", showAddHost);
    $("savedHostList").addEventListener("click", function (event) {
      var btn = event.target && typeof event.target.closest === "function" ? event.target.closest("[data-server]") : null;
      if (btn) connectSaved(btn.getAttribute("data-server"));
    });
    $("foundHostList").addEventListener("click", function (event) {
      var btn = event.target && typeof event.target.closest === "function" ? event.target.closest("[data-server]") : null;
      if (btn) askForCode(btn.getAttribute("data-server"));
    });
    $("searchAgain").addEventListener("click", startSearch);
    $("setupCancel").addEventListener("click", cancelAddHost);

    function cardFromEvent(event) {
      var t = event.target;
      return t && typeof t.closest === "function" ? t.closest(".card[data-id]") : null;
    }

    function onCardClick(event) {
      var card = cardFromEvent(event);
      if (!card) return;
      var id = card.getAttribute("data-id");
      var m = state.byId[id];
      if (!m) return;
      // Continue Watching plays straight away; the movie page is one press of Info away.
      if (card.hasAttribute("data-wide") || card.classList.contains("wide-card")) play(m, m.resumeSec || 0, Boolean(m.resumeSec > 0));
      else openDetail(id, card);
    }

    function onCardFocus(event) {
      var card = cardFromEvent(event);
      if (!card) return;
      var m = state.byId[card.getAttribute("data-id")];
      if (m) spotlight(m);
      if (card.hasAttribute("data-wide") || card.classList.contains("wide-card")) {
        scheduleFocusPrefetch(m);
      } else {
        cancelFocusPrefetchTimer();
      }
    }

    ["shelves", "moviesGrid", "searchGrid", "detailSimilar"].forEach(function (id) {
      var el = $(id);
      el.addEventListener("click", onCardClick);
      el.addEventListener("focus", onCardFocus, true);
    });

    if (typeof nav.onReveal === "function") {
      nav.onReveal(function () {
        scheduleVisibleImages();
      });
    }

    if (isOldTv) document.body.classList.add("is-old-tv");

    $("clock").textContent = clockText();
    setInterval(function () {
      $("clock").textContent = clockText();
    }, 15000);

    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        stopDetailBackdropRotation();
      } else {
        scheduleDetailBackdropRotation();
        refreshSyncedLibrary();
      }
    });

    applyReducedMotion(api.pref("reducedMotion", defaultReducedMotion));
    // The IndexedDB backup brings back saved computers when the TV dropped localStorage.
    api.restoreSettings().then(function () {
      document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        stopDetailBackdropRotation();
      } else {
        scheduleDetailBackdropRotation();
        refreshSyncedLibrary();
      }
    });

    applyReducedMotion(api.pref("reducedMotion", defaultReducedMotion));
      if (api.listHosts().length) start();
      else showSetup(api.droppedOutsideHost ? LAN_ONLY + " Then pair again." : "");
    });
  }

  bind();
})();
