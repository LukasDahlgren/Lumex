# Local AI service (`media-ai`)

An optional HTTP service that detects track languages, reads picture subtitles and runs a local text LLM. Its source is outside this repository. Lumex talks to it through `app/src/main/media-ai-client.ts`, which holds the exact types, size limits and timeouts. Without the service, tracks are kept and the LLM steps are skipped.

- **Address:** `http://127.0.0.1:8788` by default, changed under **Settings → Local AI** or with `LUMEX_MEDIA_AI_URL`. Only this computer, the home network and Tailscale are allowed.
- **Models:** `faster-whisper` (`large-v3-turbo`) with Silero VAD for speech, `lingua` for text, RapidOCR for picture subtitles, and `Qwen3.5-9B` or `4B` through `llama.cpp` as the LLM. Models unload when idle to free GPU memory.
- **Privacy and safety:** what the track features send is in [media safety](media-safety.md#finding-the-language-of-unknown-tracks). File name cleanup also sends the file name, parent folder names and the title stored in the file, and franchise grouping sends movie titles.

## Endpoints

All except `/health` are `POST` with JSON. `?` marks an optional field. A language result is `{ lang, confidence, confident, topCandidates: [{ lang, prob }] }`. The service writes Norwegian as `no`.

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /health` | | `{ ok, whisper: { model, device, loaded }, ocr: { ready }, textLang: { ready }, llm?: { ready, model } }` |
| `/detect-audio-language` | `{ clips: [{ positionSec, pcm16kBase64 }], hintLanguages? }` | Language result plus `{ speechSeconds, perClip: [{ positionSec, lang, prob, speechSeconds }] }` |
| `/detect-text-language` | `{ lines, totalCues?, durationSec? }` | Language result plus `{ forced, sdh }` |
| `/ocr-pgs` | `{ supBase64 }` or `{ cues: [{ startMs, endMs, pngBase64 }] }`, plus `{ langHint?, maxCues?, totalCues?, durationSec? }` | `{ srt, lines, cueCount, detected }`, where `detected` is a text language result |
| `/parse-title` | `{ filename, parentFolders?, containerTitle?, runtimeSec?, audioLanguages?, candidates?: [{ tmdbId, kind, title, originalTitle?, year?, runtimeMin? }], thinking? }` | `{ kind: "movie" or "tv", title, year?, edition?, season?, episode?, tmdbId?, confidence, confident, reason? }` |
| `/proofread-srt` | `{ cues: [{ index, text }], language? }` | `{ cues: [{ index, text }] }` |
| `/group-franchises` | `{ movies: [{ tmdbId, title, year?, collectionName? }], thinking? }` | `{ groups: [{ name, tmdbIds, order?: "release" or "chronological", reason? }] }` |

- PCM is signed 16-bit little-endian mono at 16 kHz.
- `thinking` turns on slower, deeper reasoning. It is off by default.
- Proofreading never sends timestamps; they stay in Lumex.
