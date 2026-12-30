# Local AI & Library Intelligence Roadmap

Planned local-model features for Lumex. All inference runs on the user's own hardware (starting with the `pc-wsl` RTX 3070 service at `127.0.0.1:8788`, auto-unloading GPU VRAM when idle), stays optional with graceful offline fallbacks, and preserves Lumex's [media safety and sandboxing](../reference/media-safety.md) invariants (untrusted media containers are decoded inside sandboxed FFmpeg workers before any model sees PCM/text/bitmaps, and untrusted raw container metadata is never copied through verbatim).

---

## 1. Audio & Subtitle Intelligence, Filtering, and Smart Defaults *(in progress)*

Keep only useful languages, remove track clutter, fix `Unknown` labels, convert Blu-ray PGS bitmaps to clean text subtitles, and auto-select the right tracks on playback.

### Rules
- **Kept languages (audio & subtitles):** `{ originalLanguage, en, sv, da }` — keep all non-commentary versions within those languages (e.g., TrueHD Atmos, AC3 5.1, Forced, SDH), and **delete** all other languages plus tracks labeled/flagged as **Commentary** or **Audio Description**.
- **Safety rail:** Never produce a file with `0` audio tracks; low-confidence or all-drop outcomes route to the Review Queue instead of deleting blindly.
- **Clean synthesized titles:** Generate safe labels purely from validated fields (e.g., `English · TrueHD Atmos 7.1`, `English (Forced)`, `English (SDH)`, `Swedish`, `Danish`).
- **Default playback selection** (when the user has not manually chosen a track for that movie):
  - **Audio:** Highest-quality main track in `originalLanguage` (codec tier → channel count), ignoring ripper `default` flags and commentary/AD.
  - **Subtitles:**
    - If `originalLanguage ∈ {en, sv, da}`: **Forced** subtitle in `en` (fallback `sv` → `da`), otherwise **Off**.
    - If `originalLanguage` is foreign (outside `{en, sv, da}`): **English full non-SDH** (fallback English SDH → Swedish → Danish).

### Architecture
- **Local `media-ai` service** (`~/root/services/media-ai` on `pc-wsl`, `systemd --user`, `127.0.0.1:8788`, reachable from Windows via WSL2 `networkingMode=mirrored`):
  - `POST /detect-audio-language`: `faster-whisper` (`large-v3-turbo` on CUDA) + Silero VAD running in a child process that exits after 3 min idle (returning VRAM to baseline).
  - `POST /detect-text-language`: `lingua` language detection (Nordic `sv` / `da` / `no` / `en`) + `Forced` and `SDH` classification.
  - `POST /ocr-pgs`: RapidOCR on PGS bitmap cues or `.sup` streams (supports `maxCues` sampling for fast language checks before full OCR).
- **Parallel probing on upload & existing-library scan:**
  - Fix `remux.ts` (preserve audio language tags on Clean Container) and `remux-input.ts` (2-letter/BCP-47 language tags, `title`/`disposition` probing, scan all streams before the 32-subtitle cap).
  - Fast deterministic classification first; only untagged/`und` or ambiguous tracks call `media-ai` (using sandboxed FFmpeg to seek/extract raw 16 kHz mono PCM clips or sample subtitle cues).
- **Review Queue for low-confidence tracks:**
  - Save longer speech audio snippets (~30–45 s across 2–3 spots) or sample subtitle lines/images locally so the user can listen/skim in-app and click `Original` / `EN` / `SV` / `DA` / `Delete` before any destructive trim runs. Auto-delete snippets once resolved.
