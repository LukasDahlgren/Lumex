# Lumex Release Checklist

Updated: Dec 11, 2026 · `@Lukas Dahlgren`

---

## Completed on `main` (not pushed yet)

- [x] Committed `REPORTED_ISSUES.md` untracking + `.gitignore` entry (`d3db357`).
- [x] Committed SDR-on-HDR playback warning (`01afbb8`) and matched it to the HDR prompt with **Disable HDR & play** + Windows HDR helper disable support (`ae8eabc`).
- [x] Merged all 5 feature branches:
  - `t3/add-tv-series-support` (`c75a7e6`)
  - `t3/smart-home-shelves` (`2ed27c7`)
  - `t3/discover-watchlist` (`3c57cb5`)
  - `t3/add-intro-credits-player` (`966172f`)
  - `t3/first-run-setup-wizard` (`aeee498`)
- [x] Wired TV series `nextEpisodeAfter` into `LumexUpNext.registerNextEpisodeProvider` and excluded TV episodes from Home movie shelves and Up Next movie suggestions (`29aa82a`).
- [x] Synced `homeShelves` preferences across devices (desktop + server) and moved the **Setup assistant** card to a new **Cloud storage** Settings tab (`fb264fd`).
- [x] Configured GitHub noreply identity (`192031515+LukasDahlgren@users.noreply.github.com`) in `~/code/Lumex-history-scrub/policy.json` and `~/code/Lumex-history-scrub/mailmap`.
- [x] Redeployed Railway sync server (`gwatch-sync` / `production`) — `Deploy complete`, `Application startup complete`.
- [x] Full headless verification suite passed on `main` (`typecheck`, `build` incl. macOS arm64 player, `test:stream`, `test:player`, `test:local`, `test:sync`, `test:updater`, `test:safety`, `test:headless:built` 152/152, and `python3 -m py_compile server/app.py server/test_sync.py`).

### Decisions settled
- **Author identity**: GitHub noreply (`192031515+LukasDahlgren@users.noreply.github.com`).
- **SDR-on-HDR prompt**: Identical to HDR prompt (**Disable HDR & play** on Windows, **Open Displays settings** on macOS).
- **TV series follow-ups**: Deferred (may build a separate Series page later).
- **Home-shelf preferences**: Synced across devices.
- **TMDB metadata cap**: Keep at 500.
- **Setup wizard Settings**: Moved to **Cloud storage** tab; `Esc` skips.

---

## Things to test and do by hand

Agents only ran headless checks. Nothing below has been verified on screen yet (run from `app/`).

### Windowed test suites
- [x] macOS: `npm run test:folders-ui` (updated context menus & Settings layout) — passes after updating two stale assertions (movie page now slides in from the right; ⋯ button lives in the hero action row).
- [x] macOS: `npm run test:mac-player` and `npm run test:window-controls` (fullscreen → compact credits window transition) — pass. Fixed an intermittent helper deadlock on stop → reuse: the test-only frame poll read libmpv synchronously on the main queue while mpv tore down the VO (stack-sampled). After that fix the integration step passed 27/30, with 2 failures most likely caused by mouse/keyboard input and 1 undiagnosed reuse stall. The `video-out-params` read was then also made async (same deadlock class, production reuse path); after that, 10/10 plus a full suite run passed.
  - Remaining risk: the stats inspector (`currentStatsDictionary`) still reads libmpv synchronously on the main queue, so switching movies with the inspector open could hang the helper the same way. The helper's `--self-test` mode (also touched) isn't run by any script.
- [ ] Windows: rebuild `LumexPlayerPrototype.exe` (`player-hud.h` / `player-prototype.cpp` were not compiled on Mac), then run `npm run test:window-controls`

### Visual / manual checks (`npm run dev` from `app/`)
- [ ] **SDR-on-HDR warning**
  - Windows (Use HDR on): play a probed SDR movie → confirm "Turn off HDR for this movie?", **Disable HDR & play** turns Windows HDR off and plays, **Play anyway** silences until restart.
  - Mac with an external HDR display: same check (**Open Displays settings** / **Play anyway** / **Cancel**); built-in Mac display must never warn.
