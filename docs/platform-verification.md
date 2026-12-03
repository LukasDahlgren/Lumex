# Windows and macOS verification

Use this page to hand off platform checks for Windows-first and macOS-first work, including small desktop changes. Record the affected behavior, the evidence available, and the smallest check that can close the gap. macOS support is Apple Silicon (arm64) only; Intel Macs are unsupported. Historical Intel evidence below does not imply current support.

## Baseline at `9e41015`

| Check | Windows x64 | macOS arm64 |
| --- | --- | --- |
| GitHub Actions CI (`47101203345`) | `Typecheck, Build & Test` (Ubuntu) passed. `Native smoke tests (windows-latest)` failed in `build-windows-sandbox.ps1` because `LumexMpvStream.dll` omitted `user32.lib` under MSVC (fixed locally; push to confirm Windows native CI green). | `Native smoke tests (macos-latest)` passed, covering native Seatbelt Deep Clean, strict remux, and macOS worker resource limits. |
| Automated build, streaming, UI, player, and safety tests | Verified locally at `9e41015` (Windows 11 Pro, Node 24.14.1, FFmpeg 9.1): `npm run build`, `build:win-sandbox -- -WithTest`, `test:stream` (10/10), `test:local` (9/9), `test:updater` (16/16), `test:sync` (45/45 after updating stale mocks in `tests/media-cache.cjs`), `test:folders-ui` (real Electron renderer), `test:player` (33 passed, 1 macOS skip), `release-assets`, `ship`, `clean-swap`, `media-safety`, `url-pipe`, `ipc-renderer-security`, `dlna-security` (12/13), `rclone-rc-auth` (4/5), and AppContainer ACL/isolation checks (2/2) all passed. AppContainer `ffprobe`/`ffmpeg`/`mpv` tests could not run inside an isolated `exebox` desktop (`0xC0000142`); rerun `test:win-sandbox` and native Deep Clean/remux from an interactive desktop (`WinSta0\Default`) or via `windows-latest` CI after pushing the `user32` link fix. | Passed in local Apple Silicon runs through `4fe00f2`: `npm run build` (arm64 `LumexPlayerHelper`), `test:stream` (11/11), `test:folders-ui`, `test:player` (33 passed, 1 external-mpv skip), `test:mac-player`, `dlna-security` (13/13), `process-isolation` (including opt-in VideoToolbox and RSS watchdog), `clean-swap`, and native encrypted-remote ingest/Deep Clean. Pending rerun: `local upload TOCTOU` in `tests/rclone-rc-auth.cjs` after `0e934d2` and `npm run test:sync` after the `tests/media-cache.cjs` mock update. |
| Packaged cold start and local fixture | Passed on Windows 11 Pro build 26300 on 2026-12-03. Fresh `app/release/win-unpacked/Lumex.exe` opened a visible library window, and closing local fixture playback left the library open. | Passed in the user-reported Mac smoke on 2026-12-03. Keep Local playback worked. Fresh DMG install in a test account and in-app update remain pending. |
| Real Drive playback, seeking, previews, and resume | Passed in user-reported checks after `9343da2`. Hover sprite preview + switching titles in the same player remains pending as a manual check. | Passed in user-reported checks after `9343da2`, and hover seek previews confirmed working after `4fe00f2`. Manual checks remaining: switching between two sprite-enabled movies and one without a sprite, and live cross-device resume handoff after `827c13c`. |

### Windows test follow-up (2026-12-03)

The original Windows run failed two test cases. The compressed MKV fixture used MJPEG, which the remux allowlist rejects before the output limit is reached. The upload fixture now renames the open original before replacing it and stubs background sprite generation, which could hold the test files open on Windows. The revised tests pass individually on Windows 11 Pro build 26300 with Node 24.14.1 and FFmpeg 9.1. The checks still cover file and pipe remux limits, staging cleanup, and preserving the replacement through a move.

On macOS arm64, rerun `node --test --test-name-pattern="local upload TOCTOU" tests/rclone-rc-auth.cjs` from `app/` after building TypeScript. Confirm both copy and move read the original opened file and leave the replacement in place. The compressed-MKV test remains Windows-only.

