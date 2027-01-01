/**
 * Builds the host Sharing dashboard snapshot from the activity tracker plus live DLNA and
 * browser viewer state. Pulled by the renderer about once a second while the Sharing page is open.
 */
import type { SharingActivity, SharingActivityClient } from "../shared/types";
import { getDlnaState } from "./dlna";
import { conversionSlots } from "./performance-limits";
import { sharingActivity } from "./sharing-activity";
import { getHomeShare } from "./home-share-service";
import { getWebShareViewerActivity } from "./web-share-host";

/** A DLNA renderer with no open stream still counts as connected this long after its last request. */
const DLNA_ONLINE_MS = 60_000;

export function getSharingActivity(now = Date.now()): SharingActivity {
  const dlnaRunning = getDlnaState().status === "running";
  const clients: SharingActivityClient[] = [];

  if (dlnaRunning) {
    for (const t of sharingActivity.snapshot()) {
      clients.push({
        ...t,
        online: t.activeStreams > 0 || (t.lastSeenAt !== undefined && now - t.lastSeenAt < DLNA_ONLINE_MS),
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
  const activity = getWebShareViewerActivity();
  const browser = activity && {
    ...activity,
    streams: activity.streams.map((stream) => {
      const deviceName = getHomeShare().deviceNameForSession(stream.sessionId);
      return deviceName ? { ...stream, deviceName } : stream;
    }),
  };
  if (browser?.enabled) {
    totals.activeStreams += browser.totals.activeStreams;
    totals.bitsPerSecond += browser.totals.bitsPerSecond;
    totals.bytesSent += browser.totals.bytesSent;
  }
  return { generatedAt: now, dlnaRunning, totals, clients, conversions: { active: conversionSlots.active, max: conversionSlots.limit, browserMax: conversionSlots.clientLimit("browser"), dlnaMax: conversionSlots.clientLimit("dlna") }, ...(browser ? { browser } : {}) };
}
