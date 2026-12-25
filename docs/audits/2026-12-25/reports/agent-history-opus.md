# Where coding agents lose time in Lumex

Report only. No tracked file, setting, commit or GitHub state was changed. Measured at commit c2365f7.

## Short version

- Agents were active for about 26.5 h. Tools ran for about 7.0 h of that; most of the rest is the model thinking and writing. Approvals cost almost nothing.
- The largest compute waste is recompiling TypeScript. The history has about 1,120 compiler runs, 491 of them with no edit since the previous compile. Incremental compiling cuts a run from 3.2 s to 1.0 s.
- The slowest suite code is one block, "FFmpeg integration" in `web-share-hls.cjs`: about 100-140 CPU-seconds per run, and it runs in both `test:safety` and `test:sharing`.
- New worktrees lack `resources-bin`, so 23 FFmpeg tests disappear while `test:sharing` still passes. This is a correctness gap, not a time saving: fixing it makes worktree suites slower.
- The most common avoidable tool mistake is an unquoted glob in zsh: 127 calls.

## Coverage and method

| | Claude Code | Codex |
|---|---|---|
| Transcripts | 141 (129 sessions, 12 subagents) | 28 |
| Period (local time) | 6 Dec 11:46 - 25 Dec 20:38 | 11 Dec 13:32 - 20 Dec 13:21 |
| Tool calls | 5,662 | 1,887 |
| Shell calls | 5,113 | 1,618 |

- Excluded: this audit and other sessions that started from 25 Dec 20:50 UTC, and the one Codex session outside Lumex (only its header line was read).
- **Claude durations:** tool result time minus call start. A real start record exists for 601 calls; the others use the time the call was written, so a call queued behind a parallel sibling can look too long. In the 601, that queueing was 424 s in total, median 0.02 s.
- **Codex durations:** the recorded start and end of each command.
- **Compound commands** are put in one category, so category totals are approximate. Compiler runs are counted from script names in the command text; loops are counted once per name.
- **"No edit since"** means no Edit/Write, recorded file change or common shell write in that session. It cannot see edits by another session in the same checkout.
- **Benchmarks:** an 8-core, 16 GB Mac with other agents working (load 5-60). Wall times are noisy, so CPU time is given where it matters. Experiments that needed a code change ran in a temporary copy, now deleted.

## 1. Tool-call time

| Part | Claude | Codex |
|---|---|---|
| Active time | 21.2 h | 5.2 h |
| Tools running (overlaps merged) | 5.4 h | 1.6 h |
| Idle between turns (not counted as active) | 94 h | 37 h |

- After a tool result, the next Claude call starts 4.1 s later at the median, 10.1 s on average. Codex: 6.3 s median. This is the price of any avoidable extra call.
- 77% of shell calls finish in under 1 s. The 602 calls of 10 s or more hold 85% of shell time.
- 4,595 of 5,018 Claude tool messages held a single call.

Shell time by type (6.98 h in total):

| Type | Calls | Total | Median | p95 |
|---|---|---|---|---|
| Ad-hoc node/python scripts | 769 | 3,140 s | 0.16 s | 26 s |
| `test:safety` | 131 | 3,036 s | 18.0 s | 65 s |
| `node --test` on chosen files | 408 | 2,826 s | 2.0 s | 31 s |
| Search/read (includes some custom GUI scripts) | 3,099 | 2,422 s | 0.05 s | 0.3 s |
| Native builds | 274 | 2,138 s | 0.6 s | 53 s |
| Window launches | 116 | 1,829 s | 6.1 s | 38 s |
| Commands that sleep or poll | 57 | 1,742 s | 12.7 s | 102 s |
| `test:stream` | 79 | 1,494 s | 17.9 s | 48 s |
| `test:sharing` / `test:web-share` | 30 | 1,266 s | 42.7 s | 125 s |
| ffmpeg/ffprobe | 241 | 1,182 s | 0.16 s | 30 s |
| Local git | 880 | 846 s | 0.07 s | 1.1 s |
| `npm run build` | 69 | 696 s | 4.0 s | 40 s |
| `build:ts` / `tsc` | 76 | 371 s | 2.2 s | 19 s |
| `typecheck` | 101 | 164 s | 1.5 s | 3.2 s |
| `npm ci` / install | 11 | 46 s | 1.9 s | 24 s |

**Waiting, kept apart from execution**

- Human approval: 5 rejected shell calls and 17 automatic permission checks, seconds in total. Questions to the user: 6, 458 s.
- Waiting for subagents: 12 calls, 1,159 s. Background starts: 17.
- Sleep/poll commands: 1,742 s, but only about 380 s is literal `sleep`; the rest is the work around it.

**Failures**

- 141 outputs contained failing tests, and 131 of them were not flagged as errors because the command was piped through `grep` or `tail`.
- Two commands stopped at the 120 s limit. Timeouts are not a real cost here.

## 2. Compute

