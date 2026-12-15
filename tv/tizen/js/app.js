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
  };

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
  L.toast = function (text) {
    var t = $("toast");
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    t.textContent = text;
    if (t.hidden) {
      t.classList.remove("is-visible");
      t.hidden = false;
      if (!L.reducedMotion) void t.offsetWidth;
    }
    t.classList.add("is-visible");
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
        el.classList.remove("is-entering");
        void el.offsetWidth;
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

  function loadImage(img) {
    var path = img.getAttribute("data-src");
    if (!path) return;
    img.removeAttribute("data-src");
    api.image(path).then(function (url) {
      if (!url) return;
      img.onload = function () {
        img.classList.add("is-loaded");
      };
      img.src = url;
    });
  }

  function lazyImg(path, cls) {
    var img = h("img", { class: cls, alt: "" });
    if (!path) return img;
    img.setAttribute("data-src", path);
    if (observer) observer.observe(img);
    else loadImage(img);
    return img;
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
    return api.library().then(function (lib) {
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
    card.addEventListener("click", function () {
      openDetail(m.id, card);
    });
    card.addEventListener("focus", function () {
      spotlight(m);
    });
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
    var card = h("button", { class: "card wide-card", type: "button", "data-focus": true, "data-id": m.id, "data-key": rowKey + ":" + m.id, "aria-label": cardLabel(m) }, [
      frame,
      meta ? h("span", { class: "card-sub", text: meta }) : null,
    ]);
    // Continue Watching plays straight away; the movie page is one press of Info away.
    card.addEventListener("click", function () {
      play(m, m.resumeSec || 0);
    });
    card.addEventListener("focus", function () {
      spotlight(m);
    });
    return card;
  }

  function shelf(key, title, movies, wide) {
    if (!movies.length) return null;
    var track = h("div", { class: "shelf-track" + (wide ? " wide" : "") });
    movies.forEach(function (m) {
      track.appendChild(wide ? wideCard(m, key) : posterCard(m, key));
    });
    var scroller = h("div", { class: "shelf-scroller", "data-row": true, "data-scroll-x": "80" }, [track]);
    return h("section", { class: "shelf", "data-anchor": true, "data-shelf": key }, [h("h2", { class: "shelf-title", text: title }), scroller]);
  }

  // ---------- Home ----------

  function topGenres(movies, count) {
    var tally = {};
    movies.forEach(function (m) {
      (m.genres || []).forEach(function (g) {
        tally[g] = (tally[g] || 0) + 1;
      });
    });
    return Object.keys(tally)
      .filter(function (g) {
        return tally[g] >= 4;
      })
      .sort(function (a, b) {
        return tally[b] - tally[a];
      })
      .slice(0, count);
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

  function renderHome() {
    var lib = state.library;
    var movies = moviesOnly();
    var rows = [];
    state.homeStale = {};
    rows.push(shelf("continue", "Continue Watching", idsToMovies(lib.continueWatching), true));
    rows.push(shelf("shows", "TV Shows", showsUpNext(), false));
    rows.push(watchlistShelf());
    rows.push(shelf("added", "Recently Added", movies.slice().sort(byAddedDesc).slice(0, 30), false));
    rows.push(favoritesShelf(movies));
    rows.push(
      shelf(
        "rated",
        "Top Rated",
        movies
          .filter(function (m) {
            return m.rating >= 7.5;
          })
          .sort(function (a, b) {
            return b.rating - a.rating;
          })
          .slice(0, 30),
        false
      )
    );
    topGenres(movies, 5).forEach(function (g) {
      rows.push(
        shelf(
          "genre-" + g,
          g,
          movies
            .filter(function (m) {
              return (m.genres || []).indexOf(g) >= 0;
            })
            .slice(0, 30),
          false
        )
      );
    });
    var shelves = $("shelves");
    shelves.innerHTML = "";
    rows.forEach(function (r) {
      if (r) shelves.appendChild(r);
    });
    if (!shelves.children.length) {
      shelves.appendChild(h("p", { class: "empty", text: "Nothing is shared yet. In Lumex on your computer, choose what Web Sharing shows." }));
    }
  }

  /**
   * Rebuilds only the shelves the movie page changed (Watchlist, Favorites), in place, so the other rows
   * keep their scroll position, focus memory and loaded posters.
   */
  function refreshStaleShelves() {
    var stale = state.homeStale;
    state.homeStale = {};
    var shelves = $("shelves");
    if (shelves.querySelector(".empty")) {
      renderHome();
      return;
    }
    // Where each shelf goes if it is new: before the first of these that is on screen.
    var after = { watchlist: ["added", "favorites", "rated"], favorites: ["rated"] };
    [
      ["watchlist", watchlistShelf],
      ["favorites", favoritesShelf],
    ].forEach(function (entry) {
      var key = entry[0];
      if (!stale[key]) return;
      var fresh = entry[1](moviesOnly());
      var old = shelves.querySelector('[data-shelf="' + key + '"]');
      if (old && fresh) shelves.replaceChild(fresh, old);
      else if (old) shelves.removeChild(old);
      else if (fresh) {
        var next = null;
        after[key].forEach(function (k) {
          next = next || shelves.querySelector('[data-shelf="' + k + '"]');
        });
        if (!next) next = shelves.querySelector('[data-shelf^="genre-"]');
        shelves.insertBefore(fresh, next);
      }
    });
    if (!shelves.children.length) renderHome();
  }

  // ---------- Spotlight and backdrop ----------

  var spotTimer = null;
  var currentSpotlightId = null;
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
    api.image(path, true).then(function (url) {
      if (currentBackdrop !== path || !url) return;
      next.onload = function () {
        if (currentBackdrop !== path) return;
        next.classList.add("is-loaded");
        prev.classList.remove("is-loaded");
        backdropSide = backdropSide === "A" ? "B" : "A";
      };
      next.src = url;
    });
  }

  function metaLine(m) {
    var bits = [];
    if (m.episode) bits.push("S" + m.episode.season + " E" + m.episode.episode);
    if (m.year) bits.push(String(m.year));
    if (m.durationSec) bits.push(runtime(m.durationSec));
    if (m.rating) bits.push("★ " + m.rating.toFixed(1));
    if (m.genres && m.genres.length) bits.push(m.genres.slice(0, 3).join(", "));
    var line = h("div", { class: "meta" });
    bits.forEach(function (b, i) {
      if (i) line.appendChild(h("span", { class: "dot", text: "·" }));
      line.appendChild(h("span", { text: b }));
    });
    (m.badges || []).forEach(function (b) {
      line.appendChild(h("span", { class: "badge", text: b }));
    });
    if (m.watched) line.appendChild(h("span", { class: "badge badge-ok", text: "Watched" }));
    return line;
  }

  function titleBlock(target, m) {
    target.innerHTML = "";
    var text = h("h1", { class: "title-text", text: m.episode ? m.episode.show : m.title });
    target.appendChild(text);
    if (m.logoUrl && !m.episode) {
      api.image(m.logoUrl, true).then(function (url) {
        if (!url || !target.contains(text)) return;
        var img = h("img", { class: "title-logo", alt: m.title });
        img.onload = function () {
          if (target.contains(text)) target.replaceChild(img, text);
        };
        img.src = url;
      });
    }
  }

  function spotlight(m) {
    clearTimeout(spotTimer);
    if (state.tab !== "home" || $("home").hidden) return;
    spotTimer = setTimeout(function () {
      if (state.tab !== "home" || $("home").hidden) return;
      var spot = $("spotlight");
      var id = m && m.id;
      var changed = currentSpotlightId !== id;
      currentSpotlightId = id;
      titleBlock($("spotTitle"), m);
      var meta = $("spotMeta");
      meta.innerHTML = "";
      meta.appendChild(metaLine(m));
      $("spotOverview").textContent = m.episode && m.episode.title ? m.episode.title + (m.overview ? ". " + m.overview : "") : m.overview || m.tagline || "";
      if (changed && !L.reducedMotion) {
        spot.classList.remove("is-updating");
        void spot.offsetWidth;
        spot.onanimationend = function () {
          spot.classList.remove("is-updating");
        };
        spot.classList.add("is-updating");
      }
      setBackdrop(m.backdropUrl || m.cardBackdropUrl || null);
    }, 180);
  }

  // ---------- Movies grid and search ----------

  function fillGrid(grid, movies, key) {
    grid.innerHTML = "";
    movies.forEach(function (m) {
      grid.appendChild(posterCard(m, key));
    });
  }

  function renderMovies() {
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
    Array.prototype.forEach.call(document.querySelectorAll("[data-sort]"), function (b) {
      b.classList.toggle("is-on", b.getAttribute("data-sort") === state.sort);
    });
    $("moviesPane").scrollTop = 0;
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
  }

  // ---------- Tabs ----------

  function setTab(tab, focusTab) {
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll("[data-tab]"), function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-tab") === tab);
    });
    ["Home", "Movies", "Search", "Settings"].forEach(function (name) {
      $("view" + name).hidden = name.toLowerCase() !== tab;
    });
    $("home").classList.toggle("is-home-tab", tab === "home");
    if (tab === "movies") renderMovies();
    if (tab === "settings") renderSettings();
    if (tab !== "home") setBackdrop(null);
    if (focusTab) nav.focus(document.querySelector('[data-tab="' + tab + '"]'));
  }

  // ---------- Movie page ----------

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
    renderDetail(m);
    L.showScreen("detail");
    nav.focus($("detailActions").querySelector("[data-focus]"));
  }

  function renderDetail(m) {
    titleBlock($("detailTitle"), m);
    var meta = $("detailMeta");
    meta.innerHTML = "";
    meta.appendChild(metaLine(m));
    $("detailTagline").textContent = m.episode ? m.episode.title || "" : m.tagline || "";
    $("detailOverview").textContent = m.overview || "";
    var bd = $("detailBackdrop");
    bd.classList.remove("is-loaded");
    bd.removeAttribute("src");
    var art = m.backdropUrl || m.cardBackdropUrl;
    if (art) {
      api.image(art, true).then(function (url) {
        if (!url || state.detailId !== m.id) return;
        bd.onload = function () {
          bd.classList.add("is-loaded");
        };
        bd.src = url;
      });
    }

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
        h("button", { class: "btn btn-primary btn-lg", type: "button", "data-focus": true, onclick: function () { play(m, resume); } }, [
          playIcon(),
          resume ? "Resume" : "Play",
        ])
      );
      if (resume) {
        actions.appendChild(h("button", { class: "btn btn-lg", type: "button", "data-focus": true, text: "Start over", onclick: function () { play(m, 0); } }));
      }
    } else {
      actions.appendChild(h("p", { class: "unplayable", text: m.unplayableReason || "This file cannot be played on the TV." }));
    }
    if (state.session && !state.session.guest) {
      actions.appendChild(listToggle(m, "watchlist", "inWatchlist", "Watchlist", "On Watchlist"));
      actions.appendChild(listToggle(m, "favorite", "favorite", "Favorite", "Favorite ✓"));
    }

    var facts = $("detailFacts");
    facts.innerHTML = "";
    function fact(label, value) {
      if (!value) return;
      facts.appendChild(h("dt", { text: label }));
      facts.appendChild(h("dd", { text: value }));
    }
    var similar = $("detailSimilar");
    similar.innerHTML = "";
    var row = shelf("similar", "More Like This", moreLikeThis(m), false);
    if (row) similar.appendChild(row);
    $("detailPane").scrollTop = 0;

    fact("Director", m.director);
    fact("Cast", (m.cast || []).slice(0, 6).join(", "));
    if (m.episode) {
      var next = nextEpisode(m);
      fact("Next episode", next ? "S" + next.episode.season + " E" + next.episode.episode + (next.episode.title ? " · " + next.episode.title : "") : "");
    }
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

  function listToggle(m, kind, field, offLabel, onLabel) {
    var b = h("button", { class: "btn btn-lg", type: "button", "data-focus": true, text: m[field] ? onLabel : offLabel });
    b.addEventListener("click", function () {
      var on = !m[field];
      api.setListed(kind, m.id, on).then(
        function () {
          m[field] = on;
          b.textContent = on ? onLabel : offLabel;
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

  function closeDetail() {
    var previous = state.detailStack.pop();
    if (previous && state.byId[previous]) {
      state.detailId = previous;
      renderDetail(state.byId[previous]);
      nav.focus($("detailActions").querySelector("[data-focus]"));
      return;
    }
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

  function play(m, startSec) {
    if (state.offline) {
      // The event stream can lag a reconnect by a few seconds, so ask the host before refusing.
      api.session().then(
        function () {
          setOffline(false);
          play(m, startSec);
        },
        function () {
          L.toast("Lumex isn't sharing right now. Turn on Web Sharing on your computer.");
        }
      );
      return;
    }
    var from = state.detailId ? "detail" : "home";
    var returnKey = from === "home" && nav.current() ? nav.current().getAttribute("data-key") : state.detailReturn;
    L.player.open(
      m,
      startSec,
      function () {
        // Positions, Continue Watching and watched marks come back from the host's history.
        afterPlayback(from, returnKey);
      },
      nextEpisode
    );
  }

  function afterPlayback(from, returnKey) {
    loadLibrary()
      .catch(function () {
        return state.library;
      })
      .then(function () {
        renderHome();
        if (state.tab === "movies") renderMovies();
        if (state.tab === "search") renderSearch();
        if (from === "detail" && state.detailId && state.byId[state.detailId]) {
          renderDetail(state.byId[state.detailId]);
          L.showScreen("detail");
          nav.focus($("detailActions").querySelector("[data-focus]"));
        } else {
          state.detailId = null;
          L.showScreen("home");
          restoreFocus(returnKey);
        }
      });
  }

  // ---------- Settings and phone remote ----------

  function renderSettings() {
    $("setServer").textContent = (api.server || "").replace(/^https?:\/\//, "") + (state.session ? " · " + state.session.deviceName : "");
    var on = api.pref("directPlay", true);
    var sw = $("setDirect");
    sw.textContent = on ? "On" : "Off";
    sw.classList.toggle("is-on", on);
    sw.setAttribute("aria-checked", on ? "true" : "false");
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

  function setOffline(on) {
    clearTimeout(offlineTimer);
    offlineTimer = null;
    var was = state.offline;
    state.offline = on;
    $("offlineBanner").hidden = !on;
    if (was && !on) {
      L.toast("Connected to Lumex again.");
      // The library may have changed while sharing was off; refresh the data behind the screens.
      loadLibrary().catch(function () {});
    }
  }

  function startEvents() {
    if (state.events) state.events.close();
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
            play(m, cmd.startSec || 0);
          }
          return;
        }
        L.player.command(cmd);
      },
      phoneConnected: function (data) {
        closePhoneQr(false);
        L.toast((data && data.name ? data.name : "A phone") + " is now a remote for this TV.");
      },
      revoked: function () {
        unpaired("This TV was disconnected in Lumex.");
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

  function showSetup(message) {
    if (state.events) state.events.close();
    state.events = null;
    clearTimeout(offlineTimer);
    offlineTimer = null;
    state.offline = false;
    $("offlineBanner").hidden = true;
    L.showScreen("setup");
    $("stepServer").hidden = false;
    $("stepCode").hidden = true;
    $("serverInput").value = (api.lastServer || "").replace(/^https?:\/\//, "");
    setupStatus(message || "", message ? "error" : "");
    nav.focus($("serverInput").value ? $("serverNext") : $("serverInput"));
  }

  var pendingServer = null;

  function submitServer() {
    var server = api.normalizeServer($("serverInput").value);
    if (!server) {
      setupStatus("Enter the address shown in Lumex, like 192.168.1.20:47100.", "error");
      return;
    }
    setupStatus("Looking for Lumex…");
    api.probe(server).then(
      function () {
        pendingServer = server;
        code = "";
        renderCode();
        $("stepServer").hidden = true;
        $("stepCode").hidden = false;
        setupStatus("Found Lumex at " + server.replace(/^https?:\/\//, "") + ".", "ok");
        nav.focus($("codeBoxes"));
      },
      function () {
        setupStatus("No Lumex at that address. Check that Web Sharing is on and the TV is on the same network.", "error");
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
        start();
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
          showSetup();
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
      exitApp();
      return true;
    }
    return false;
  }

  function unpaired(message) {
    api.forget();
    state.library = null;
    L.player.close(true);
    showSetup(message || "Pair this TV with Lumex again.");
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
    if (!$("detail").hidden) {
      if (name === "back") {
        closeDetail();
        return true;
      }
      if (name === "play" || name === "playpause") {
        var m = state.byId[state.detailId];
        if (m && m.playable) play(m, m.resumeSec || 0);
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
          $("shelves").scrollTop = 0;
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
          else if (state.byId[id].playable) play(state.byId[id], state.byId[id].resumeSec || 0);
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

  function start() {
    $("home").classList.add("is-loading");
    L.showScreen("home");
    return api
      .session()
      .then(function (session) {
        if (!session || !session.paired) throw { code: "unpaired" };
        if (session.role !== "player") throw { code: "role" };
        state.session = session;
        return loadLibrary();
      })
      .then(function () {
        $("home").classList.remove("is-loading");
        renderHome();
        setTab("home");
        startEvents();
        var first = $("shelves").querySelector(".card");
        if (first) nav.focus(first);
        else nav.focus(document.querySelector('[data-tab="home"]'));
      })
      .catch(function (err) {
        if (err && (err.code === "unpaired" || err.code === "role")) {
          unpaired("This TV needs to be paired with Lumex again.");
          return;
        }
        showSetup("Lumex is not answering at " + (api.server || "").replace(/^https?:\/\//, "") + ". Is Web Sharing on?");
      });
  }

  function bind() {
    nav.registerTvKeys();
    nav.onKey(onAppKey);
    nav.onKey(onSetupKey);
    api.onUnpaired(function () {
      unpaired("This TV was disconnected in Lumex.");
    });
    L.player.init();

    $("serverNext").addEventListener("click", submitServer);
    $("pairBtn").addEventListener("click", submitCode);
    $("changeServer").addEventListener("click", function () {
      showSetup();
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
        if (state.tab === "home") $("shelves").scrollTop = 0;
      });
    });
    document.querySelector('[data-action="phone"]').addEventListener("click", showPhoneQr);
    $("setPhone").addEventListener("click", showPhoneQr);
    $("phoneDone").addEventListener("click", function () {
      closePhoneQr(true);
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
    $("setDirect").addEventListener("click", function () {
      api.setPref("directPlay", !api.pref("directPlay", true));
      renderSettings();
    });
    $("setUnpair").addEventListener("click", function () {
      api
        .unpair()
        .catch(function () {})
        .then(function () {
          unpaired("This TV is disconnected. Enter a new pairing code to connect again.");
        });
    });

    $("clock").textContent = clockText();
    setInterval(function () {
      $("clock").textContent = clockText();
    }, 15000);

    if (L.reducedMotion) document.body.classList.add("reduced-motion");
    if (api.paired) start();
    else showSetup();
  }

  bind();
})();
