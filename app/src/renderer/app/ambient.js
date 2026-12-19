/**
 * Movie page backdrop rotation, the ambient glow and grain behind the window, and window-level
 * visual state (visibility and Home's hourly refresh). Extracted from app.js; app.js calls
 * `window.LumexAmbient.init(host)` where this code used to run, so its listeners keep their order.
 */
(() => {
"use strict";

function initAmbient(host) {
const { $, renderMovies } = host;

const BACKDROP_INTERVAL_MS = 8000;
const BACKDROP_PRELOAD_LEAD_MS = 1500;
const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
let playbackActive = false;

/** Lazily populates `src` on a backdrop image right before it is shown. */
function ensureBackdropSrc(page, index) {
  const imgs = $("moviePageContent").querySelectorAll(".movie-page-backdrop");
  const img = imgs[index];
  if (!img || img.getAttribute("src") || !img.dataset.src) return;
  img.src = img.dataset.src;
  page.loadedBackdrops?.add(img.dataset.src);
}

/** Loads a backdrop and decodes it off the main thread; resolves either way, so a failed image never stalls rotation. */
function decodeBackdrop(page, index) {
  ensureBackdropSrc(page, index);
  const img = $("moviePageContent").querySelectorAll(".movie-page-backdrop")[index];
  return typeof img?.decode === "function" ? img.decode().catch(() => {}) : Promise.resolve();
}

/** Rotation only runs while someone can see it: not during playback, minimized, hidden or in the background. */
function backdropRotationAllowed(page) {
  return host.moviePage === page && page.backdrops.length >= 2 && !page.backdropPaused && !playbackActive
    && !document.hidden && document.hasFocus?.() !== false && !reducedMotion?.matches;
}

/** Rotates on a timer that restarts after every change, so a manual step gets a full interval. */
function scheduleBackdropRotation(page) {
  clearTimeout(page.backdropTimer);
  page.backdropTimer = 0;
  // Invalidates a swap still waiting on a decode from an earlier schedule.
  const token = page.backdropToken = (page.backdropToken || 0) + 1;
  if (!backdropRotationAllowed(page)) return;
  const waitMs = Math.max(0, BACKDROP_INTERVAL_MS - BACKDROP_PRELOAD_LEAD_MS);
  page.backdropTimer = setTimeout(() => {
    if (host.moviePage !== page) return;
    const next = (page.backdropIndex + 1) % page.backdrops.length;
    const decoded = decodeBackdrop(page, next);
    page.backdropTimer = setTimeout(() => {
      // Swap only once decoded, so the fade never starts on a blank frame or decodes mid-fade.
      decoded.then(() => {
        if (host.moviePage === page && page.backdropToken === token) showBackdrop(page, next);
      });
    }, BACKDROP_PRELOAD_LEAD_MS);
  }, waitMs);
}

function setPlaybackActive(active) {
  const next = Boolean(active);
  if (playbackActive === next) return;
  playbackActive = next;
  if (host.moviePage) scheduleBackdropRotation(host.moviePage);
}

function showBackdrop(page, index) {
  const count = page.backdrops.length;
  if (count < 2) return false;
  page.backdropIndex = ((index % count) + count) % count;
  ensureBackdropSrc(page, page.backdropIndex);
  const content = $("moviePageContent");
  content.querySelectorAll(".movie-page-backdrop").forEach((img, i) => img.classList.toggle("is-active", i === page.backdropIndex));
  const counter = content.querySelector(".movie-page-backdrop-count");
  if (counter) {
    counter.dataset.index = String((page.backdropIndex + 1) % count);
    counter.setAttribute("aria-label", `Next backdrop, showing ${page.backdropIndex + 1} of ${count}`);
    counter.querySelector(".movie-page-backdrop-current").textContent = String(page.backdropIndex + 1);
  }
  scheduleBackdropRotation(page);
  updateAmbientGlow();
  return true;
}

/* Ambient base-layer glow: tinted by the visible backdrop on a movie page, Gemini-like tones elsewhere. */
const ambientColorCache = new Map();

function ambientSampleUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "image.tmdb.org") parsed.pathname = parsed.pathname.replace(/^\/t\/p\/[^/]+\//, "/t/p/w300/");
    return parsed.href;
  } catch { return url; }
}

/** Lifts a sampled color to a glow-friendly saturation and lightness, keeping its hue. */
function ambientTone([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  let h = 0;
  if (delta) h = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  const l = (max + min) / 2;
  const s = delta ? delta / (1 - Math.abs(2 * l - 1)) : 0;
  const sat = Math.min(0.9, s * 1.35);
  return `hsl(${Math.round(((h * 60) + 360) % 360)} ${Math.round(sat * 100)}% ${Math.round(Math.min(0.62, Math.max(0.46, l)) * 100)}%)`;
}

function sampleAmbientColors(url) {
  if (ambientColorCache.has(url)) return ambientColorCache.get(url);
  const request = new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.referrerPolicy = "no-referrer";
    img.onload = () => {
      try {
        const w = 24, h = 14;
        const ctx = Object.assign(document.createElement("canvas"), { width: w, height: h }).getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        const regions = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
        let vivid = null, vividScore = -1;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4, px = [data[i], data[i + 1], data[i + 2]];
            const region = x < w / 2 && y >= h / 2 ? 0 : y < h / 2 ? 2 : 1;
            regions[region][0] += px[0]; regions[region][1] += px[1]; regions[region][2] += px[2]; regions[region][3]++;
            const score = (Math.max(...px) - Math.min(...px)) * (Math.max(...px) > 40 ? 1 : 0.2);
            if (score > vividScore) { vividScore = score; vivid = px; }
          }
        }
        const [lowerLeft, rest, top] = regions.map(([r, g, b, n]) => [r / n, g / n, b / n]);
        // The vivid accent sits in the middle blob so the artwork's signature color always shows.
        resolve([ambientTone(lowerLeft), ambientTone(vivid || rest), ambientTone(top)]);
      } catch (error) { reject(error); }
    };
    img.onerror = reject;
    img.src = ambientSampleUrl(url);
  });
  request.catch(() => ambientColorCache.delete(url));
  ambientColorCache.set(url, request);
  return request;
}

