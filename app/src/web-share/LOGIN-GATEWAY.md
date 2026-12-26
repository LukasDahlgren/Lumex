# Gateway Login Interface (Phase 3 Integration)

This directory provides the login page template and minimal static assets for the external login gateway (`gateway/`). The gateway owns `GET /login`, `POST /login`, and `POST /logout`.

## Anonymous Asset Allowlist

Serve only the login document and these four local files without an authenticated session:

| URL path | Source file (`app/src/web-share/`) | Built file (`dist/web-share/`) | Content-Type |
| --- | --- | --- | --- |
| `GET /login` | `login.html` | `login.html` | `text/html; charset=utf-8` |
| `GET /assets/tokens.css` | `assets/tokens.css` | `assets/tokens.css` | `text/css; charset=utf-8` |
| `GET /assets/fonts/Inter.ttf` | `assets/fonts/Inter.ttf` | `assets/fonts/Inter.ttf` | `font/ttf` |
| `GET /assets/login.css` | `assets/login.css` | `assets/login.css` | `text/css; charset=utf-8` |
| `GET /assets/login.js` | `assets/login.js` | `assets/login.js` | `text/javascript; charset=utf-8` |

`login.js` has zero module imports; `/assets/api.js` and the rest of `/assets/*` stay behind session authentication.

## `GET /login`

- Reject unknown query parameters; the frontend always navigates to exact `"/login"` without query strings.
- Issue a short-lived pre-login CSRF challenge token and inject it into the hidden input in `login.html`:
  ```html
  <input id="csrfTokenInput" type="hidden" name="csrfToken" value="__LUMEX_CSRF_TOKEN__" />
  ```
  Replace `__LUMEX_CSRF_TOKEN__` with the generated token (URL-safe base64url / hex characters only). `login.js` refuses submission if the input is empty or still equals `__LUMEX_CSRF_TOKEN__`.
- Send `Cache-Control: no-store` (the four login assets use `private, no-cache` with an ETag), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and a strict CSP (`default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`).

## `POST /login`

- Request sent by `assets/login.js`:
  - `credentials: "same-origin"`
  - Headers: `Accept: application/json`, `Content-Type: application/json`, `x-lumex-csrf: <csrfToken>`
  - Body (`BrowserLoginRequest`): `{ "password": string, "rememberDevice": boolean }`
    - `password` is sent verbatim (never trimmed or truncated by the client).
    - `rememberDevice` defaults to `true` (checked by default for a 30-day remembered session; can be unchecked on shared/temporary devices).
- Expected JSON response (`BrowserLoginResponse`, from `app/src/shared/web-share-browser.ts`):
  - `200`: `{ "ok": true, "session": BrowserSession }` plus the `Set-Cookie` header for the HttpOnly `__Host-` session cookie. On success, `login.js` clears the password input and calls `window.location.replace("/")`.
  - `401`: `{ "ok": false, "error": "invalid_credentials" }`
  - `400`: `{ "ok": false, "error": "bad_request" }`
  - `403`: `{ "ok": false, "error": "forbidden" }` (expired pre-login CSRF token or origin mismatch; UI offers a one-click Reload button)
  - `429`: `{ "ok": false, "error": "rate_limited", "retryAfterSec": number }` (optional `Retry-After` header also parsed; UI displays a countdown and disables submission until ready)
  - `503`: `{ "ok": false, "error": "unavailable" }`

## `POST /logout` and Expiry

- Sign out sends `POST /logout` with `credentials: "same-origin"`, `Accept: application/json`, `x-lumex-csrf: <session.csrfToken>`, and **no request body** (`BrowserEndpoint<{ ok: true }>`).
- Protected API and media endpoints return `401` with `{ "ok": false, "error": "unauthenticated" }` when a session expires or is revoked. Both `app.js` and `player.js` stop active playback, clear in-memory/DOM library state, and navigate to `"/login"`.
