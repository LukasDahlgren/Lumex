/*
 * Pure formatting and movie-metadata helpers shared by the renderer (split out of app.js).
 * No DOM access and no app state: loaded as a plain script before app.js (window.LumexFormat)
 * and with require() in Node tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.LumexFormat = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
"use strict";

function humanSize(bytes) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let b = Number(bytes) || 0;
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  if (i === 0) return `${b} ${u[i]}`;
  return `${b >= 100 ? b.toFixed(1) : b.toFixed(2)} ${u[i]}`;
}

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function safeImageUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {}
  return "";
}

function basenameFromPath(filePath) {
  const clean = String(filePath || "").replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function parseTitle(filename) {
  let s = filename.replace(/\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i, "");
  s = s.replace(/[._]/g, " ").replace(/\s+/g, " ").trim();

  let year = null;
  let cutIdx = s.length;

  const parenYear = s.match(/\(\s*((?:19|20)\d{2})\s*\)/);
  if (parenYear && parenYear.index > 0) {
    year = parenYear[1];
    cutIdx = Math.min(cutIdx, parenYear.index);
  } else {
    const yearRe = /\b((?:19\d{2}|20[0-3]\d))\b/g;
    let m;
    while ((m = yearRe.exec(s)) !== null) {
      if (m.index > 0) {
        year = m[1];
        cutIdx = Math.min(cutIdx, m.index);
        break;
      }
    }
  }

  const tagRe = /(?:^|\s)(?:2160p|1080p|720p|480p|4K|UHD|HDR10\+?P?|HDR|DV|Dolby|BluRay|Blu-Ray|BDRip|BRRip|WEB-DL|WEBRip|HDTV|REMUX|IMAX|REPACK\d*|REMASTERED|HYBRID|PROPER|EXTENDED|UNRATED|10bit|8bit|HEVC|x265|x264|H\.?265|H\.?264|AVC|AV1|DTS(?:-HD)?|TrueHD|Atmos|DDP\d?|DD\+|FLAC|AAC|EAC3|AC3|7\.1|5\.1|2\.0|7 1|5 1|2 0|Multi|FRENCH|GERMAN|SPANISH|HINDI|ESub|MSubs|\[)/i;
  const tagMatch = s.match(tagRe);
  if (tagMatch && tagMatch.index > 0) {
    cutIdx = Math.min(cutIdx, tagMatch.index);
  }

  let title = s.slice(0, cutIdx).replace(/[\s\-–—._([{~]+$/, "").trim();
  if (!title) title = s;
  return { title, year };
}

function formatDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function getMetaVideoCodec(meta) {
  if (!meta) return "";
  return meta.vcodec || meta.videoCodec || "";
}

function getMetaAudio(meta) {
  if (!meta) return "";
  if (meta.audio) return meta.audio;
  const parts = [];
  if (meta.audioCodec) parts.push(meta.audioCodec);
  if (meta.audioLayout) parts.push(meta.audioLayout);
  else if (meta.audioChannels) parts.push(`${meta.audioChannels}ch`);
  return parts.join(" ");
}

function isDv(m) {
  return Boolean(m.meta && m.meta.hdr && (m.meta.hdr.includes("DV") || m.meta.hdr.includes("Dolby")));
}

function isImax(m) {
  const imaxTag = /(?:^|[^a-z0-9])imax(?=$|[^a-z0-9])/i;
  return m.meta?.imax === true || imaxTag.test(m.name || "") || imaxTag.test(m.override?.title || "");
}

function isMovieCleaned(m) {
  return Boolean(m?.meta?.sanitized?.cleanedAt);
}

// Mirrors src/main/resume-position.ts; keep the two in sync. The credits window is the
// last 6% of the file, at least 5 s and at most 8 min.
function isPlaybackFinished(positionSec, durationSec) {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || !Number.isFinite(positionSec)) return false;
  return durationSec - positionSec <= Math.min(480, Math.max(5, durationSec * 0.06));
}

/** Where the viewer stopped, or 0 when there is nothing worth resuming. */
function resumePosition(progress) {
  if (!progress || !Number.isFinite(progress.positionSec) || progress.positionSec <= 5) return 0;
  if (isPlaybackFinished(progress.positionSec, progress.durationSec)) return 0;
  return progress.positionSec;
}

/** Where resumed playback starts: 10 s before the saved point, never below 0. */
function resumeStart(progress) {
  const point = resumePosition(progress);
  return point > 0 ? Math.max(0, point - 10) : 0;
}

function hasResumeTimestamp(movie) {
  return resumePosition(movie?.progress) > 0;
}

function formatResumeClock(sec) {
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function playbackLabel(movie) {
  const progress = movie.progress;
  const resume = resumePosition(progress);
  if (resume) {
    const minutes = Math.floor(resume / 60);
    const seconds = Math.floor(resume % 60).toString().padStart(2, "0");
    return `Resume ${minutes}:${seconds}`;
  }
  if (progress?.watched) return "Watched";
  return progress?.lastPlayedAt ? `Played ${formatDate(progress.lastPlayedAt)}` : "";
}

function formatSpeed(bps) {
  if (bps == null || !Number.isFinite(bps) || bps <= 0) return "";
  return `${humanSize(bps)}/s`;
}

function formatTimeShort(sec) {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return "";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

return {
  humanSize, escapeHtml, safeImageUrl, basenameFromPath, parseTitle, formatDuration, formatDate,
  getMetaVideoCodec, getMetaAudio, isDv, isImax, isMovieCleaned,
  isPlaybackFinished, resumePosition, resumeStart, hasResumeTimestamp, formatResumeClock, playbackLabel,
  formatSpeed, formatTimeShort,
};
});
