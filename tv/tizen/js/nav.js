/*
 * Lumex TV: remote-control keys and spatial (D-pad) focus navigation.
 * Focusable elements carry [data-focus]. Elements inside a [data-row] move left/right within the row
 * and the row remembers its last focused item, so Up/Down returns to where you were.
 *
 * Common moves skip the geometric search: Left/Right walks DOM siblings, Up/Down between shelves
 * ([data-anchor] siblings holding one [data-row]) measures only the target row, and Up/Down in a
 * .poster-grid jumps by the cached column count (Left/Right stays in the card's row). Everything else
 * falls back to search().
 */
(function () {
  "use strict";

  var L = (window.Lumex = window.Lumex || {});

  var KEYS = {
    37: "left",
    38: "up",
    39: "right",
    40: "down",
    13: "enter",
    10009: "back", // Samsung Return
    8: "back", // Backspace (desktop browser)
    27: "back", // Escape (desktop browser)
    10252: "playpause",
    415: "play",
    19: "pause",
    413: "stop",
    417: "forward",
    412: "rewind",
    457: "info",
    427: "pageup", // Channel up
    428: "pagedown", // Channel down
    403: "red",
    404: "green",
    405: "yellow",
    406: "blue",
  };

  /** Keys the TV only delivers to the app once registered (arrows, Enter and Return need nothing). */
  var REGISTER = [
    "MediaPlayPause",
    "MediaPlay",
    "MediaPause",
    "MediaStop",
    "MediaFastForward",
    "MediaRewind",
    "Info",
    "ChannelUp",
    "ChannelDown",
    "ColorF0Red",
    "ColorF1Green",
    "ColorF2Yellow",
    "ColorF3Blue",
    "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
  ];

  function registerTvKeys() {
    var input = window.tizen && window.tizen.tvinputdevice;
    if (!input) return;
    REGISTER.forEach(function (name) {
      try {
        input.registerKey(name);
      } catch (e) {
        // Not on this model's remote.
      }
    });
  }

  function keyName(event) {
    var code = event.keyCode;
    if (KEYS[code]) return KEYS[code];
    if (code >= 48 && code <= 57) return "digit" + (code - 48);
    if (event.key === " ") return "playpause";
    return null;
  }

  // ---------- Geometry ----------

  function isVisible(el) {
    return Boolean(visibleRect(el));
  }

  /** The element's rect if it is focusable on screen, else null. One measurement. */
  function visibleRect(el) {
    if (el.disabled || el.offsetParent === null) return null;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  }

  function firstVisible(list) {
    for (var i = 0; i < list.length; i += 1) {
      if (isVisible(list[i])) return list[i];
    }
    return null;
  }

  function center(r) {
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function score(dir, from, to) {
    var a = center(from);
    var b = center(to);
    var primary;
    var cross;
    if (dir === "left") {
      if (to.right > from.left + 2 && b.x >= a.x) return Infinity;
      primary = Math.max(0, from.left - to.right);
      cross = Math.abs(a.y - b.y);
    } else if (dir === "right") {
      if (to.left < from.right - 2 && b.x <= a.x) return Infinity;
      primary = Math.max(0, to.left - from.right);
      cross = Math.abs(a.y - b.y);
    } else if (dir === "up") {
      if (to.bottom > from.top + 2 && b.y >= a.y) return Infinity;
      primary = Math.max(0, from.top - to.bottom);
      cross = Math.abs(a.x - b.x);
      // Overlapping columns win, so Up from a grid card lands right above it.
      if (to.right > from.left && to.left < from.right) cross *= 0.25;
    } else {
      if (to.top < from.bottom - 2 && b.y <= a.y) return Infinity;
      primary = Math.max(0, to.top - from.bottom);
      cross = Math.abs(a.x - b.x);
      if (to.right > from.left && to.left < from.right) cross *= 0.25;
    }
    return primary + cross * 2;
  }

  /**
   * A lower bound on score() for any item of a row with rect `box`, or Infinity when none can lie in that
   * direction. Rows only scroll sideways, so their items stay within the row vertically; sideways an item
   * may sit outside the row's box (scrolled away), so Left/Right gets no bound.
   */
  function bound(dir, from, box) {
    var a = center(from);
    if (dir === "up") return box.top >= a.y ? Infinity : Math.max(0, from.top - box.bottom);
    if (dir === "down") return box.bottom <= a.y ? Infinity : Math.max(0, box.top - from.bottom);
    return 0;
  }

  /** Scores candidates against `from` (already measured) into `pick`, measuring each once. */
  function consider(dir, from, current, candidates, pick) {
    for (var i = 0; i < candidates.length; i += 1) {
      var el = candidates[i];
      if (el === current) continue;
      var r = visibleRect(el);
      if (!r) continue;
      var s = score(dir, from, r);
      if (s < pick.score) {
        pick.score = s;
        pick.el = el;
      }
    }
    return pick;
  }

  function best(dir, current, candidates) {
    return consider(dir, current.getBoundingClientRect(), current, candidates, { el: null, score: Infinity }).el;
  }

  /** Focusable without measuring: has [data-focus], is enabled and is rendered. */
  function isFocusable(el) {
    return Boolean(el && el.hasAttribute && el.hasAttribute("data-focus") && !el.disabled && el.offsetParent !== null);
  }

  function hasClass(el, name) {
    var c = el && el.className;
    return typeof c === "string" && (" " + c + " ").indexOf(" " + name + " ") >= 0;
  }

  /**
   * Left/Right by DOM siblings, no layout reads. Returns the target, null at the row's edge, or
   * undefined when the row is not a plain run of focusable siblings (then the full walk decides).
   */
  function siblingStep(dir, cur, row) {
    var prop = dir === "right" ? "nextElementSibling" : "previousElementSibling";
    if (!(prop in cur)) return undefined;
    for (var el = cur[prop]; el; el = el[prop]) {
      if (!el.hasAttribute("data-focus")) return undefined; // Mixed content or nested groups.
      if (isFocusable(el)) return el;
    }
    // Out of siblings: that is the row's edge only when this run of siblings is the whole row.
    for (var p = cur.parentNode; p !== row; p = p.parentNode) {
      if (!p || p.previousElementSibling || p.nextElementSibling) return undefined;
    }
    return null;
  }

  /** Left/Right inside a row: the next focusable in DOM order, checked against geometry. */
  function stepInRow(dir, cur, row) {
    var fast = siblingStep(dir, cur, row);
    if (fast !== undefined) return fast;
    var items = row.querySelectorAll("[data-focus]");
    var i = Array.prototype.indexOf.call(items, cur);
    var step = dir === "right" ? 1 : -1;
    var from = cur.getBoundingClientRect();
    for (var j = i + step; i >= 0 && j >= 0 && j < items.length; j += step) {
      var r = visibleRect(items[j]);
      if (!r) continue;
      if (score(dir, from, r) < Infinity) return items[j];
      break; // Wrapped or reordered: let geometry decide.
    }
    if (i >= 0 && (j < 0 || j >= items.length)) return null; // Row edge.
    return best(dir, cur, items);
  }

  /**
   * The item of `row` to land on coming vertically from `from`: its remembered item while that is still
   * scrolled into view, else the item nearest horizontally. Items run left to right, so a binary search
   * measures about log2(n) of them. Null when the row is hidden or nothing is visible.
   */
  function landInRow(from, row, items) {
    var box = row.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) return null;
    var last = row.lumexLast;
    if (last && row.contains(last)) {
      var lr = visibleRect(last);
      if (lr && lr.right > box.left && lr.left < box.right) return last;
    }
    var x = from.left + from.width / 2;
    var lo = 0;
    var hi = items.length - 1;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (items[mid].getBoundingClientRect().right < x) lo = mid + 1;
      else hi = mid;
    }
    var pick = null;
    var dist = Infinity;
    for (var i = Math.max(0, lo - 1); i <= lo + 1 && i < items.length; i += 1) {
      var r = visibleRect(items[i]);
      if (!r) continue;
      var d = Math.abs(r.left + r.width / 2 - x);
      if (d < dist) {
        dist = d;
        pick = items[i];
      }
    }
    return pick;
  }

  /** Up/Down from a shelf row to the next shelf holding focusables, or null to search instead. */
  function shelfStep(dir, cur, row) {
    var anchor = row.closest("[data-anchor]");
    if (!anchor || anchor.querySelector("[data-row]") !== row) return null;
    var prop = dir === "down" ? "nextElementSibling" : "previousElementSibling";
    if (!(prop in anchor)) return null;
    // Focusables outside the row (a "See all" button) are for search() to weigh.
    if (anchor.querySelectorAll("[data-focus]").length !== row.querySelectorAll("[data-focus]").length) return null;
    for (var sib = anchor[prop]; sib; sib = sib[prop]) {
      if (!sib.hasAttribute("data-anchor")) return null;
      var items = sib.querySelectorAll("[data-focus]");
      if (!items.length || sib.offsetParent === null) continue; // Nothing focusable there: skip it.
      var target = sib.querySelector("[data-row]");
      if (!target || target.querySelectorAll("[data-focus]").length !== items.length) return null;
      return landInRow(cur.getBoundingClientRect(), target, items);
    }
    return null;
  }

  /** Columns of a wrapped .poster-grid, cached until its width or card count changes. */
  function gridCols(grid) {
    var kids = grid.children;
    var key = kids.length + ":" + grid.offsetWidth;
    if (grid.lumexColsKey === key) return grid.lumexCols;
    var top = kids[0].offsetTop;
    var half = (kids[0].offsetHeight || 2) / 2;
    var cols = 1;
    while (cols < kids.length && Math.abs(kids[cols].offsetTop - top) < half) cols += 1;
    grid.lumexColsKey = key;
    grid.lumexCols = cols;
    return cols;
  }

  /** Up/Down inside a .poster-grid by ±columns, or null to search instead (leaving the grid). */
  function gridStep(dir, cur) {
    var grid = cur.parentNode;
    if (!hasClass(grid, "poster-grid") || !grid.children) return null;
    var kids = grid.children;
    var i = Array.prototype.indexOf.call(kids, cur);
    if (i < 0) return null;
    var cols = gridCols(grid);
    var j = dir === "down" ? i + cols : i - cols;
    if (j < 0) return null;
    if (j >= kids.length) {
      // A shorter last row below this one: land on its last card.
      var lastRowStart = Math.floor((kids.length - 1) / cols) * cols;
      if (i >= lastRowStart) return null;
      j = kids.length - 1;
    }
    return isFocusable(kids[j]) ? kids[j] : null;
  }

  /**
   * Left/Right inside a .poster-grid: the neighbouring card in the same visual row, null at the row's
   * edge, or undefined when `cur` is not a grid card. Never leaves the row, so geometry can't pick a
   * card or button above.
   */
  function gridSideStep(dir, cur) {
    var grid = cur.parentNode;
    if (!hasClass(grid, "poster-grid") || !grid.children) return undefined;
    var kids = grid.children;
    var i = Array.prototype.indexOf.call(kids, cur);
    if (i < 0) return undefined;
    var cols = gridCols(grid);
    var j = dir === "right" ? i + 1 : i - 1;
    if (j < 0 || j >= kids.length || Math.floor(j / cols) !== Math.floor(i / cols)) return null;
    return isFocusable(kids[j]) ? kids[j] : null;
  }

  /**
   * Geometric move without measuring everything: rows are measured as a whole first, and only rows that
   * could still beat the best candidate so far have their items measured.
   */
  function search(dir, cur, row) {
    var from = cur.getBoundingClientRect();
    var all = scopeEl.querySelectorAll("[data-focus]");
    var loose = [];
    var byRow = [];
    for (var i = 0; i < all.length; i += 1) {
      var el = all[i];
      var r = el.closest("[data-row]");
      if (!r) loose.push(el);
      else if (r !== row && !(row && row.contains(r))) {
        if (!r.lumexItems) {
          r.lumexItems = [];
          byRow.push(r);
        }
        r.lumexItems.push(el);
      }
    }
    var rows = [];
    byRow.forEach(function (r) {
      var items = r.lumexItems;
      r.lumexItems = null;
      if (row && r.contains(row)) {
        // An outer row around the current one: its own items compete individually.
        Array.prototype.push.apply(loose, items);
        return;
      }
      var box = r.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0)) return; // Hidden view or screen.
      var lb = bound(dir, from, box);
      if (lb < Infinity) rows.push({ row: r, box: box, items: items, bound: lb });
    });
    rows.sort(function (x, y) {
      return x.bound - y.bound;
    });
    var pick = consider(dir, from, cur, loose, { el: null, score: Infinity, box: null });
    for (var k = 0; k < rows.length && rows[k].bound < pick.score; k += 1) {
      var before = pick.el;
      consider(dir, from, cur, rows[k].items, pick);
      if (pick.el !== before) pick.box = rows[k].box;
    }
    var target = pick.el;
    if (!target) return null;
    var targetRow = target.closest("[data-row]");
    var last = targetRow && targetRow !== row ? targetRow.lumexLast : null;
    if (last && last !== target && targetRow.contains(last)) {
      var lr = visibleRect(last);
      var rr = pick.box || targetRow.getBoundingClientRect();
      if (lr && lr.right > rr.left && lr.left < rr.right) target = last;
    }
    return target;
  }

  // ---------- Scrolling ----------

  // Containers with a direct [data-scroll-track] child scroll by GPU-composited translate3d() with a
  // CSS transition (zero main-thread rAF repaints on Tizen 3.0). Containers without a track keep
  // native scrollLeft/scrollTop. L.reducedMotion is read dynamically so Settings toggles work live.
  var SCROLL_MS = 120;
  var TRACK_SETTLE_MS = 170;

  /** Direct [data-scroll-track] child of a scroll container, or null for native scrolling. */
  function scrollTrack(el) {
    var first = el && (el.firstElementChild || (el.children && el.children[0]));
    return first && typeof first.hasAttribute === "function" && first.hasAttribute("data-scroll-track") ? first : null;
  }

  /** Static content coordinate of `el` relative to `track`, unaffected by CSS transform mid-glide. */
  function offsetWithin(el, track, axis) {
    var prop = axis === "x" ? "offsetLeft" : "offsetTop";
    var total = 0;
    var node = el;
    while (node && node !== track) {
      total += node[prop] || 0;
      node = node.offsetParent;
    }
    return total;
  }

  function applyTrackTransform(container, track, x, y) {
    container.lumexScrollX = x;
    container.lumexScrollY = y;
    var t = "translate3d(" + -x + "px, " + -y + "px, 0)";
    if (track.style) {
      track.style.webkitTransform = t;
      track.style.transform = t;
    }
  }

  function animateTrack(container, track, axis, target, done) {
    var prevX = container.lumexScrollX || 0;
    var prevY = container.lumexScrollY || 0;
    var nextX = axis === "x" ? target : prevX;
    var nextY = axis === "y" ? target : prevY;
    var moved = Math.abs(nextX - prevX) >= 1 || Math.abs(nextY - prevY) >= 1;
    clearTimeout(container.lumexTrackTimer);
    container.lumexTrackTimer = null;
    if (moved) applyTrackTransform(container, track, nextX, nextY);
    if (!moved || L.reducedMotion) {
      done();
      return;
    }
    container.lumexTrackTimer = setTimeout(function () {
      container.lumexTrackTimer = null;
      done();
    }, TRACK_SETTLE_MS);
  }

  function resetScroll(el) {
    if (!el) return;
    if (el.lumexAnimscrollLeft) el.lumexAnimscrollLeft.cancel();
    if (el.lumexAnimscrollTop) el.lumexAnimscrollTop.cancel();
    clearTimeout(el.lumexTrackTimer);
    el.lumexTrackTimer = null;
    el.lumexAnchor = null;
    el.lumexGoal = 0;
    el.scrollLeft = 0;
    el.scrollTop = 0;
    var track = scrollTrack(el);
    if (track) applyTrackTransform(el, track, 0, 0);
  }

  /** Where `el` is scrolling to: a running animation's target, else its current position. */
  function scrollGoal(el, prop) {
    var a = el["lumexAnim" + prop];
    return a && !a.finished ? a.target : el[prop];
  }

  /** Scrolls el[prop] to target; done() runs once it has settled, been replaced or yielded. */
  function animateScroll(el, prop, target, done) {
    var slot = "lumexAnim" + prop;
    var prev = el[slot];
    if (prev) prev.cancel();
    // Read now, after focus(): Chromium 47 ignores preventScroll, so focusing may already have nudged
    // this scroller natively. The target was measured in content coordinates, so it is still right.
    var start = el[prop];
    if (Math.abs(target - start) < 1 || L.reducedMotion || !window.requestAnimationFrame) {
      if (Math.abs(target - start) >= 1) el[prop] = target;
      done();
      return;
    }
    var anim = { target: target, finished: false };
    anim.cancel = function () {
      if (anim.finished) return;
      anim.finished = true;
      if (el[slot] === anim) el[slot] = null;
      done();
    };
    el[slot] = anim;
    var t0 = null;
    var written = start;
    function step(ts) {
      if (anim.finished) return;
      // Someone else scrolled it (app.js resetting scrollTop = 0, say): theirs wins.
      if (Math.abs(el[prop] - written) > 1.5) return anim.cancel();
      if (t0 === null) t0 = ts;
      var p = Math.min(1, (ts - t0) / SCROLL_MS);
      written = Math.round(start + (target - start) * (1 - Math.pow(1 - p, 3)));
      el[prop] = written;
      if (p < 1) window.requestAnimationFrame(step);
      else anim.cancel();
    }
    window.requestAnimationFrame(step);
  }

  /**
   * Measures what reveal(el) needs to scroll, writing nothing. focus() calls it before moving focus, so
   * the reads hit the layout of the last frame instead of forcing a style recalc for the :focus change.
   */
  function planReveal(el) {
    var plan = { el: el, x: null, y: null, sx: null, sy: null };
    var row = el.closest("[data-scroll-x]");
    if (row) {
      var pad = Number(row.getAttribute("data-scroll-x")) || 0;
      var xTrack = scrollTrack(row);
      if (xTrack) {
        plan.sx = row;
        var left = offsetWithin(el, xTrack, "x");
        var ew = el.offsetWidth || 0;
        var rw = row.clientWidth || row.offsetWidth || 0;
        var curX = row.lumexScrollX || 0;
        if (left - pad < curX || left + ew + pad > curX + rw) {
          var maxX = Math.max(0, (xTrack.offsetWidth || 0) - rw);
          var tx = Math.max(0, Math.round(left - pad));
          if (maxX >= 0 && tx > maxX) tx = maxX;
          plan.x = { el: row, track: xTrack, target: tx };
        }
      } else {
        var rr = row.getBoundingClientRect();
        var er = el.getBoundingClientRect();
        var nLeft = er.left - rr.left + row.scrollLeft;
        var goal = scrollGoal(row, "scrollLeft");
        if (nLeft - pad < goal || nLeft + er.width + pad > goal + rr.width) {
          plan.x = { el: row, target: Math.max(0, Math.round(nLeft - pad)) };
        }
      }
    }
    var pane = el.closest("[data-scroll-y]");
    if (pane) {
      var anchor = el.closest("[data-anchor]") || el;
      var yTrack = scrollTrack(pane);
      if (yTrack) {
        plan.sy = pane;
        var curY = pane.lumexScrollY || 0;
        if (anchor.hasAttribute("data-anchor-top")) {
          plan.y = { el: pane, track: yTrack, target: 0, anchor: null };
        } else if (
          anchor !== el &&
          pane.lumexAnchor === anchor &&
          pane.lumexGoal === curY &&
          pane.lumexAnchorTop === anchor.offsetTop
        ) {
          // Same shelf as last time, and neither the pane nor the shelf has moved since: already in place.
        } else {
          var yOff = Number(pane.getAttribute("data-scroll-y")) || 0;
          var top = offsetWithin(anchor, yTrack, "y");
          var ah = anchor.offsetHeight || 0;
          var ph = pane.clientHeight || pane.offsetHeight || 0;
          if (anchor !== el || top - yOff < curY || top + ah > curY + ph) {
            var maxY = Math.max(0, (yTrack.offsetHeight || 0) - ph);
            var ty = Math.max(0, Math.round(top - yOff));
            if (maxY >= 0 && ty > maxY) ty = maxY;
            plan.y = { el: pane, track: yTrack, target: ty, anchor: anchor === el ? null : anchor };
            if (anchor !== el) plan.y.anchorTop = anchor.offsetTop;
          }
        }
      } else {
        var paneGoal = scrollGoal(pane, "scrollTop");
        if (anchor.hasAttribute("data-anchor-top")) {
          plan.y = { el: pane, target: 0, anchor: null };
        } else if (
          anchor !== el &&
          pane.lumexAnchor === anchor &&
          pane.lumexGoal === paneGoal &&
          pane.lumexAnchorTop === anchor.offsetTop
        ) {
          // Same shelf as last time, and neither the pane nor the shelf has moved since: already in place.
        } else {
          var offset = Number(pane.getAttribute("data-scroll-y")) || 0;
          var pr = pane.getBoundingClientRect();
          var ar = anchor.getBoundingClientRect();
          var nTop = ar.top - pr.top + pane.scrollTop;
          if (anchor !== el || nTop - offset < paneGoal || nTop + ar.height > paneGoal + pr.height) {
            var max = pane.scrollHeight - pane.clientHeight;
            var target = Math.max(0, Math.round(nTop - offset));
            if (max >= 0 && target > max) target = max;
            plan.y = { el: pane, target: target, anchor: anchor === el ? null : anchor };
            if (anchor !== el) plan.y.anchorTop = anchor.offsetTop;
          }
        }
      }
    }
    return plan;
  }

  var revealListeners = [];
  var revealSeq = 0;

  function notifyReveal(el) {
    var list = revealListeners.slice();
    for (var i = 0; i < list.length; i += 1) {
      try {
        list[i](el);
      } catch (e) {
        if (window.console) window.console.error(e);
      }
    }
  }

  /** Runs a plan's scrolls; reveal listeners hear about it once they have settled. */
  function applyReveal(plan) {
    var seq = (revealSeq += 1);
    var pending = 1;
    function settled() {
      pending -= 1;
      if (pending === 0 && seq === revealSeq) notifyReveal(plan.el);
    }
    if (plan.x) {
      pending += 1;
      if (plan.x.track) animateTrack(plan.x.el, plan.x.track, "x", plan.x.target, settled);
      else animateScroll(plan.x.el, "scrollLeft", plan.x.target, settled);
    }
    if (plan.y) {
      pending += 1;
      plan.y.el.lumexAnchor = plan.y.anchor;
      plan.y.el.lumexAnchorTop = plan.y.anchorTop;
      plan.y.el.lumexGoal = plan.y.target;
      if (plan.y.track) animateTrack(plan.y.el, plan.y.track, "y", plan.y.target, settled);
      else animateScroll(plan.y.el, "scrollTop", plan.y.target, settled);
    }
    settled();
  }

  /** Keeps the focused element in view: rows scroll sideways, screens scroll vertically. */
  function reveal(el) {
    if (el) applyReveal(planReveal(el));
  }

  /** fn(el) runs whenever an element has been revealed and its scrolling has settled. */
  function onReveal(fn) {
    revealListeners.push(fn);
    return function () {
      var i = revealListeners.indexOf(fn);
      if (i >= 0) revealListeners.splice(i, 1);
    };
  }

  // ---------- Focus ----------

  var scopeEl = document.body;

  function focus(el) {
    if (!el) return false;
    var plan = planReveal(el);
    try {
      el.focus({ preventScroll: true });
    } catch (e) {
      el.focus();
    }
    // Chromium 47 ignores preventScroll and may native-scroll overflow:hidden containers on focus().
    // Zeroing scrollLeft/scrollTop synchronously before paint keeps transform-based tracks glitch-free.
    if (plan.sx && plan.sx.scrollLeft) plan.sx.scrollLeft = 0;
    if (plan.sy && plan.sy.scrollTop) plan.sy.scrollTop = 0;
    var row = el.closest("[data-row]");
    if (row) row.lumexLast = el;
    applyReveal(plan);
    return true;
  }

  function current() {
    var el = document.activeElement;
    return el && el !== document.body && scopeEl.contains(el) && el.hasAttribute("data-focus") ? el : null;
  }

  function move(dir) {
    var cur = current();
    if (!cur) return focus(scopeEl.querySelector("[data-autofocus]") || firstVisible(scopeEl.querySelectorAll("[data-focus]")));
    var row = cur.closest("[data-row]");
    if (row && (dir === "left" || dir === "right")) return focus(stepInRow(dir, cur, row));
    if (!row && (dir === "left" || dir === "right")) {
      var side = gridSideStep(dir, cur);
      if (side !== undefined) return side ? focus(side) : false;
    }
    var target = row ? shelfStep(dir, cur, row) : gridStep(dir, cur);
    if (target && !scopeEl.contains(target)) target = null;
    if (!target) target = search(dir, cur, row);
    if (!target) return false;
    return focus(target);
  }

  // ---------- Key dispatch ----------

  var handlers = [];

  /** Handlers run newest first; return true to consume the key. */
  function onKey(fn) {
    handlers.push(fn);
    return function () {
      var i = handlers.indexOf(fn);
      if (i >= 0) handlers.splice(i, 1);
    };
  }

  document.addEventListener("keydown", function (event) {
    var name = keyName(event);
    if (!name) return;
    var target = event.target;
    var typing = target && target.tagName === "INPUT";
    if (typing && (name === "back" && event.keyCode === 8)) return; // Backspace edits text
    if (typing && /^digit/.test(name)) return;
    for (var i = handlers.length - 1; i >= 0; i -= 1) {
      if (handlers[i](name, event) === true) {
        event.preventDefault();
        return;
      }
    }
    if (name === "left" || name === "right" || name === "up" || name === "down") {
      if (typing && (name === "left" || name === "right")) return; // caret moves in text
      event.preventDefault();
      move(name);
    } else if (name === "enter") {
      var el = current();
      if (el && el.tagName !== "INPUT") {
        event.preventDefault();
        el.click();
      }
    } else if (name === "back") {
      event.preventDefault();
    }
  });

  L.reducedMotion = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  L.nav = {
    registerTvKeys: registerTvKeys,
    onKey: onKey,
    move: move,
    focus: focus,
    reveal: reveal,
    onReveal: onReveal,
    resetScroll: resetScroll,
    current: current,
    /** Restricts focus to one screen or dialog. */
    setScope: function (el) {
      scopeEl = el || document.body;
    },
    get scope() {
      return scopeEl;
    },
  };
})();
