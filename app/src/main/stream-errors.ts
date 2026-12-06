/** Shown when rclone exited during playback and could not be restarted within the retry budget. */
export const BACKEND_LOST_MESSAGE = "Lumex lost its connection to your cloud storage and could not restore it. Check your internet connection, then play the movie again.";

/** Keep only recent, file-scoped rclone errors; never expose raw logs or credentials. */
export class StreamErrors {
  private buffer = "";
  private errors: { text: string; at: number }[] = [];

  constructor(private readonly onMediaDenial?: (denial: MediaDenial) => void) {}

  push(chunk: string): void {
    this.buffer = (this.buffer + chunk).slice(-65536);
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.errors.push({ text: line, at: Date.now() });
      this.errors = this.errors.slice(-32);
      if (this.onMediaDenial) {
        const denial = parseMediaDenial(line);
        if (denial) this.onMediaDenial(denial);
      }
    }
  }
  reason(relPath: string): StreamErrorReason {
    const evidence = this.errors.filter(e => Date.now() - e.at < 10000 &&
      (e.text.includes(relPath) || e.text.includes(encodeURIComponent(relPath)))).map(e => e.text).join("\n");
    if (/downloadQuotaExceeded|download quota.*exceeded/i.test(evidence)) return "drive-quota";
    if (/userRateLimitExceeded|rateLimitExceeded|rate limit.*exceeded/i.test(evidence)) return "drive-rate-limit";
    if (/googleapi: Error 404/i.test(evidence)) return "drive-not-found";
    if (/googleapi: Error 40[13]/i.test(evidence)) return "drive-access";
    if (/object not found|directory not found|file not found/i.test(evidence)) return "object-not-found";
    if (/failed to open|get request open error/i.test(evidence)) return "open-failed";
    return "unknown";
  }
  message(relPath: string, status: number): string {
    const reason = this.reason(relPath);
    if (reason === "drive-quota") {
      return "Your cloud storage provider has temporarily blocked downloads of this movie because its download quota was exceeded. Try again later. This error does not indicate an account suspension.";
    }
    if (reason === "drive-rate-limit") {
      return "Your cloud storage provider is limiting requests. Wait before trying playback again.";
    }
    return `The movie stream failed (HTTP ${status}). The file may be unavailable or your cloud storage provider may have refused the download. Try again later.`;
  }
}

export type StreamErrorReason = "drive-quota" | "drive-rate-limit" | "drive-not-found" |
  "drive-access" | "object-not-found" | "open-failed" | "unknown";

export interface MediaDenial {
  path: string;
  status: 403 | 429;
  reason: "drive-quota" | "drive-rate-limit";
}

function parseMediaDenial(line: string): MediaDenial | null {
  let event: { object?: unknown; msg?: unknown } | null;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof event?.object !== "string" || typeof event.msg !== "string") return null;
  // Drive's object Open wraps the provider error. Directory lookups and
  // ordinary pacer errors can carry the same status and quota reasons.
  const providerError = /\bopen file failed:\s+googleapi: Error (403|429):/i.exec(event.msg);
  if (!providerError) return null;
  const status = providerError[1] === "403" ? 403 : 429;
  const description = event.msg.slice(providerError.index + providerError[0].length);
  if (/\bdownloadQuotaExceeded\b|download quota.*exceeded/i.test(description)) {
    return { path: event.object, status, reason: "drive-quota" };
  }
  if (status === 429 || /\b(?:userRateLimitExceeded|rateLimitExceeded)\b|rate limit.*exceeded/i.test(description)) {
    return { path: event.object, status, reason: "drive-rate-limit" };
  }
  return null;
}
