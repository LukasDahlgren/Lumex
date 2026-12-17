// DLNA-only transcode decisions: UPnP time-seek parsing and when a TV stream needs re-encoding.
import type { LiveMediaProbe } from "./live-transcode";

/**
 * Parse a DLNA `TimeSeekRange.dlna.org` header (e.g. `npt=123.4-` or `npt=00:02:03.5-`) into start seconds.
 */
export function parseDlnaTimeSeekSeconds(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || typeof value !== "string") return 0;
  const match = value.match(/npt\s*=\s*([^-\s;,]+)/i);
  if (!match) return 0;
  const token = match[1].trim();
  if (!token || token === "0") return 0;

  if (/^\d+(?:\.\d+)?$/.test(token)) {
    const secs = Number(token);
    return Number.isFinite(secs) && secs > 0 ? secs : 0;
  }

  const hms = token.match(/^(\d+):([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/);
  if (hms) {
    const secs = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    return Number.isFinite(secs) && secs > 0 ? secs : 0;
  }
  return 0;
}

/**
 * Return true when the probed file's bitrate exceeds the configured DLNA bitrate cap (with 5% tolerance).
 */
export function shouldTranscodeForBitrate(
  probe: LiveMediaProbe | null,
  maxBitrateMbps: number,
): boolean {
  if (!probe || maxBitrateMbps <= 0) return false;
  if (!Number.isFinite(probe.bitrateMbps) || probe.bitrateMbps <= 0) return false;
  return probe.bitrateMbps > maxBitrateMbps * 1.05;
}

/**
 * Why a video that exceeds the TV limits must still be sent untouched, or null when it can be
 * re-encoded. Dolby Vision profiles 7 and 8 and HDR10+ carry an HDR10/HLG/SDR base layer that
 * re-encodes to plain static HDR; profile 5 has no such base layer and would come out discolored.
 */
export function dlnaPassthroughReason(probe: LiveMediaProbe): string | null {
  if (!probe.hasDolbyVision) return null;
  if (probe.dolbyVisionProfile === undefined) return "Dolby Vision with an unreadable profile";
  if (probe.dolbyVisionProfile === 5 || probe.dolbyVisionBaseCompatibility === 0) {
    return `Dolby Vision profile ${probe.dolbyVisionProfile} has no HDR10 base layer`;
  }
  return null;
}
