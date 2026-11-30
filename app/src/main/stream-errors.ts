/** Keep only recent, file-scoped rclone errors; never expose raw logs or credentials. */
export class StreamErrors {
  private buffer = "";
  private errors: { text: string; at: number }[] = [];
  push(chunk: string): void {
    this.buffer = (this.buffer + chunk).slice(-65536);
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.errors.push({ text: line, at: Date.now() });
      this.errors = this.errors.slice(-32);
    }
  }
  message(relPath: string, status: number): string {
    const evidence = this.errors.filter(e => Date.now() - e.at < 10000 &&
      (e.text.includes(relPath) || e.text.includes(encodeURIComponent(relPath)))).map(e => e.text).join("\n");
    if (/downloadQuotaExceeded|download quota.*exceeded/i.test(evidence)) {
      return "Google Drive has temporarily blocked downloads of this movie because its download quota was exceeded. Try again later. This error does not indicate an account suspension.";
    }
    if (/userRateLimitExceeded|rateLimitExceeded|rate limit.*exceeded/i.test(evidence)) {
      return "Google Drive is limiting requests. Wait before trying playback again.";
    }
    return `The movie stream failed (HTTP ${status}). The file may be unavailable or Drive may have refused the download. Try again later.`;
  }
}
