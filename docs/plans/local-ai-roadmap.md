# Local AI & Library Intelligence Roadmap

Planned local-model features for Lumex. All inference runs on the user's own hardware, stays optional with offline fallbacks, and keeps to the [media safety](../reference/media-safety.md) rules: untrusted media is decoded in sandboxed FFmpeg workers, and raw container metadata is never copied through verbatim. The one exception is picture subtitles, which the service decodes itself when the user asks for text.

## Built

- **Track languages, cleaning and review:** the rules are in [media safety](../reference/media-safety.md#which-tracks-a-cleaned-movie-keeps).
- **Picture subtitles to text, on request,** with LLM proofreading: see [picture and styled subtitles](../reference/media-safety.md#picture-and-styled-subtitles).
- **File name cleanup** with TMDB and the local LLM, under **Cleanup → File names**.
- **Franchise and universe suggestions** from TMDB collections and the local LLM (`franchise-detector.ts`).

The service and its endpoints are described in [Local AI service](../reference/media-ai.md).

### Still open

- The manual **Track AI** check in [platform verification](../development/platform-verification.md).
- Conversion progress and skipping near-identical tracks, listed in the [public release checklist](public-release.md#ideas-to-sort).

### Decisions to keep

- **OCR never runs by itself.** It was slow and tied every download to the PC.
- **Default tracks** when the user has not chosen any for a movie (`track-policy.ts`):
  - **Audio:** the best main track in the original language, by codec and then channels. Ripper `default` flags are ignored.
  - **Subtitles:** for an English, Swedish or Danish title, or an unknown original language, forced subtitles only (English, then Swedish, then Danish), otherwise off. For any other title, full English, then English SDH, Swedish and Danish.

## Next: Letterboxd sync and Qwen-powered Discover recommendations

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

### Explicitly out of scope (skip)
- Generated "Why this?" explanation blurbs on Discover cards.
- Natural-language "What should I watch tonight?" chat/search prompts.
- Spoiler-free "Previously on…" TV episode recaps.
