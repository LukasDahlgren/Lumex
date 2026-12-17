// Validation for library-relative media paths received from network clients.

/**
 * Validate and normalize a relative Drive media path.
 * Rejects traversal, control chars, dotfiles, and empty segments.
 */
export function sanitizeMediaRelPath(raw: string): string | null {
  if (typeof raw !== "string" || !raw || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(raw)) {
    return null;
  }
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return null;
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      return null;
    }
  }
  return normalized;
}
