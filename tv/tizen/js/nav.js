/*
 * Lumex TV: remote-control keys and spatial (D-pad) focus navigation.
 * Focusable elements carry [data-focus]. Elements inside a [data-row] move left/right within the row
 * and the row remembers its last focused item, so Up/Down returns to where you were.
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

  /** Left/Right inside a row: the next focusable in DOM order, checked against geometry. */
  function stepInRow(dir, cur, row) {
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

  var animations = typeof WeakMap === "function" ? new WeakMap() : null;

  function animateScroll(el, prop, target) {
    target = Math.max(0, Math.round(target));
    var start = el[prop];
    if (Math.abs(target - start) < 1) return;
    if (L.reducedMotion || !animations) {
      el[prop] = target;
      return;
    }
    var token = {};
    animations.set(el, token);
    var t0 = null;
    var duration = 220;
    function step(ts) {
      if (animations.get(el) !== token) return;
      if (t0 === null) t0 = ts;
      var p = Math.min(1, (ts - t0) / duration);
      var eased = 1 - Math.pow(1 - p, 3);
      el[prop] = start + (target - start) * eased;
      if (p < 1) window.requestAnimationFrame(step);
    }
    window.requestAnimationFrame(step);
  }

  /** Keeps the focused element in view: rows scroll sideways, screens scroll vertically. */
  function reveal(el) {
    var row = el.closest("[data-scroll-x]");
    if (row) {
      var pad = Number(row.getAttribute("data-scroll-x")) || 0;
      var rr = row.getBoundingClientRect();
      var er = el.getBoundingClientRect();
      var left = er.left - rr.left + row.scrollLeft;
      var right = left + er.width;
      if (left - pad < row.scrollLeft || right + pad > row.scrollLeft + rr.width) {
        animateScroll(row, "scrollLeft", left - pad);
      }
    }
    var pane = el.closest("[data-scroll-y]");
    if (pane) {
      var anchor = el.closest("[data-anchor]") || el;
      var offset = Number(pane.getAttribute("data-scroll-y")) || 0;
      var pr = pane.getBoundingClientRect();
      var ar = anchor.getBoundingClientRect();
      var top = ar.top - pr.top + pane.scrollTop;
      if (anchor.hasAttribute("data-anchor-top")) {
        animateScroll(pane, "scrollTop", 0);
      } else if (anchor !== el || top - offset < pane.scrollTop || top + ar.height > pane.scrollTop + pr.height) {
        animateScroll(pane, "scrollTop", top - offset);
      }
    }
  }

  // ---------- Focus ----------

  var scopeEl = document.body;

  function focus(el) {
    if (!el) return false;
    try {
      el.focus({ preventScroll: true });
    } catch (e) {
      el.focus();
    }
    var row = el.closest("[data-row]");
    if (row) row.lumexLast = el;
    reveal(el);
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
    var target = search(dir, cur, row);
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