- **Compiles:** 1,121 runs: 653 into `dist`, 257 `typecheck`, 135 into a temporary folder (`test:player`, `test:sync`, `test:updater`), 76 direct. 383 were second or later compiles inside one command.
- **Suite reruns with no edit:** about 40, 656 s including whatever shared the command. Smaller than expected.
- **Test overlap:** 22 of the 23 files in `test:sharing` are also in `test:safety` (37 files). `test:headless:built` contains all 8 `test:local` files and 9 of 10 `test:stream` files. The suites list 127 files in total, 84 of them different.

Measured now (medians):

| Command | Wall | CPU (user) |
|---|---|---|
| `tsc`, full | 3.2 s | 6.0 s |
| `tsc`, incremental, one file edited | 1.0 s | 2.1 s |
| `tsc`, incremental, nothing changed | 0.76 s | 1.5 s |
| Native Mac player, rebuilt by every `npm run build` | 1.7 s | 1.2 s |
| `test:sharing:built`, media tools present | 90 s | 157 s |
| `test:sharing:built`, media tools missing | 7.6-11.2 s | 11-17 s |
| `test:safety:built`, media tools present | 73 s | 189 s |
| `web-share-hls.cjs` alone | 32 s | 98 s |
| Same file without "FFmpeg integration" | 1.0 s | 0.6 s |
| `tests/direct-stream.cjs` | 14.8 s | 2.9 s |

The 73 s and 90 s were taken at load 14-17. In the history from 20-23 Dec, `test:safety` took 33-39 s and `test:sharing` typically 40-45 s.

## COMPUTE WINS, ranked

### 1. Compile incrementally
- **Evidence:** 1,121 compiles; 491 with no edit since the last one.
- **Lost:** about 910 runs (`dist` plus `typecheck`) x 2.2 s = 33 min wall and roughly 1 h CPU in 19 days.
- **Smallest fix:** `incremental` in `tsconfig.json` with `tsBuildInfoFile` inside `dist/`; a separate info file for `typecheck`.
- **Saving:** about 2.2 s and 4 CPU-seconds per compile. The first compile in a new worktree is still a full one.
- **Tried to disprove:** type errors are still reported on every repeat run, and deleting all of `dist/` triggers a full rebuild. But deleting a single file from `dist/` does **not** bring it back. Keep the info file inside `dist/`, and make release builds start clean.
- **Risk:** low to medium. **Confidence:** high.

### 2. One build and one test run for the final check
- **Evidence:** 103 commands ran more than one suite; 37 ran three or more (21 sessions, 1,613 s). Each suite compiles again, and safety plus sharing runs 22 files twice.
- **Measured:** typecheck plus seven suites one by one took 125 s and 173 s. The same 79 files after one build took 86 s and 66 s. Both ways reported the same failures.
- **Smallest fix:** a `test:all` script: typecheck, one build, one `node --test` over the unique files, then the gateway tests.
- **Saving:** 40-105 s per full check. For the 37 past commands, a rough 10-15 min, since most ran fewer suites.
- **Tried to disprove:** safety and sharing ran back to back with no edit only 6 times, because `test:sharing` dates from 21 Dec. A `test:all` could also tempt agents to run everything for small changes; describe it as the final check only.
- **Risk:** low. **Confidence:** medium-high (two runs each way; overlaps with win 1).

### 3. Shorten the HDR-to-SDR test clip
- **Evidence:** one test, `?video=h264: HEVC 10-bit HDR10...`, uses about 54 CPU-seconds, around half of its file.
- **Occurrences:** about 109 full runs of that file since 14 Dec (64 through suites, 45 direct).
- **Smallest fix:** in `web-share-hls.cjs`, encode 7 s instead of 10 s. It passed 3 of 3 runs, at 42.5 CPU-seconds. 6.1 s also passed (37 CPU-seconds); 5 s fails because the test needs a second segment.
- **Saving:** about 12 CPU-seconds and 2 s wall per run; about 20 CPU-minutes over the past runs.
- **Risk:** low; the second segment gets shorter. **Confidence:** high on CPU, medium on wall time.

### 4. Skip the native Mac player build when its inputs are unchanged
- **Evidence:** 202 commands ran a full `npm run build`; 115 were in sessions that had not mentioned the native Mac code.
- **Lost:** about 1.7 s each, 3-6 min in total. More in worktrees without `resources-libmpv-mac`, where builds took 7-12 s.
- **Smallest fix:** a freshness check like the Windows one in `ensure-native-player.mjs`, covering `native/mac`, the build script, icon, entitlements and libmpv. `LUMEX_SKIP_NATIVE_PLAYER=1` already exists.
- **Risk:** medium; a missed input leaves a stale player, and sandbox tests need the launcher. Never skip in release builds. **Confidence:** medium.