/**
 * The glow keeps one tint per page: the backdrop shown when the page's artwork arrived. Retinting
 * on every rotation repaints the whole window behind the translucent base layer (on Windows that
 * makes DWM recompose the acrylic each time), for a change too faint to follow the crossfade.
 */
function ambientGlowSource(page) {
  if (!page?.backdrops.length) return "";
  if (!page.backdrops.includes(page.glowBackdrop)) page.glowBackdrop = page.backdrops[page.backdropIndex] || page.backdrops[0];
  return page.glowBackdrop;
}

function updateAmbientGlow() {
  const glow = $("ambientGlow");
  const url = ambientGlowSource(host.moviePage);
  if (glow.dataset.source === (url || "")) return;
  glow.dataset.source = url || "";
  if (!url) {
    glow.classList.remove("is-artwork");
    ["--ambient-1", "--ambient-2", "--ambient-3"].forEach((name) => glow.style.removeProperty(name));
    return;
  }
  sampleAmbientColors(url).then((colors) => {
    if (glow.dataset.source !== url) return;
    colors.forEach((color, i) => glow.style.setProperty(`--ambient-${i + 1}`, color));
    glow.classList.add("is-artwork");
  }).catch(() => {});
}

/** Fills the grain layer with a 128px tile of random black and white speckles (see .ambient-grain). */
function paintAmbientGrain() {
  const size = 128;
  const canvas = Object.assign(document.createElement("canvas"), { width: size, height: size });
  const ctx = canvas.getContext?.("2d");
  const grain = $("ambientGrain");
  if (!ctx || !grain) return;
  const image = ctx.createImageData(size, size);
  for (let i = 0; i < image.data.length; i += 4) {
    const value = Math.random() < 0.5 ? 0 : 255;
    image.data[i] = image.data[i + 1] = image.data[i + 2] = value;
    image.data[i + 3] = Math.round(Math.random() * 255);
  }
  ctx.putImageData(image, 0, 0);
  grain.style.backgroundImage = `url(${canvas.toDataURL("image/png")})`;
}
paintAmbientGrain();

// Home's Spotlight shelf changes theme every hour. Rather than swapping a row while someone is browsing,
// refresh Home when the window comes back (focus or unhide) in a new hour.
let homeHourKey = window.LumexShelves?.localHourKey(Date.now());
function refreshHomeForNewHour() {
  const key = window.LumexShelves?.localHourKey(Date.now());
  if (!key || key === homeHourKey || document.hidden) return;
  homeHourKey = key;
  if (!host.activeFolder && host.activeFilter === "all" && !host.moviePage && !$("searchInput").value.trim()) renderMovies();
}
window.addEventListener("focus", refreshHomeForNewHour);
document.addEventListener("visibilitychange", refreshHomeForNewHour);

function setBackdropPaused(paused) {
  if (!host.moviePage || host.moviePage.backdropPaused === paused) return;
  host.moviePage.backdropPaused = paused;
  scheduleBackdropRotation(host.moviePage);
}

// Hold the image still while the viewer is aiming at, or focused on, its controls.
$("moviePageContent").addEventListener("pointerover", (event) => setBackdropPaused(Boolean(event.target.closest(".movie-page-backdrop-nav"))));
$("moviePageContent").addEventListener("focusin", (event) => setBackdropPaused(Boolean(event.target.closest(".movie-page-backdrop-nav"))));
$("moviePageContent").addEventListener("focusout", (event) => {
  if (!event.relatedTarget?.closest?.(".movie-page-backdrop-nav")) setBackdropPaused(false);
});
// Stop when the window is hidden, minimized or in the background; start a full interval when it returns.
const rescheduleBackdropRotation = () => { if (host.moviePage) scheduleBackdropRotation(host.moviePage); };
document.addEventListener("visibilitychange", rescheduleBackdropRotation);
window.addEventListener("blur", rescheduleBackdropRotation);
window.addEventListener("focus", rescheduleBackdropRotation);


window.LumexAmbient.setPlaybackActive = setPlaybackActive;
return { reducedMotion, scheduleBackdropRotation, setPlaybackActive, showBackdrop, updateAmbientGlow };
}

window.LumexAmbient = { init: initAmbient };
})();