- **Single-pass PGS → SRT via sidecars:** *(built and tested headlessly on Windows; macOS and the Settings page still need a manual check)*
  - During Clean Container, the same sandboxed FFmpeg worker copies kept (and `und`) PGS and ASS tracks to a second pipe, and Lumex saves them as small local `.sup` / `.srt` files while streaming the clean text-only MKV to `rclone rcat` (no double-downloading 60 GB movies, preserves Clean Container's text-only security rule).
  - OCR kept `.sup` tracks into `Movie.<lang>[.forced|.sdh].srt` sidecars (auto-loaded by `sidecar-subtitles.ts` across desktop, Mac, Web Share, and DLNA without burn-in transcoding). `und` tracks are sampled first (`maxCues: 15`); unclear ones go to the Review Queue.
  - Saved tracks wait while the service is offline and are converted when it returns.
  - Not covered yet: Deep Clean started directly on a cloud movie that was never cleaned.
- **Existing library support:** Scan existing cloud movies, skip already-clean files, review any flagged tracks, and replace safely via `clean-swap.ts`.

---

## 2. Local Qwen for Raw Filename Standardization & OCR Proofreading *(built and verified)*

Optional local text LLM (`Qwen3.5-9B` / `4B` via `llama.cpp` inside `media-ai`, with idle VRAM unload; thinking mode disabled by default for fast structured JSON and enabled only for ambiguous reasoning).

### Scope
- **Standardizing messy filenames on Drive & local libraries:** *(built and verified)*
  - Scans non-standardized filenames (whole library or one/more selected movies via **Settings → Tracks → Fix messy titles → Select movies**), including release-tag filenames and files with old manual overrides.
  - Fast-paths unambiguous TMDB matches (running TMDB lookups 4-wide) without calling the LLM; for cryptic/ambiguous files, probes the container header (`probeTitleHeader`) and sends filename, parent folders, container `title` tag, runtime, audio languages, and TMDB candidates to `POST /parse-title` (serialized for VRAM; retries once with `thinking: true` when confidence is low and multiple candidates exist).
  - Formats clean, cross-platform filenames (`Title (Year) - Edition [Resolution HDR Source].ext` for movies, `Show (Year) - S02E08 [Resolution HDR Source].ext` for TV episodes) so `parseTitle` and `resolveEpisode` parse them cleanly without overrides.
  - Verifies every match against TMDB (title + runtime sanity check); Review Queue cards show the TMDB poster, an Old → New filename diff, 5-at-a-time pagination with expand, and per-card **Rename** loading states.
  - **Rename** / **Rename verified** runs up to 5 concurrent `rclone moveto` renames on Drive (with live progress), moves matching sidecar subtitles (`.srt`/`.ass`/`.ssa`/`.vtt`) and movie copies, migrates playback/metadata/Deep Clean state, and clears redundant `title`/`year`/`media`/`poster` entries from `media-overrides.json`.
- **OCR proofreading for Blu-ray PGS → SRT:** *(built and tested headlessly on Windows)*
  - Runs a bounded-chunk local proofreading pass over OCR'd SRT cues (`pgs-ocr.ts`) while preserving every timestamp verbatim, fixing remaining OCR mistakes (`l`/`I`, `rn`/`m`, Swedish/Danish `å/ä/ö/æ/ø` diacritics). Falls back cleanly to the un-proofread SRT if the LLM endpoint is offline or not yet configured.

### `media-ai` HTTP contract
- `GET /health`: returns `"llm": { "ready": true, "model": "Qwen3.5-9B" }` (when absent or `ready: false`, Lumex skips LLM steps gracefully).
- `POST /parse-title`:
  - Request: `{ filename, parentFolders?, containerTitle?, runtimeSec?, audioLanguages?, candidates?: [{ tmdbId, kind, title, originalTitle?, year?, runtimeMin? }], thinking?: boolean }`
  - Response: `{ kind: "movie" | "tv", title, year?, edition?, season?, episode?, tmdbId?, confidence, confident, reason? }`
- `POST /proofread-srt`:
  - Request: `{ cues: [{ index, text }], language? }`
  - Response: `{ cues: [{ index, text }] }` (timestamps stay in Lumex and are never sent to the LLM).

---

## 3. Letterboxd Sync + Qwen-Powered Discover Recommendations *(after #2)*

Upgrade Discover (`discover.ts` / `recommendations.ts`) with high-signal explicit ratings and LLM taste re-ranking.

### Letterboxd integration (no login, no API key, no scraping)
- **One-time CSV/ZIP import** (`Settings → Data → Export Your Data`): import full lifetime history from `ratings.csv`, `watched.csv`, `likes/films.csv`, and optionally `watchlist.csv`.
- **Automatic live RSS sync** (`https://letterboxd.com/<username>/rss/`): periodically sync new diary entries automatically — Letterboxd's official RSS includes `<tmdb:movieId>`, `<letterboxd:memberRating>`, `<letterboxd:memberLike>`, and `<letterboxd:rewatch>` directly in the XML.
- **Immediate recommender gains:**
  - Exact `0.5★–5.0★` positive & negative seed weights in `recommendations.ts` (replacing coarse watch-only signals).
  - Automatic "already seen" exclusion so Discover stops recommending films watched elsewhere.

### Qwen Discover upgrades
- **Taste-profile re-ranking:** Synthesize a cached private taste profile from top positive seeds (4.5–5★ / liked / rewatched) and negative seeds (0.5–2★ / abandoned / dismissed), plus optional Letterboxd review notes, then re-rank Lumex's existing verified TMDB candidate pool (preserving posters, ratings, Watchlist matching, and JustWatch availability with zero hallucinations).
- **"Blindspot" picks:** Periodically prompt Qwen (with thinking enabled) for genuinely distinct recommendations outside TMDB's popular-blockbuster echo chamber, validate each against TMDB, and filter out owned/watched/dismissed films.
- **Optional franchise & universe grouping:** Build strict movie franchises directly from TMDB `belongs_to_collection` (ordered by release), with optional Qwen-assisted cross-franchise universes (e.g., MCU / Star Wars watch orders) and smart folders.

### Explicitly out of scope (skip)
- Generated "Why this?" explanation blurbs on Discover cards.
- Natural-language "What should I watch tonight?" chat/search prompts.
- Spoiler-free "Previously on…" TV episode recaps.
