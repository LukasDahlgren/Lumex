# Web Share backlog

Public Web Share has been live on Windows since 2026-12-20. How it works is documented where it runs: the [gateway](../../gateway/README.md) (login, sessions, allowed routes), [Windows hosting](../../deploy/windows/web-share/README.md) (Caddy, services, firewall, DNS, auto-host, shutdown) and [media safety](../reference/media-safety.md). Limits such as stream count, transcodes and bandwidth live in [`web-share-browser.ts`](../../app/src/shared/web-share-browser.ts). Checks that need a person are in [platform verification](../development/platform-verification.md).

## Decisions to keep

- **Viewers never manage anything.** Browser sessions cannot upload, transfer, rename, delete or change what is shared. The host enforces this itself and does not rely on the gateway.
- **No administrator.** The unused transfer views and administrator permission were removed on 2026-12-26 (commit "Remove the unused transfer views from Web Share"). If transfers ever come to the browser, they need their own sign-in: a viewer password, paired device or familiar network must never grant them.
- **One shared profile.** Anyone with the password sees and edits the same Favorites, Watchlist and progress.
- **Exposure.** Only TCP 443 is forwarded. Never forward port 47100, and keep video off Cloudflare Tunnel.

## Open

- **Phone popups.** The Audio, Subtitles and Info popups are squeezed on small screens.
- **Rotation.** Improve what happens when a phone rotates during playback.
- **Motion.** Bring the desktop app's animations to the browser player.
- **Performance pass.** Profile the browser player and library the way the desktop apps were.
- **Cold starts.** Confirm that a cold Drive movie, and an HDR movie converted to H.264, start within the gateway's 15-second header deadline.
- **Read-ahead metering.** Drive meters count the stream but not read-ahead. Add that before sharing beyond the owner.
- **Stronger sign-in.** Consider passkeys or phone approval for shared screens. A compromised computer can capture the password.
