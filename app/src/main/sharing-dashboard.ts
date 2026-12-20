/**
 * Builds the host Sharing dashboard snapshot from the activity tracker plus live DLNA / Web Sharing
 * state. Pulled by the renderer about once a second while the Sharing page is open.
 */
import type { SharingActivity, SharingActivityClient, SharingDelivery } from "../shared/types";
import { getDlnaState } from "./dlna";
import { sharingActivity } from "./sharing-activity";
import { getWebShareDeviceActivity, getWebShareState } from "./web-share";
import { getWebShareViewerActivity, resolveWebShareMovieRelPath } from "./web-share-host";

/** A DLNA renderer with no open stream still counts as connected this long after its last request. */
const DLNA_ONLINE_MS = 60_000;

function webDelivery(mode: string | undefined): SharingDelivery | undefined {
  if (mode === "original") return "direct";
  if (mode === "compatible") return "remux";
  if (mode === "transcoded") return "transcode";
  return undefined;
}

export function getSharingActivity(now = Date.now()): SharingActivity {
  const dlnaRunning = getDlnaState().status === "running";
  const webRunning = getWebShareState().running;
  const tracked = sharingActivity.snapshot();
  const clients: SharingActivityClient[] = [];

  if (dlnaRunning) {
    for (const t of tracked) {
      if (t.source !== "dlna") continue;
      const { movieId: _movieId, ...rest } = t;
      clients.push({
        ...rest,
        online: t.activeStreams > 0 || (t.lastSeenAt !== undefined && now - t.lastSeenAt < DLNA_ONLINE_MS),
      });
    }
  }

  if (webRunning) {
    const byDevice = new Map(tracked.filter((t) => t.source === "web").map((t) => [t.key, t]));
    for (const device of getWebShareDeviceActivity()) {
      const t = byDevice.get(device.deviceId);
      // Paired devices that have not connected this session stay off the dashboard.
      if (!t && !device.online) continue;
      const state = device.state;
      const movieId = state?.movieId || t?.movieId || device.playback?.movieId;
      const relPath = movieId ? resolveWebShareMovieRelPath(movieId) : undefined;
      const playback = device.playback && device.playback.movieId === movieId ? device.playback : undefined;
      const playerActive = Boolean(state?.movieId) && state?.status !== "idle";
      clients.push({
        source: "web",
        key: device.deviceId,
        name: device.name,
        role: device.role,
        online: device.online,
        ...(t?.ip ? { ip: t.ip } : {}),
        ...(t?.userAgent ? { userAgent: t.userAgent } : {}),
        ...(t ? { firstSeenAt: t.firstSeenAt, lastSeenAt: t.lastSeenAt } : {}),
        activeStreams: t?.activeStreams ?? 0,
        ...(t?.streamingSince !== undefined ? { streamingSince: t.streamingSince } : {}),
        bytesSent: t?.bytesSent ?? 0,
        bitsPerSecond: t?.bitsPerSecond ?? 0,
        ...(relPath && (playerActive || t?.activeStreams) ? { relPath } : {}),
        ...((webDelivery(playback?.mode) ?? t?.delivery) ? { delivery: webDelivery(playback?.mode) ?? t?.delivery } : {}),
        ...(playback?.deliveredVideoCodec || playback?.videoCodec
          ? { deliveredCodec: playback.deliveredVideoCodec || playback.videoCodec }
          : {}),
        ...(state && device.role === "player" && state.movieId
          ? {
              player: {
                status: state.status,
                positionSec: state.positionSec,
                ...(state.durationSec !== undefined ? { durationSec: state.durationSec } : {}),
                ...(state.error ? { error: state.error } : {}),
              },
            }
          : {}),
      });
    }
  }

  const totals = { activeStreams: 0, bitsPerSecond: 0, bytesSent: 0, clientsOnline: 0 };
  for (const c of clients) {
    totals.activeStreams += c.activeStreams > 0 ? 1 : 0;
    totals.bitsPerSecond += c.bitsPerSecond;
    totals.bytesSent += c.bytesSent;
    totals.clientsOnline += c.online ? 1 : 0;
  }
  const browser = typeof getWebShareViewerActivity === "function" ? getWebShareViewerActivity() : undefined;
  if (browser?.enabled) {
    totals.activeStreams += browser.totals.activeStreams;
    totals.bitsPerSecond += browser.totals.bitsPerSecond;
    totals.bytesSent += browser.totals.bytesSent;
  }
  return { generatedAt: now, dlnaRunning, webRunning, totals, clients, ...(browser ? { browser } : {}) };
}