### 5. Split `direct-stream.cjs`
- **Evidence:** it uses 2.9 CPU-seconds but takes 14.8 s, mostly waiting on restart timers. `test:stream` appears 108 times.
- **Smallest fix:** move the three rclone-restart tests to their own file. Running the two halves side by side took 11.1 s, with all tests passing in 3 of 3 runs.
- **Saving:** 3.7 s per run, about 7 min over the past runs. No CPU saved.
- **Risk:** low; remember to list the new file in every script. **Confidence:** high.

## TOOL CALL WINS, ranked

### 1. Quote globs in zsh
- **Evidence:** 127 calls in 79 sessions printed `no matches found`. Of 63 commands with an unquoted `--include=*.ext`, 53 failed. Only 9 of the 127 were flagged as errors, so a skipped search can pass for "no hits".
- **Lost:** 9-21 min at 4-10 s per extra round trip, if each one caused an extra call. That is an upper bound; only some were clearly retried.
- **Smallest fix, one AGENTS.md line:** "The shell is zsh: quote globs (`--include='*.ts'`) or use `rg -g '*.ts'`."
- **Risk:** none. **Confidence:** high on the count, medium on the time.

### 2. Save suite output to a file, then search it
- **Evidence:** 36 times a failing test run was followed at once by another test run with no edit, often only to see more of the output. 324 s of reruns plus 36 round trips.
- **Smallest fix, one AGENTS.md line:** "Send suite output to a log file and search the log; don't rerun to see details."
- **Saving:** up to 8-10 min over the period. Some reruns were narrower or checked for flakiness, so expect less.
- **Risk:** none; also print the exit code, since pipes hid it in 131 of 141 failing outputs. **Confidence:** medium.

### 3. Set up new worktrees with one command
- **Evidence:** of 16 worktree sessions, 15 ran suites and all 15 had to work out dependencies themselves. 7 first hit a missing `tsc` or `electron` (9 failed calls). 11 of the 15 never copied `resources-bin`.
- **Hidden failure:** without it `test:sharing` runs 503 tests instead of 526 and still passes. At least 5 worktree sessions on 15 Dec were in that position.
- **Smallest fix:** a short setup script or AGENTS.md line: `npm ci` in `app/`, then `cp -cR` of `resources-bin` and `resources-libmpv-mac` from the main checkout. Also print a clear warning when the FFmpeg tests are skipped.
- **Saving:** only 1-2 min over the period. The gain is trustworthy results, and suites in worktrees will take **longer**.
- **Risk:** low; copy, don't link, so a worktree cannot change the main checkout's files. **Confidence:** high.

### 4. Rebuild the outdated bundled FFmpeg once
- **Evidence:** `resources-bin/ffmpeg` in the main checkout dates from 16 Dec; its build script changed on 22 Dec. `fragmented MP4 becomes an ordinary one` therefore fails with "This FFmpeg is too old". It showed up in 10 outputs across 5 sessions, and it fails today.
- **Smallest fix:** run `npm run build:mac-ffmpeg` in the main checkout (past builds took roughly 110 s). I did not, since that checkout was off limits.
- **Saving:** removes a permanent red test each agent has to explain. Time not measured.
- **Risk:** low. **Confidence:** high on the cause; the rebuild itself is untested.

### 5. Send independent reads together
- **Evidence:** 92% of Claude tool messages held one call. In 584 of 1,778 back-to-back read steps, the second did not visibly depend on the first.
- **Saving:** at most 40-98 min. The check only compares file names and line numbers, so the real figure is probably far lower.
- **Smallest fix:** one AGENTS.md line, though general agent instructions already say this.
- **Risk:** larger outputs. **Confidence:** low.

## Checked and rejected

- **Faster `npm ci`:** 1.4 s with a warm cache; 11 calls in the whole history.
- **Running the HLS integration tests at the same time:** wall fell from about 32 s to 24 s, but CPU rose about 30% and a timing test failed in 1 of 3 runs. It would add flaky failures.
- **Speeding up `process-isolation.cjs`:** 17 s, but it runs alongside the longer HLS file, so `test:safety` would not finish sooner.
- **Fewer approval prompts:** almost no time is spent there.
- **libmpv/FFmpeg builds (1,299 s):** 17 of 20 happened on 7 Dec during one-off build work.
- **Window launches:** mostly 6-8 Dec, before the rule against them. I could not tell which later ones the user had asked for.
- **Large outputs:** 838 calls over 10,000 characters make up 52% of all output, but they are spread over normal reading of large files. No single fix stood out.

## Also noticed

- The headless suites left state files in my worktree's root (`media-overrides.json`, `poster-cache.json`, `web-share-trust.json`, `.lumex-dev/`, `diagnostics/`). In the main checkout those could be real development data. I did not trace which tests write them, or whether existing data is at risk.
- Two empty files, `app/tsc` and `app/lumex@2.0.12`, are committed. They look like the result of a mistyped shell redirect.

## Limits

- Savings overlap: compute win 1 reduces what win 2 saves.
- Time lost to failed calls is estimated from the average round trip, not measured call by call.
- Suite durations are from a busy machine, and the test count grew quickly during the period, so past and present times are not directly comparable.
