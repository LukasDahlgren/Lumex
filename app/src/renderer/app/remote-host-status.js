/*
 * What the UI says about the remote host connection: the header chip, the banner above the library, the
 * empty library and Settings > Remote host. Pure text selection with no DOM access and no app state:
 * loaded as a plain script before app.js (window.LumexRemoteHostStatus) and with require() in Node tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.LumexRemoteHostStatus = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
"use strict";

const DOWN = new Set(["reconnecting", "unreachable", "host-off", "signed-out"]);

/** True while the host's movies cannot be played. */
function isRemoteHostDown(state) {
  return Boolean(state?.enabled) && DOWN.has(state.status);
}

/**
 * `hasMovies` says whether the library still shows anything. Returns null when no remote host is set up:
 *   chip     { text, tone, title }
 *   problem  one sentence, "" while connected or connecting
 *   action   "retry" | "sign-in" | ""
 *   banner   sentence above the library, "" for none
 *   empty    { title, text } that replaces the empty library, or null
 *   settings { title, meta }
 */
function describeRemoteHost(state, { hasMovies = false } = {}) {
  if (!state?.enabled || state.status === "off") return null;
  const host = state.hostLabel || state.url || "the remote host";
  const kept = Number(state.movieCount) > 0 ? " Your library stays visible meanwhile." : "";
  const view = { problem: "", action: "", banner: "", empty: null };
  let chip;
  let settings;
  switch (state.status) {
    case "connected": {
      const count = Number(state.movieCount) || 0;
      chip = { text: `Remote host · ${host}`, tone: "ok" };
      settings = {
        title: `Connected to ${host}`,
        meta: `${count} ${count === 1 ? "movie" : "movies"} available. ${state.remembered
          ? "This computer is remembered by the host until it is revoked there."
          : "This computer could not save the sign-in, so it needs the password again after Lumex restarts."}`,
      };
      break;
    }
    case "reconnecting":
      chip = { text: "Reconnecting…", tone: "warn" };
      view.problem = hasMovies || state.lastSyncedAt
        ? `Lost connection to ${host}. Reconnecting…`
        : `Can't reach ${host} yet. Reconnecting…`;
      settings = { title: `Reconnecting to ${host}…`, meta: `The connection was lost. Lumex is trying again.${kept}` };
      break;
    case "unreachable":
      chip = { text: "Host unreachable", tone: "error" };
      view.problem = `Can't reach ${host}. Lumex keeps trying.`;
      settings = { title: `Can't reach ${host}`, meta: `Check that the computer is on and online. Lumex keeps trying.${kept}` };
      break;
    case "host-off":
      chip = { text: "Host unavailable", tone: "warn" };
      view.problem = `Lumex isn't running on ${host}, or Browser Access is off.`;
      settings = { title: `${host} is not sharing`, meta: `${view.problem} Lumex keeps trying.` };
      break;
    case "signed-out":
      chip = { text: "Signed out", tone: "warn" };
      view.action = "sign-in";
      view.problem = state.signInLocked
        ? `Lumex can't read the saved sign-in for ${host}. Sign in again.`
        : `${host} no longer accepts this device. Sign in again.`;
      settings = {
        title: `Signed out of ${host}`,
        meta: `${state.signInLocked
          ? "This computer's credential store did not release the saved sign-in."
          : "The host no longer accepts this device."} Enter the password below to sign in again.`,
      };
      break;
    default:
      chip = { text: "Connecting…", tone: "idle" };
      settings = { title: `Connecting to ${host}…`, meta: "Loading the host's library." };
      if (!hasMovies) view.banner = `Connecting to ${host}…`;
  }
  if (view.problem) {
    view.action ||= "retry";
    if (hasMovies) view.banner = view.problem;
    else view.empty = { title: state.status === "signed-out" ? `Signed out of ${host}` : `Not connected to ${host}`, text: view.problem };
  }
  chip.title = `${settings.title}\n${view.problem || "This library comes from another computer."}\nOpen Remote host settings`;
  return { ...view, chip, settings };
}

return { describeRemoteHost, isRemoteHostDown };
});
