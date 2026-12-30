// Method and route allowlist for the public listener. Everything not matched here is denied before any
// session lookup or upstream contact. Paths may contain only unreserved characters: no percent-encoding,
// backslashes, empty or dot segments, so the gateway and host cannot disagree about normalization.

const ID = "[A-Za-z0-9_-]{1,128}"; // MOVIE_ID_RE in app/src/main/web-share-sanitize.ts
const STREAM_TOKEN = "[A-Za-z0-9_-]{32}"; // STREAM_TOKEN_PATH_RE in app/src/main/web-share.ts
const HLS_SUB = "(?:master\\.m3u8|(?:a\\d{1,2}-(?:copy|aac|flac)|noaudio)/(?:index\\.m3u8|init\\.mp4|\\d{1,6}\\.m4s))";
const ASSET = "(?:[A-Za-z0-9_-]{1,64}/){0,2}[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\\.(?:js|css|png|svg|ico|woff2|webmanifest)";

const SAFE_PATH_RE = /^(?:\/[A-Za-z0-9._~-]+)*\/?$/;
const QUERY_VALUE_RE = /^[A-Za-z0-9._-]{0,64}$/;

const HLS_QUERY = ["quality", "video", "sound", "audio", "aacOnly", "start", "videoReason"];

// kind: login-page | login-asset | login | logout | session | page | api | api-post | media
// activity: whether the request counts toward the idle timeout.
// cache: Cache-Control for a successful reply. Everything else is no-store. "private" keeps shared caches out.
const REVALIDATE = "private, no-cache"; // Player files: the browser asks on every use, so updates never mix versions.
const KEEP_IMAGE = "private, max-age=3600"; // Posters stay on the viewer's computer, also after signing out.
const ROUTES = [
  { methods: ["GET"], re: /^\/login$/, kind: "login-page", anonymous: true },
  // Anonymous login assets (frontend LOGIN-GATEWAY.md allowlist). Listed before the authenticated /assets route.
  { methods: ["GET"], re: /^\/assets\/(?:login\.(?:js|css)|tokens\.css|fonts\/Inter\.ttf)$/, kind: "login-asset", anonymous: true, cache: REVALIDATE },
  { methods: ["POST"], re: /^\/login$/, kind: "login", anonymous: true },
  { methods: ["POST"], re: /^\/logout$/, kind: "logout", anonymous: true },
  { methods: ["GET"], re: /^\/api\/session$/, kind: "session", activity: false },
  { methods: ["GET"], re: /^\/$/, kind: "page", activity: true },
  { methods: ["GET"], re: /^\/player$/, kind: "page", activity: true, query: ["movieId", "startSec", "standby"] },
  { methods: ["GET"], re: new RegExp(`^/assets/${ASSET}$`), kind: "api", activity: true, cache: REVALIDATE },
  { methods: ["GET"], re: /^\/api\/library$/, kind: "api", activity: true },
  { methods: ["GET"], re: new RegExp(`^/api/(?:movie|stream)/${ID}$`), kind: "api", activity: true },
  { methods: ["GET"], re: new RegExp(`^/api/poster/${ID}$`), kind: "api", activity: true, cache: KEEP_IMAGE },
  { methods: ["GET"], re: new RegExp(`^/api/art/${ID}/(?:backdrop(?:-[1-4])?|card-backdrop|logo|cast-(?:\\d|1[01]))$`), kind: "api", activity: true, cache: KEEP_IMAGE },
  { methods: ["GET", "HEAD"], re: new RegExp(`^/api/download/${ID}/(?:1080p|4k)$`), kind: "media", activity: true },
  { methods: ["POST"], re: /^\/api\/playback$/, kind: "api-post", activity: false },
  { methods: ["POST"], re: /^\/api\/(?:favorite|watchlist)$/, kind: "api-post", activity: true },
  { methods: ["POST"], re: /^\/api\/tracks$/, kind: "api-post", activity: true },
  { methods: ["POST"], re: /^\/api\/prefetch$/, kind: "api-post", activity: true },
  { methods: ["POST"], re: /^\/api\/copy-url$/, kind: "api-post", activity: true },
  { methods: ["GET", "HEAD"], re: new RegExp(`^/s/${STREAM_TOKEN}/(?:media|file)/${ID}$`), kind: "media", activity: true },
  { methods: ["GET"], re: new RegExp(`^/s/${STREAM_TOKEN}/hls/${ID}/${HLS_SUB}$`), kind: "media", activity: true, query: HLS_QUERY },
  { methods: ["GET"], re: new RegExp(`^/s/${STREAM_TOKEN}/subs/${ID}/[A-Za-z0-9_-]{1,32}\\.(?:vtt|pgs)$`), kind: "media", activity: true, query: ["page"] },
];

export const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST"]);

/**
 * Classify a request. Returns { ok: true, route, path, target } or { ok: false, status, error }.
 * `target` is the exact path+query to send upstream.
 */
export function classify(method, rawUrl, maxUrlLength = 2048) {
  if (!ALLOWED_METHODS.has(method)) return { ok: false, status: 405, error: "bad_request" };
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > maxUrlLength || rawUrl[0] !== "/") {
    return { ok: false, status: 400, error: "bad_request" };
  }
  const q = rawUrl.indexOf("?");
  const path = q === -1 ? rawUrl : rawUrl.slice(0, q);
  const query = q === -1 ? null : rawUrl.slice(q + 1);
  if (!SAFE_PATH_RE.test(path) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return { ok: false, status: 400, error: "bad_request" };
  const matches = ROUTES.filter((r) => r.re.test(path));
  if (!matches.length) return { ok: false, status: 404, error: "not_found" };
  const route = matches.find((r) => r.methods.includes(method));
  if (!route) return { ok: false, status: 405, error: "bad_request", allow: [...new Set(matches.flatMap((r) => r.methods))] };
  if (query !== null) {
    if (!route.query || query === "") return { ok: false, status: 400, error: "bad_request" };
    const seen = new Set();
    for (const part of query.split("&")) {
      const eq = part.indexOf("=");
      const key = eq === -1 ? part : part.slice(0, eq);
      const value = eq === -1 ? "" : part.slice(eq + 1);
      const valid = key === "movieId" ? /^[A-Za-z0-9_-]{1,128}$/.test(value)
        : key === "startSec" || key === "page" ? /^\d{1,5}$/.test(value)
        : key === "videoReason" ? path.endsWith("/master.m3u8") && /^(canplaytype|capabilities|codec|hdr|error)$/.test(value)
        : key === "standby" || key === "aacOnly" ? value === "1"
        : QUERY_VALUE_RE.test(value);
      if (!route.query.includes(key) || seen.has(key) || !valid) {
        return { ok: false, status: 400, error: "bad_request" };
      }
      seen.add(key);
    }
  }
  return { ok: true, route, path, target: rawUrl };
}