The Windows source updater also built an NSIS installer and relaunched Lumex from its per-user install location on 2026-12-03. The user confirmed normal playback in the updated app. The published in-app update check remains pending.

### Resume regression (2026-12-03)

Lumex 2.0.2 could save a position during a rewatch while the Watched flag suppressed the Resume prompt. Resume eligibility now uses the saved position and duration. Desktop and server updates preserve Watched during a rewatch and when resetting a timestamp. Playback can set Watched at 95% or EOF. Use **Mark as not watched** to clear it explicitly. Windows 11 Pro build 26300 passed the streaming, cloud-sync client, IPC, and Electron library checks. The PostgreSQL-backed cases require a disposable test database, so those cases were skipped locally.

The user confirmed resume works on Windows and macOS after the fix was pushed in `9343da2`. The specific server revision and a manual timestamp reset were not reported. The automated checks cover preserving Watched when resetting the timestamp.

### Cross-device resume timing

The Windows history and Railway agreed on the latest saved Drive position, with an empty Windows outbox. The desktop now sends queued edits ahead of the idle sync timer and refreshes cloud state when the library gets focus. The Windows cloud-sync regression test covers both timer changes. To verify the handoff on macOS, pause or close Drive playback on Windows, wait for the sync footer to show no pending changes, then bring the Mac library into focus and reopen the same movie. Confirm the latest timestamp is offered without waiting for the next idle poll. A live handoff with the changed builds remains pending.

| Change | Windows | macOS | Pending check |
| --- | --- | --- | --- |
| DLNA Deep Cleaned only | Windows build and DLNA regression tests cover persisted policy, remux exclusion, and library/picked/single scopes. | Automated local policy/renderer checks passed on MacBook-Air.local (arm64), 2026-12-03. User also confirmed the manual cloud-fixture filtering checks; see manual follow-up below. | Closed for the reported macOS library and single-movie checks. Manual picked-movie scope remains unverified; automated policy tests cover it. |
| On-demand Deep Clean for cloud movies | The Electron UI test checks the confirmation, cancellation, and upgrade of a remuxed movie. The encrypted-remote integration test re-encodes and replaces a movie through the VFS playback route and verifies the `reencode` marker. | Verified 2026-12-03 on MacBook-Air.local, Apple Silicon (arm64), macOS 27.3 (26C5056a). Electron UI check passed confirmation, cancellation, remux upgrade, and **Deep Cleaned** details badge. Native Seatbelt integration passed on a disposable local-backed encrypted remote: uncleaned MKV and previously remuxed MKV replacements decoded through VFS HTTP and had the `reencode` marker. | Closed for the MKV fixture path; see item 1 evidence and limits below. |
| Deep Clean primary video and software retry | Verified in AppContainer with a two-track, odd-dimension fixture and a forced encoder failure. | Verified software retry and real VideoToolbox encoding on MacBook-Air.local (arm64, macOS 27.3) and passed `Native smoke tests (macos-latest)` in CI run `47101203345`. Two odd-sized source tracks produce one playable HEVC track. See item 2 evidence below. | Push the `user32` link fix in `build-windows-sandbox.ps1` to verify `Native smoke tests (windows-latest)` in CI, and rerun native Deep Clean on an interactive Windows desktop. |
| Seatbelt isolation for the player helper and ffprobe | AppContainer has its own native tests. | Verified in the user-reported Apple Silicon local run on 2026-12-03: all three Darwin-only isolation tests passed, including separate helper PID, private-file/network denial, and exact loopback-port scoping. | Closed for local native isolation; this is not release CI evidence. See local suite evidence below. |
| Native player lifecycle and controls | External mpv playback has a native Windows smoke test. | Verified in the user-reported local run on 2026-12-03: `npm run test:mac-player` passed with the arm64 helper, visible pixels, resume/pause/seek, fullscreen/restore, HTTP loopback reuse, stale IDs, progress, and recovery. The test also asserts that closing playback leaves the library alive. | Closed for the automated native-player fixture path; packaged-app checks remain separate. See local suite evidence below. |
| Strict remux, output limits, and encrypted ingest | Native local and streamed remux tests cover HDR and subtitles. A Windows encrypted-ingest test covers publishing staged output. | Verified 2026-12-03 on MacBook-Air.local (arm64) and passed `Native smoke tests (macos-latest)` in CI run `47101203345`: strict HDR MKV remux via file and pipe, packet/subtitle preservation, seek/decode, size-limit and cancellation cleanup, native file-size/CPU-time enforcement, and persisted-journal recovery on a disposable encrypted remote. See strict-remux evidence below. | Closed for macOS local-fixture, recovery, and native CI checks. Verify `Native smoke tests (windows-latest)` in CI after pushing the `user32` link fix, and rerun expanded checks on an interactive Windows desktop. Streamed MP4 with end-of-file metadata and compressed MKV expansion on macOS remain unverified. |
| Sandboxed DLNA conversion and seek | The real MKV conversion test ran on Windows. | Verified in the user-reported local run on 2026-12-03: all 13 DLNA tests passed without skips, including real rclone resource URLs and sandboxed FFmpeg resume/conversion of an actual MKV through the broker. | Confirm stopping sharing terminates an active conversion worker; the real fixture test completes requests before cleanup. Actual TV interoperability remains a separate manual check. |
| rclone playback routes and disk-cache setting | Direct and cached range tests passed locally. | Verified in the user-reported local run on 2026-12-03: all 10 streaming tests passed without skips, including encrypted ranges through the macOS VFS route without a media disk cache. | Closed for local encrypted-fixture cache persistence and the Settings form; see fixture follow-up below. Real Drive repeated-seek tracing and manual Settings inspection remain open. |
| HDR prompt and rendered playback | Prior Windows playback checks observed BT.2020/PQ output and seeking. | No real Mac Displays-settings or HDR-display check was found. | On an HDR-capable Mac, confirm the prompt opens Displays, cancelling leaves playback stopped, and continuing resumes playback. Verify HDR on the display and that subtitles remain readable. |
| Packaged app cold start and update | A prior Windows Electron cold-start smoke check passed. | Mac packaging and headless checks passed on both architectures. A fresh install, visible first window, and an in-app update remain unverified in the evidence reviewed. | On a Mac, install the matching DMG in a test account, open the library, play the local fixture, and test the next published update once available. Record architecture and macOS version. |