- [ ] **TV series**
  - Open **TV Shows** and a show page (season tabs, mark watched, Resume / Play next).
  - Mark a file as an episode from its menu; use **Set as TV show** on a folder.
  - Let an episode play to the end and confirm the Up Next toast / credits Next Episode card works.
- [ ] **Home shelves** (with your real library)
  - Confirm shelves show sensible titles and no TV episodes leak in.
  - Press Enter on a shelf card (opens movie page, not playback); arrow keys move between shelves.
  - Hide and reorder shelves in Settings, restart (and check a second device), confirm it syncs.
- [ ] **Discover and Watchlist** (with `TMDB_API_KEY`)
  - Opt-in screen appears first; once enabled, suggestions show "Because you watched…" and where-to-watch.
  - Undo on **Seen it** and **Not interested**; add to watchlist from Discover, TMDB search, and library; **In your library** badge appears.
  - Windows: confirm Auto watch-providers region detects the Windows OS region.
- [ ] **Skip Intro / Skip Credits & Credits mini-player** (both OSes)
  - Play a chaptered MKV (`Intro` at 0:05–0:20, `Credits` near the end) with `npm run dev -- --trace-playback`.
  - Confirm `Skip Intro` pill appears (`S` seeks to 0:20, auto-hides and returns with HUD).
  - At credits, confirm `Skip Credits` appears, player shrinks cleanly into floating corner window (~8 s or on press), and library surfaces with **Up Next**.
  - Verify one-click play of a suggestion (exits compact mode cleanly), **Back to full screen** (`F`/double-click), and **Close** / `Esc` stops playback and marks watched with no resume point.
  - Press `[` and `]` (on Windows also test Swedish layout `AltGr+8`/`9`), check the movie page marker editor, and verify markers sync.
- [ ] **First-run setup wizard**
  - Move `.lumex-dev` aside with no `movies-crypt:` remote: step through every screen, press Esc, narrow window, test keyboard-only.
  - Check **Settings → Cloud storage → Setup assistant**.
  - Windows: install rclone with WinGet and confirm **Check again** finds it without restarting Lumex.

### Before going public
- [ ] Run `server/test_sync.py` against a test Postgres (or in CI) if you want full DB integration coverage.
- [ ] Take a new README screenshot using free posters (Blender open movies: *Big Buck Bunny*, *Sintel*, *Tears of Steel*; public-domain classics: *Night of the Living Dead*, *Nosferatu*).
- [ ] Check existing GitHub Releases and attached artifacts (the history rewrite does not touch releases).
- [ ] Push merged `main` while the repo is still private, then freeze pushes.
- [ ] Run `~/code/Lumex-history-scrub/scrub.sh` against a fresh GitHub mirror (already configured with `192031515+LukasDahlgren@users.noreply.github.com`); review its report.
- [ ] Force-push branches and tags only (never `--mirror`), following `~/code/Lumex-history-scrub/REPORT.md`.
- [ ] Retire this checkout and all agent worktrees, then re-clone fresh.
- [ ] Keep `~/code/Lumex-history-scrub/` private and delete it once the public repo is final.
- [ ] Make the repository public.

---

## Later (after release)
- **In-app cloud setup**: provider list (Drive, Dropbox, OneDrive, pCloud, B2, R2, S3/Wasabi, Hetzner/SFTP, WebDAV), browser sign-in via rclone, generated encryption keys, mandatory recovery kit, never overwrite an existing `movies-crypt:`.
- **`app.js` refactor**: split ~8,500-line `app/src/renderer/app.js` into modules; add multi-select for bulk TV assignment.
- **TV series follow-ups** (deferred; possibly as a separate Series page): Favorites, Recently Added per-show grouping, Hide on Up-next cards, Home movie-only stats, show-wide custom posters.
- **Smaller ideas**: OpenSubtitles search, Trakt/Letterboxd import, watch stats, phone-as-remote over LAN, offline pinning, command palette (`Cmd/Ctrl+K`).