## Confirmed platform differences

- **Worker containment.** macOS has Seatbelt, a parent RSS watchdog, and bounded-remux file-size/total CPU-time limits. RSS is sampled rather than kernel-enforced; CPU-rate throttling remains unavailable. Windows uses Job Object memory and CPU-rate controls. See [security roadmap item 4](future-security-upgrades.md#4-macos-worker-memory--cpu-rate-containment).
- **Playback VFS disk cache default.** Defaults to 10 GiB on Windows and 0 GiB on macOS; both platforms can change it in Settings and persist the choice.
- **Seeker thumbnails (parity restored in `4fe00f2`).** Native macOS playback now stages the prepared BGRA preview in a private session directory with read-only exact-file Seatbelt access. Manual movie-switching and no-sprite verification remain pending on both platforms.

## Release evidence

[v2.0.0](https://github.com/LukasDahlgren/Lumex/releases/tag/v2.0.0) shipped DMG and ZIP assets for Apple Silicon and Intel. Both Mac jobs for v2.0.2 also passed packaging and headless checks. The Windows sandbox step failed and the publish job was skipped, so those Mac builds were CI artifacts. The Mac jobs skipped the safety suite and the encrypted rclone playback test. [Apple Silicon job](https://github.com/LukasDahlgren/Lumex/actions/runs/46995163959/job/143872488401) · [Intel job](https://github.com/LukasDahlgren/Lumex/actions/runs/46995163959/job/143872488936) · [Full release run](https://github.com/LukasDahlgren/Lumex/actions/runs/46995163959)

## Running the Deep Clean check

The [native PR checks](../.github/workflows/ci.yml) run the same Deep Clean fixture through AppContainer and Seatbelt. For local verification, build TypeScript from `app/` and run `node --test --test-name-pattern="Deep Clean|buildRemuxArgs" tests/process-isolation.cjs`. Install FFmpeg and ffprobe on the test machine. On Windows, build the launcher with `npm run build:win-sandbox`. The test forces an FFmpeg failure to exercise the retry consistently on hosted runners.

## Strict local stream allowlist
Windows: TypeScript build and all 10 streaming regression tests passed. Native strict-mode playback smoke is pending. On Windows and macOS, launch with LUMEX_STRICT_LOCAL_STREAMS=1 and play a small H.264 fixture, then an unsupported-codec fixture; verify the latter is blocked before an existing player switches sources. Also verify missing ffprobe blocks playback and unsetting the variable restores default behavior.

## Item 1 verification evidence (2026-12-03)

On MacBook-Air.local (Apple Silicon, macOS 27.3), the following passed from `app/`:

- `npm run build`
- `npm run test:folders-ui` (real Electron renderer with mocked IPC; includes the Deep Clean details badge)
- `node --test --test-name-pattern="Native ingest and on-demand Deep Clean" tests/rclone-rc-auth.cjs` (one native integration test, no skips)
- `npm run test:stream` (10 tests, no skips)

The native integration uses a two-second 320×240 fixture, real FFmpeg/ffprobe, Seatbelt, rclone crypt, and the VFS HTTP playback route. It covers both an unmarked MKV and a remux-marked MKV, checks replacement markers and staging cleanup, and decodes each replacement. The UI and native job checks run separately; this does not establish a manual native-player or real Drive round trip. The expanded integration assertions have not yet been rerun on Windows.

A supplementary uncleaned MP4 trial with end-of-file metadata failed with “Sandboxed FFmpeg could not remux this video”; a fast-start MP4 passed encoding before reaching missing rename mocks in the test harness. MP4 input parity remains open and is not included in the MKV verification above.

## Item 2 verification evidence (2026-12-03)

On MacBook-Air.local (Apple Silicon arm64, macOS 27.3, build 26C5056a):

- `npm run build` passed from `app/`.
- `LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1 node --test --test-name-pattern="Deep Clean|buildRemuxArgs" tests/process-isolation.cjs` passed all three existing checks without skips before adding the opt-in hardware test. This covers argument construction, retry from byte zero with fresh staging, and real Seatbelt software fallback. The native fallback fixture has two 255×253 video tracks; output contains one H.264 track at 256×254.
- Added an opt-in real hardware check in `tests/process-isolation.cjs`. Run the same command with `LUMEX_TEST_VIDEOTOOLBOX=1`. It requires production encoder detection to choose VideoToolbox, verifies that no software retry occurs, checks one HEVC output track, and decodes the output. This run failed: production detection selected `libx264` instead of VideoToolbox.
- A separate one-frame 256×256 HEVC VideoToolbox probe using `/opt/homebrew/bin/ffmpeg` passed outside Seatbelt. The identical probe through production `launchRemuxTool` failed with `Cannot create compression session: -12908`. Thus hardware availability alone does not establish sandboxed hardware encoding. No sandbox permissions were changed during verification.

The initial hardware failure above was resolved locally: VideoToolbox workers now receive only the named `com.apple.trustd.agent` and `com.apple.coremedia.videoencoder` Mach services and the `IOSurfaceRootUserClient` device class. Ordinary ffprobe/software workers retain their prior profile. Hardware output also uses even-dimension padding, preventing VideoToolbox from cropping odd source dimensions. The opt-in hardware check passed with one HEVC track at 256×254 and a full decode, without software retry. Private-file and network denial assertions now run against both profiles. Item 2 is verified on this Apple Silicon Mac. Windows was not run in this session; Intel macOS is no longer supported. The hardware test is opt-in so hosted CI without accessible hardware continues to exercise deterministic software retry.

## Apple Silicon only macOS releases (2026-12-03)

Removed Intel from native CI, release builds, packaging targets, and release asset staging. The packaging hook rejects non-arm64 macOS targets; the local updater requires native arm64 Node.js. Windows x64 targets are unchanged. Verified release staging and packaging guard tests locally on MacBook-Air.local (Apple Silicon); actual release publishing was not run. Next Windows check: run the existing release-assets test and Windows packaging job in CI.

## Local suite evidence supplied by the user (2026-12-03)

The user supplied successful terminal output from `app/`; these results were not independently rerun while recording them. The build produced an arm64 LumexPlayerHelper with 50 bundled libraries. The terminal transcript does not identify the hostname, macOS version, or exact source revision; the working tree has local changes.

| Command | Result |
| --- | --- |
| `npm run build` | Passed TypeScript, renderer copy, and native helper build. |
| `node --test tests/process-isolation.cjs` | 14 passed, 0 failed, 7 skipped: six Windows-only tests and the opt-in macOS VideoToolbox test. |
| `node --test tests/dlna-security.cjs` | 13 passed, 0 failed, 0 skipped. |
| `npm run test:mac-player` | Passed native Electron/player integration. |
| `npm run test:stream` | 10 passed, 0 failed, 0 skipped. |

The initial suite run verifies native software retry and isolation. The user subsequently reported that the following opt-in VideoToolbox command also passed from `app/`:

```sh
LUMEX_TEST_VIDEOTOOLBOX=1 LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1 node --test --test-name-pattern="Deep Clean|buildRemuxArgs" tests/process-isolation.cjs
```

This follow-up verifies sandboxed VideoToolbox encoding of one playable primary HEVC track, even-dimension padding, and decoding without software retry. The result is user-reported; no follow-up terminal output or exact test counts were supplied.

At the time of this initial run, manual filtering and enabled-cache persistence were pending; see the follow-up results below. Windows-only strict remux coverage remains unverified on macOS. HDR display behavior, packaged installation/update, and real Drive request tracing remain open.

## Filtering and cache fixture follow-up (2026-12-03)

Verified on MacBook-Air.local, Apple Silicon arm64, macOS 27.3 (26C5056a), with the locally modified source tree:

- `npm run test:stream`: 11 passed, no failures or skips. Expanded the encrypted local HTTP fixture test to cover both the macOS 0 GiB default and an explicitly enabled cache. After restarting rclone, the saved range is read without another upstream media GET or an increase in Drive read accounting. The test also checks the 50 GiB setting, rejection of an invalid size, disabling caching, and preservation of existing ranges. Settings and cached fixture data are isolated in a temporary directory, removed after the test; actual app settings are untouched.
- `npm run test:folders-ui`: passed with actual host platform reporting. Added real renderer interactions for the cache selector default/save/reopen, Deep Cleaned only checkbox save/reopen, and the TV Sharing status pill. IPC is mocked; this does not establish a real sharing session or visual layout quality.
- `node --test tests/dlna-security.cjs`: 13 passed, no failures or skips. Existing checks cover persisted Deep Clean policy, reencode versus remux markers, and library/picked/single scopes. Policy tests mock subprocesses; the separate real MKV test covers sandboxed conversion.

Windows was not run for the expanded tests. Next Windows check: run `npm run test:stream` and `npm run test:folders-ui`; verify the 10 GiB default and unchanged warm-cache behavior.

The manual library and single-movie filtering checks were subsequently confirmed by the user; see manual follow-up below. Manual picked-movie scope, active-worker shutdown, real Drive request tracing, and packaged-app checks remain open.

## Item 4: macOS worker RSS watchdog (2026-12-03)

Native macOS tests verify that a worker touching 128 MiB is killed with SIGKILL under a 64 MiB test budget while a peer remains alive, and cover disposal and spawn failure. Production budgets are 768 MiB / 2 GiB / 4 GiB for probes / remux and DLNA / players. Verified on MacBook-Air.local (macOS 27.3): TypeScript build; isolation suite (16 passed, 7 platform/opt-in skips); all three focused watchdog tests including repeated sampling failures; streaming suite (11 passed); DLNA suite (13 passed); `npm run test:mac-player` (passed native helper playback, controls, loopback reuse, and recovery). Windows already implements Job Object memory limits and CPU-rate caps. This watchdog is macOS-only and does nothing on Windows. The pending Windows check is regression verification only, not missing containment implementation: run `npm run test:win-sandbox` and a small native playback/remux fixture to confirm Job Object behavior remains intact. Full-duration high-resolution playback and packaged-app RSS behavior have not been tested for these budgets. macOS CPU-rate throttling remains open.

## Deep Clean output expansion fix (2026-12-03)

Reproduced the reported upload failure locally using `fixtures/development-60s.mp4`: native Deep Clean failed with “Remux output reached its size limit.” The quality-based encoder can expand this compressed clip beyond the lossless-remux allowance of input size plus 25% (minimum 512 KiB overhead).

Deep Clean now uses a separate output budget: four times input size with a 64 MiB minimum and a 320 GiB absolute ceiling. Standard remux limits remain unchanged. Disk-space reservations, native file-size limits, output monitoring, and stricter explicit `maxOutputBytes` limits still apply. This is a bounded expansion allowance, not a guarantee that every re-encode fits.

Verified on MacBook-Air.local, Apple Silicon arm64, macOS 27.3 (26C5056a): TypeScript build and six targeted resource/Deep Clean checks passed without skips, including real VideoToolbox and software fallback. The new native regression re-encodes the complete 60-second MP4 fixture beyond the old budget, checks video/audio tracks and duration, fully decodes it, then verifies rejection and staging cleanup with a deliberately small explicit limit. This tests the production local-input sandboxed encode; the user’s actual Drive upload has not been retried here.

Broader follow-up: the full `tests/process-isolation.cjs` suite passed 19 tests with only six Windows-only skips when VideoToolbox was enabled. The native encrypted-remote ingest/on-demand Deep Clean integration also passed (one test, no skips). The encrypted remote is disposable and locally backed; this does not establish a live Drive upload result.

Windows pending: run `npm run build:win-sandbox`, `npm run build:ts`, then `LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1 node --test --test-name-pattern="Deep Clean|buildRemuxArgs|Remux reservations" tests/process-isolation.cjs` with the environment variable set using PowerShell syntax. Confirm complete fixture output and explicit-limit cleanup in AppContainer. The native CI Deep Clean name filter includes the new regression.

## Manual Deep Clean filtering follow-up (2026-12-03)

In the ongoing Mac verification session (MacBook-Air.local, Apple Silicon), the user reported that the retried cloud upload completed with a Deep Cleaned marker, then confirmed the following requested checks passed:

- Enabling **Deep Cleaned only** and starting TV Sharing displays the corresponding status label.
- The TV lists the Deep Cleaned `deepclean` fixture and excludes the standard-cleaned `development-60s` fixture.
- Individual **Share to TV** rejects `development-60s` and starts successfully for `deepclean`.

These are user-reported manual results, not an independently observed UI session or proof of content sanitization. The TV model and packaged/source app version were not recorded. Playback quality, manual picked-movie scope, and Windows manual parity are not established by this confirmation.

## Native strict remux and interrupted-replacement recovery (2026-12-03)

Verified on MacBook-Air.local, Apple Silicon arm64, macOS 27.3 (26C5056a), using generated media and disposable, locally backed rclone crypt storage. Personal library files, real Drive data, installed apps, and active transfers were not changed.

- Expanded the existing Windows strict-remux fixture test to run on macOS too. A two-second HDR10 HEVC/AAC MKV contains SRT, ASS, and WebVTT subtitles, a font attachment, source titles, and trailing bytes. File and pipe inputs preserve the encoded video/audio packet hashes and HDR color tags; retain the allowed SRT/WebVTT text and timings as SRT; and exclude ASS, attachments, source titles, and trailing bytes. Outputs expose duration/bitrate and pass a seek-and-decode check.
- A small explicit output budget rejects the fixture and removes staging output. Stalled input times out and is cancelled. A separate cancellation injected at the production worker-launch boundary, after probing and staging creation, also removes the staged file. This is deterministic cancellation injection with a real sandboxed launch, not a manual Cancel-button check.
- A separate native Seatbelt/FFmpeg test verifies the kernel file-size cap using a regular output descriptor and termination under a one-second CPU-time limit. This exposed and fixed a unit conversion bug: macOS `/bin/sh` takes `ulimit -f` in 1024-byte blocks, while the code supplied 512-byte units. The previous native ceiling was twice the requested size; the parent output monitor and FFmpeg cutoff were separate protections. Native ceilings now round to the next KiB.
- The existing local-input MP4 fixture with end-of-file metadata also passes remuxing. This does not establish streamed MP4 parity.
- Expanded native encrypted-ingest integration reconstructs two durable interruption states using real remote renames and persisted recovery journals: original parked before publication, and replacement published before backup retirement. Production `startCleanRecovery()` restores the original or retains the published replacement respectively, verifies exact movie bytes, removes staging/backup/journal files, and records the cleaning marker for the published result. No app process was forcibly crashed; the test reconstructs its durable remote/journal states.

The broader run exposed an authentication-test timing issue on rclone 1.76.0/APFS: a server-side clone bypassed the fixture bandwidth limit and closed the RC endpoint before probing. The test now disables the Copy feature for its throttled fixture only; the isolated authentication test passes.

Added the strict-remux and macOS resource-limit checks to native Windows/macOS CI. Missing prerequisites fail when `LUMEX_REQUIRE_NATIVE_REMUX=1` is set. CI and Windows execution have not been observed in this session.

Validation: TypeScript build passed. With native requirements and VideoToolbox enabled, the combined `process-isolation.cjs`, `clean-swap.cjs`, and `rclone-rc-auth.cjs` run passed 34 tests, failed none, and skipped five Windows-only tests. `git diff --check` passed.

To repeat from `app/` on macOS:

```sh
npm run build:ts
LUMEX_REQUIRE_NATIVE_REMUX=1 node --test --test-name-pattern="strict remux retains|macOS remux worker" tests/process-isolation.cjs
LUMEX_REQUIRE_NATIVE_REMUX=1 node --test --test-name-pattern="Native ingest and on-demand Deep Clean" tests/rclone-rc-auth.cjs
node --test tests/clean-swap.cjs
```

Windows next check: build the sandbox launcher, set `$env:LUMEX_REQUIRE_NATIVE_REMUX = "1"`, then run the same Node commands. The native file-size/CPU-time test is macOS-only; Windows keeps its existing AppContainer/Job Object checks. Compressed-MKV default-budget expansion remains covered only by the existing Windows-only test, not this new Mac fixture run. Real Drive replacement recovery, streamed MP4 edge cases, and packaged-app behavior remain outside this result.

## Native macOS seek previews (2026-12-03)

Native macOS playback now stages the prepared BGRA preview in a private session directory and grants the helper read-only access to that exact file. The cache path and surrounding directory are not granted. The fixed path is passed at startup, refreshed on movie load/reuse, cleared when no preview exists, and removed on session cleanup. Windows preview staging is unchanged.

Verified on the local Apple Silicon Mac: `npm run build`, `npm run test:player` (33 passed, one optional external-mpv test skipped), `npm run test:stream` (11 passed), and `npm run test:mac-player` passed. The native integration uses a synthetic local BGRA preview and the existing local video fixture, exercising playback and player reuse without Drive sprite downloads. Session tests cover staging, replacement, clearing, and actual Seatbelt enforcement: exact-file reads succeed; original-cache reads, preview writes, and sibling creation fail.

The user confirmed seek-bar hover previews work on the local Mac after this fix. This confirms visible hover rendering; switching to another movie and one without a sprite still needs a manual check for correct replacement and no stale image. Automated integration verifies native playback with staged previews, not visible hover-image rendering. Installed/packaged apps were not updated.

Windows next check: on a Windows machine, run `npm run test:player` and `npm run test:win-sandbox`, then hover a sprite-enabled movie and switch titles in the same player; confirm existing AppContainer previews still work. Windows execution was not performed in this session.
