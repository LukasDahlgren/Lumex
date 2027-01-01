const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const main = (name) => path.join(dist, "main", name);
const policy = require(main("track-policy.js"));
const { validateRemuxStreams } = require(main("remux-input.js"));
const { buildRemuxArgs } = require(main("remux.js"));

const ordinals = (tracks) => tracks.map((track) => track.ordinal);
/** The metadata written to one output stream: { language, title, disposition }. */
function output(args, stream) {
  const found = {};
  args.forEach((arg, i) => {
    if (arg === `-metadata:s:${stream}`) {
      const [key, ...value] = args[i + 1].split("=");
      found[key] = value.join("=");
    }
    if (arg === `-disposition:${stream}`) found.disposition = args[i + 1];
  });
  return found;
}

test("language tags of every length and region normalize to one code", () => {
  for (const [tag, expected] of Object.entries({
    en: "en", eng: "en", ENG: "en", "en-US": "en", en_GB: "en", "es-419": "es", "zh-Hant-TW": "zh",
    sv: "sv", swe: "sv", da: "da", dan: "da", nb: "nb", nn: "nb", no: "nb", nor: "nb", nob: "nb", nno: "nb",
    fre: "fr", fra: "fr", ger: "de", deu: "de", chi: "zh", zho: "zh", cmn: "zh", cn: "yue", yue: "yue", jpn: "ja", fil: "tl",
  })) assert.equal(policy.normalizeLanguageCode(tag), expected, tag);
  for (const tag of ["", " ", "und", "UND", "unk", "zxx", "mul", "mis", "qaa", "xx", "e", "invalid-lang", "eng; rm", "English", undefined, null, 7]) {
    assert.equal(policy.normalizeLanguageCode(tag), undefined, String(tag));
  }
  for (const [code, tag] of [["en", "eng"], ["sv", "swe"], ["da", "dan"], ["nb", "nor"], ["ja", "jpn"], ["fr", "fre"], ["de", "ger"], ["zh", "chi"], ["yue", "yue"]]) {
    assert.equal(policy.toMkvLanguageTag(code), tag);
  }
  assert.equal(policy.toMkvLanguageTag("nonsense"), "und");
  assert.deepEqual(["en", "sv", "da", "nb"].map(policy.languageDisplayName), ["English", "Swedish", "Danish", "Norwegian"]);
});

test("a title names the language only when the tag does not, and only unambiguously", () => {
  for (const [title, expected] of [["Swedish", "sv"], ["English (SDH)", "en"], ["Danish_Forced", "da"], ["Français", "fr"],
    ["日本語", "ja"], ["Englishman in New York", undefined], ["English dub of the Japanese film", undefined], ["constructor", undefined]]) {
    assert.equal(policy.languageFromTitle(title), expected, title);
  }
  assert.equal(policy.trackLanguage({ language: "eng", title: "Swedish" }), "en");
  assert.equal(policy.trackLanguage({ language: "und", title: "Swedish" }), "sv");
});

test("roles come from flags or titles, and an explicit flag beats the title", () => {
  const audio = (track) => policy.classifyAudioTrack(track);
  assert.ok(audio({ commentary: true }).commentary);
  for (const title of ["Director's Commentary", "Kommentar", "cast_commentary_2"]) assert.ok(audio({ title }).commentary, title);
  assert.ok(audio({ visualImpaired: true }).audioDescription);
  for (const title of ["Audio Description", "Descriptive Audio", "English AD"]) assert.ok(audio({ title }).audioDescription, title);
  assert.ok(!audio({ title: "ad break mix" }).audioDescription);
  assert.ok(!audio({ title: "Commentary", commentary: false }).commentary);
  const subtitle = (title) => policy.classifySubtitleTrack({ title });
  assert.ok(subtitle("Foreign parts only").forced && subtitle("eng_forced").forced);
  assert.ok(!subtitle("Non-Forced").forced);
  for (const title of ["SDH", "English [CC]", "Hearing Impaired", "Closed Captions"]) assert.ok(subtitle(title).sdh, title);
  assert.ok(!subtitle("Accurate").sdh);
});

const mixed = {
  audio: [
    { ordinal: 0, language: "eng", codec: "truehd", profile: "Dolby TrueHD + Dolby Atmos", channels: 8 },
    { ordinal: 1, language: "eng", codec: "ac3", channels: 6 },
    { ordinal: 2, language: "eng", codec: "aac", channels: 2 },
    { ordinal: 3, language: "eng", codec: "ac3", channels: 2, title: "Director Commentary" },
    { ordinal: 4, language: "eng", codec: "ac3", channels: 2, visualImpaired: true },
    { ordinal: 5, language: "fre", codec: "ac3", channels: 6 },
    { ordinal: 6, codec: "ac3", channels: 6 },
  ],
  subtitles: [
    { ordinal: 0, language: "eng", forced: true }, { ordinal: 1, language: "eng" }, { ordinal: 2, language: "eng", hearingImpaired: true },
    { ordinal: 3, language: "ger" }, { ordinal: 4, language: "swe" }, { ordinal: 5, title: "Danish" }, { ordinal: 6, title: "French" },
    { ordinal: 7, language: "eng", title: "Commentary" }, { ordinal: 8 },
  ],
};

test("the filter keeps every version of the wanted languages and unknown tracks", () => {
  const kept = policy.filterTracksForRemux(mixed, { originalLanguage: "en" });
  assert.deepEqual(ordinals(kept.audio), [0, 1, 2, 6]);
  assert.deepEqual(ordinals(kept.subtitles), [0, 1, 2, 4, 5, 8]);
  assert.equal(kept.audioFallbackKept, undefined);
  assert.equal(kept.unknownOriginalKept, undefined);
  assert.deepEqual(kept.dropped.filter(({ type }) => type === "audio"), [
    { type: "audio", ordinal: 3, reason: "commentary" },
    { type: "audio", ordinal: 4, reason: "audio-description" },
    { type: "audio", ordinal: 5, reason: "language" },
  ]);
  assert.deepEqual(ordinals(policy.filterTracksForRemux(mixed, { originalLanguage: "fr" }).audio), [0, 1, 2, 5, 6]);
  assert.deepEqual(ordinals(policy.filterTracksForRemux(mixed, { trackFilter: false }).audio), [0, 1, 2, 3, 4, 5, 6]);
  const { dropped: _dropped, ...again } = policy.filterTracksForRemux(kept, { originalLanguage: "en" });
  const { dropped: _first, ...once } = kept;
  assert.deepEqual(again, once, "filtering twice changes nothing");
});

test("chosen languages apply to audio and subtitles separately, through every remux argument", () => {
  const keepLanguages = { audio: ["fr"], subtitles: ["ger"] };
  const options = { originalLanguage: "ja", keepLanguages };
  const kept = policy.filterTracksForRemux(mixed, options);
  assert.deepEqual([ordinals(kept.audio), ordinals(kept.subtitles)], [[5, 6], [3, 8]]);
  const none = policy.filterTracksForRemux(mixed, { originalLanguage: "en", keepLanguages: { audio: [], subtitles: [] } });
  assert.deepEqual([ordinals(none.audio), ordinals(none.subtitles)], [[0, 1, 2, 6], [0, 1, 2, 8]], "the original and unknown tracks always stay");

  const args = buildRemuxArgs({ streams: { video: [{ ordinal: 0 }], ...mixed }, localInput: true, toolLimit: 1000, ...options });
  assert.deepEqual(args.filter((arg) => /^0:[as]:/.test(arg)), ["0:a:5", "0:a:6", "0:s:3", "0:s:8"]);
  // remuxAttempt lists the options it passes on, and the second filter would silently use the defaults.
  assert.match(fs.readFileSync(main("remux.js"), "utf8"), /keepLanguages: options\.keepLanguages/);
});

test("the saved languages are checked, and a change is seen without a restart", (t) => {
  const { getTrackLanguagesPath } = require(main("config.js"));
  const { getTrackLanguages, getTrackLanguagesState, setTrackLanguages } = require(main("track-languages.js"));
  const file = getTrackLanguagesPath();
  t.after(() => fs.rmSync(file, { force: true }));
  const defaults = ["en", "sv", "da"];
  assert.deepEqual(getTrackLanguages(), { audio: defaults, subtitles: defaults });
  setTrackLanguages({ audio: ["fre", "fr", "no"] });
  assert.deepEqual(getTrackLanguages(), { audio: ["fr", "nb"], subtitles: defaults });
  setTrackLanguages({ subtitles: [] });
  assert.deepEqual(getTrackLanguages(), { audio: ["fr", "nb"], subtitles: [] });
  for (const audio of ["fr", ["xx"], [7], Array(201).fill("en")]) assert.throws(() => setTrackLanguages({ audio }), /from the list/);
  fs.writeFileSync(file, JSON.stringify({ audio: ["ko"], subtitles: "all" }));
  assert.deepEqual(getTrackLanguages(), { audio: ["ko"], subtitles: defaults }, "another process wrote the file");
  const { available } = getTrackLanguagesState();
  assert.equal(new Set(available.map(({ name }) => name)).size, available.length, "no language is listed twice");
  assert.ok(available.some(({ code, name }) => code === "nb" && name === "Norwegian") && !available.some(({ name }) => name === "Unknown"));
});

test("without a known original language, foreign audio stays because it may be the original", () => {
  const kept = policy.filterTracksForRemux(mixed);
  assert.deepEqual(ordinals(kept.audio), [0, 1, 2, 5, 6]);
  assert.equal(kept.unknownOriginalKept, true);
  assert.deepEqual(kept.dropped.filter(({ type }) => type === "audio").map(({ reason }) => reason), ["commentary", "audio-description"]);
  assert.deepEqual(ordinals(kept.subtitles), [0, 1, 2, 4, 5, 8], "subtitles follow the usual rule");
  const { dropped: _again, ...again } = policy.filterTracksForRemux(kept);
  const { dropped: _once, ...once } = kept;
  assert.deepEqual(again, once, "filtering twice changes nothing");
  const run = (audio) => policy.filterTracksForRemux({ audio: audio.map((track, ordinal) => ({ ordinal, ...track })), subtitles: [] });
  // Nothing foreign was kept, so there is nothing to ask about.
  assert.equal(run([{ language: "eng" }, {}]).unknownOriginalKept, undefined);
  // The file's own flag settles it. Two flags that disagree do not.
  assert.deepEqual(ordinals(run([{ language: "kor", original: true }, { language: "eng" }, { language: "fre" }]).audio), [0, 1]);
  assert.deepEqual(ordinals(run([{ language: "kor", original: true }, { language: "fre", original: true }]).audio), [0, 1]);
});

test("an original language matches however the file or TMDB writes it", () => {
  const keeps = (original, language) => policy.filterTracksForRemux(
    { audio: [{ ordinal: 0, language }, { ordinal: 1, language: "eng" }], subtitles: [] }, { originalLanguage: original }).audio.length === 2;
  for (const [original, language] of [["no", "nob"], ["cn", "chi"], ["zh", "yue"], ["de", "deu"], ["ja", "jpn"]]) {
    assert.ok(keeps(original, language), `${original} keeps ${language}`);
  }
  assert.ok(!keeps("ja", "kor"));
  // Without a lookup, the file's own "original" flag decides.
  assert.equal(policy.filterTracksForRemux({ audio: [{ ordinal: 0, language: "kor", original: true }, { ordinal: 1, language: "eng" }], subtitles: [] }).audio.length, 2);
});

test("audio is never filtered down to nothing", () => {
  const run = (audio, options) => policy.filterTracksForRemux({ audio: audio.map((track, ordinal) => ({ ordinal, ...track })), subtitles: [] }, options);
  const foreign = run([{ language: "ita" }, { language: "spa" }, { language: "eng", commentary: true }], { originalLanguage: "ja" });
  assert.deepEqual(ordinals(foreign.audio), [0, 1]);
  assert.equal(foreign.audioFallbackKept, true);
  assert.deepEqual(ordinals(run([{ language: "eng", commentary: true }]).audio), [0]);
  assert.deepEqual(ordinals(run([{ commentary: true }, { visualImpaired: true }]).audio), [1]);
  assert.deepEqual(ordinals(run([{ language: "eng" }], { trackOverrides: { audio: { 0: { drop: true } } } }).audio), [0]);
  assert.equal(run([]).audioFallbackKept, undefined, "a silent movie is not a fallback");
});

test("overrides by source ordinal beat metadata", () => {
  const kept = policy.filterTracksForRemux(mixed, { originalLanguage: "en", trackOverrides: {
    audio: { 0: { drop: true }, 3: { commentary: false }, 5: { drop: false }, 6: { lang: "ja" } },
    subtitles: { 1: { forced: true, sdh: true }, 8: { lang: "sv" } },
  } });
  assert.deepEqual(ordinals(kept.audio), [1, 2, 3, 5]);
  const { metadataArgs } = policy.buildTrackRemuxArgs(kept);
  assert.equal(output(metadataArgs, "s:1").title, "English (Forced, SDH)");
  assert.deepEqual([kept.subtitles.at(-1).ordinal, output(metadataArgs, "s:5").language], [8, "swe"]);
});

test("the 32-subtitle limit counts kept languages, so a late Swedish track survives", () => {
  const video = { codec_type: "video", codec_name: "h264", width: 1280, height: 720, avg_frame_rate: "24/1" };
  const subtitle = (i) => ({ codec_type: "subtitle", codec_name: "subrip", tags: { language: i === 38 ? "sv-SE" : i === 45 ? "da" : i < 2 ? "en" : "pol" } });
  const streams = validateRemuxStreams([video, ...Array.from({ length: 52 }, (_, i) => subtitle(i))]);
  assert.equal(streams.subtitles.length, 52);
  const args = buildRemuxArgs({ streams, localInput: true, toolLimit: 1000 });
  assert.deepEqual(args.filter((arg) => arg.startsWith("0:s:")), ["0:s:0", "0:s:1", "0:s:38", "0:s:45"]);
  const english = policy.filterTracksForRemux({ audio: [], subtitles: Array.from({ length: 40 }, (_, ordinal) => ({ ordinal, language: "eng" })) });
  assert.equal(english.subtitles.length, 32);
  assert.equal(english.dropped.filter(({ reason }) => reason === "limit").length, 8);
});

test("probed streams carry normalized tags, flags and PGS and ASS tracks; PGS is copied after the text", () => {
  const streams = validateRemuxStreams([
    { codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 },
    { codec_type: "audio", codec_name: "dts", profile: "DTS-HD MA", channels: 6, tags: { language: "en-US", title: "x\u0000\n y" }, disposition: { default: 1, forced: 0, original: 1 } },
    { codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { language: "sv" }, disposition: { forced: 1 } },
    { codec_type: "subtitle", codec_name: "ass", tags: { language: "eng" } },
    { codec_type: "subtitle", codec_name: "subrip", tags: { language: "nn" }, disposition: { hearing_impaired: 1 } },
  ]);
  assert.deepEqual(streams.audio, [{ ordinal: 0, channels: 6, codec: "dts", profile: "DTS-HD MA", language: "eng", title: "x y", default: true, original: true }]);
  assert.deepEqual(streams.pgsSubtitles, [{ ordinal: 0, language: "swe", forced: true, codec: "hdmv_pgs_subtitle" }]);
  assert.deepEqual(streams.assSubtitles, [{ ordinal: 1, language: "eng", codec: "ass" }]);
  assert.deepEqual(streams.subtitles, [{ ordinal: 2, language: "nor", hearingImpaired: true }]);
  const args = buildRemuxArgs({ streams, originalLanguage: "no", localInput: true, toolLimit: 1000 });
  assert.deepEqual(args.filter((arg) => arg.startsWith("0:s:")), ["0:s:2", "0:s:0"]);
  assert.deepEqual([args[args.indexOf("-c:s") + 1], args[args.indexOf("-c:s:1") + 1], args[args.indexOf("-abort_on") + 1]], ["srt", "copy", "empty_output"]);
  const download = buildRemuxArgs({ streams, originalLanguage: "no", localInput: true, toolLimit: 1000, quality: { resolution: "source", videoKbps: 20_000 } });
  assert.deepEqual(download.filter((arg) => arg.startsWith("0:s:")), ["0:s:2"], "a converted download holds text only");
});

test("titles are built from validated fields only", () => {
  const audio = (track) => policy.synthesizeAudioTitle(track);
  assert.equal(audio({ language: "eng", codec: "truehd", profile: "Dolby TrueHD + Dolby Atmos", channels: 8 }), "English · TrueHD Atmos 7.1");
  assert.equal(audio({ language: "eng", codec: "dts", profile: "DTS-HD MA + DTS:X", channels: 6 }), "English · DTS-HD MA 5.1");
  assert.equal(audio({ language: "eng", codec: "eac3", profile: "Dolby Digital Plus + Dolby Atmos", channels: 6 }), "English · EAC3 Atmos 5.1");
  assert.equal(audio({ language: "swe", codec: "ac3", channels: 6 }), "Swedish · AC3 5.1");
  assert.equal(audio({ language: "jpn", codec: "flac", channels: 2 }), "Japanese · FLAC 2.0");
  assert.equal(audio({ codec: "ac3", channels: 6 }), "Unknown · AC3 5.1");
  assert.equal(audio({ language: "eng", codec: "ac3", channels: 6, title: "EVIL Atmos www.example" }), "English · AC3 5.1");
  const subtitle = (track) => policy.synthesizeSubtitleTitle(track);
  assert.equal(subtitle({ language: "eng" }), "English");
  assert.equal(subtitle({ language: "eng", forced: true }), "English (Forced)");
  assert.equal(subtitle({ language: "eng", title: "evil SDH" }), "English (SDH)");
});

test("default audio is the best version of the original language", () => {
  const formats = [
    { codec: "truehd", profile: "Dolby TrueHD + Dolby Atmos", channels: 8 }, { codec: "dts", profile: "DTS-HD MA", channels: 8 },
    { codec: "flac", channels: "5.1(side)" }, { codec: "eac3", profile: "Dolby Atmos", channels: 6 }, { codec: "eac3", channels: 8 },
    { codec: "dts", profile: "DTS", channels: 6 }, { codec: "ac3", channels: 6 }, { codec: "aac", channels: 8 },
    { codec: "opus", channels: "stereo" }, { codec: "mp3", channels: 2 },
  ].map((track) => ({ ...track, language: "en" }));
  for (let i = 0; i < formats.length; i++) {
    assert.equal(policy.selectDefaultAudioTrack(formats.slice(i).reverse(), "en"), formats[i], `rank ${i}`);
  }
  const tracks = [{ language: "eng", codec: "truehd", channels: 8, default: true }, { language: "jpn", codec: "aac", channels: 2 },
    { language: "jpn", codec: "flac", channels: 2, commentary: true }, { language: "swe", codec: "ac3", channels: 6 }];
  assert.equal(policy.selectDefaultAudioTrack(tracks, "ja"), tracks[1]);
  assert.equal(policy.selectDefaultAudioTrack(tracks), tracks[0]);
  assert.equal(policy.selectDefaultAudioTrack(tracks.slice(1)), tracks[3]);
  assert.equal(policy.selectDefaultAudioTrack([tracks[2]], "ja"), tracks[2]);
  assert.equal(policy.selectDefaultAudioTrack([], "ja"), undefined);
  const equal = [{ language: "en", codec: "ac3" }, { language: "en", codec: "ac3", selected: true }];
  assert.equal(policy.selectDefaultAudioTrack(equal, "en"), equal[1], "equal tracks do not cause a switch");
});

test("default subtitles are forced-only for understood languages and full for foreign ones", () => {
  const t = (language, extra = {}) => ({ language, codec: "subrip", ...extra });
  const pick = policy.selectDefaultSubtitleTrack;
  const forced = t("eng", { forced: true }), full = t("eng"), sdh = t("eng", { hearingImpaired: true });
  const pgs = t("eng", { codec: "hdmv_pgs_subtitle" }), sv = t("swe"), da = t("dan"), svForced = t("swe", { title: "Forced" });
  for (const original of ["en", "sv", "da", undefined]) {
    assert.equal(pick([full, sv, forced, svForced], original), forced, String(original));
    assert.equal(pick([full, svForced], original), svForced);
    assert.equal(pick([full, sdh, sv], original), "no");
  }
  for (const original of ["ja", "ko", "fr", "jpn"]) {
    assert.equal(pick([forced, sdh, pgs, full, sv], original), full);
    assert.equal(pick([forced, sdh, pgs, sv], original), pgs, "full image subtitles beat SDH text");
    assert.equal(pick([forced, sdh, sv], original), sdh);
    assert.equal(pick([da, sv], original), sv);
    assert.equal(pick([forced, da], original), da);
    assert.equal(pick([forced, t("eng", { title: "Commentary" }), t("ger")], original), "no");
  }
});

test("every remux writes languages, generated titles and explicit flags", () => {
  const streams = { video: [{ ordinal: 0, width: 1920, height: 1080, is10Bit: false }], ...mixed };
  const args = buildRemuxArgs({ streams, originalLanguage: "en", localInput: true, toolLimit: 1000 });
  assert.deepEqual(args.filter((arg) => /^0:[as]:/.test(arg)), ["0:a:0", "0:a:1", "0:a:2", "0:a:6", "0:s:0", "0:s:1", "0:s:2", "0:s:4", "0:s:5", "0:s:8"]);
  assert.deepEqual(output(args, "a:0"), { language: "eng", title: "English · TrueHD Atmos 7.1", disposition: "default" });
  assert.deepEqual(output(args, "a:1"), { language: "eng", title: "English · AC3 5.1", disposition: "0" });
  assert.deepEqual(output(args, "a:3"), { title: "Unknown · AC3 5.1", disposition: "0" });
  assert.deepEqual(output(args, "s:0"), { language: "eng", title: "English (Forced)", disposition: "default+forced" });
  assert.deepEqual(output(args, "s:2"), { language: "eng", title: "English (SDH)", disposition: "hearing_impaired" });
  assert.ok(args.indexOf("-map_metadata:s") < args.indexOf("-metadata:s:a:0"));
  // Converted audio is named after what it became, but the best source still becomes the default.
  const converted = buildRemuxArgs({ streams, originalLanguage: "en", quality: { resolution: "source", videoKbps: 5000 }, localInput: true, toolLimit: 1000 });
  assert.deepEqual(output(converted, "a:0"), { language: "eng", title: "English · AAC 7.1", disposition: "default" });
});

test("Web Share labels do not repeat the names Lumex writes", () => {
  const { buildAudioTracks, buildSubtitleTracks } = require(main("web-share-media-info.js"));
  const audio = (title) => buildAudioTracks([{ codec_type: "audio", codec_name: "ac3", channels: 6, tags: { language: "eng", title } }])[0].label;
  assert.equal(audio("English · AC3 5.1"), audio(undefined));
  assert.match(audio("Theatrical mix"), /Theatrical mix/);
  const subtitle = (title) => buildSubtitleTracks([{ codec_type: "subtitle", codec_name: "subrip", disposition: { forced: 1 }, tags: { language: "eng", title } }], { textAvailable: true })[0].label;
  assert.equal(subtitle("English (Forced)"), subtitle(undefined));
});

test("a sandboxed clean writes the chosen tracks, names and flags into the file", {
  skip: !["win32", "darwin"].includes(process.platform), timeout: 90_000,
}, async (t) => {
  const config = require(main("config.js"));
  const { canEncodeRawNvenc } = require(main("gpu-encode.js"));
  const { remuxToStaging, remuxToStream } = require(main("remux.js"));
  const ffmpeg = process.env.LUMEX_TEST_FFMPEG || config.findFfmpeg();
  const ffprobe = process.env.LUMEX_TEST_FFPROBE || config.findFfprobe();
  if (!ffmpeg || !ffprobe) return t.skip("FFmpeg is unavailable");
  const { DEV_VIDEO_FIXTURE, buildSubtitleMkv } = require("./ffmpeg-fixtures.cjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-track-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const subs = path.join(root, "subs.mkv");
  const source = path.join(root, "source.mkv");
  const cues = [{ startMs: 250, durationMs: 1000, text: "Track policy fixture" }];
  fs.writeFileSync(subs, buildSubtitleMkv(["ger", "eng", "swe"].map((language) => ({ codecId: "S_TEXT/UTF8", language, cues }))));
  execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-i", DEV_VIDEO_FIXTURE, "-i", subs, "-t", "2", "-map", "0:v:0",
    ...[0, 1, 2, 3].flatMap(() => ["-map", "0:a:0"]), "-map", "1:s:0", "-map", "1:s:1", "-map", "1:s:2",
    "-vf", "fps=24,scale=320:180", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-c:s", "copy",
    ...["ger", "eng", "jpn", "eng"].flatMap((language, i) => [`-metadata:s:a:${i}`, `language=${language}`, `-metadata:s:a:${i}`, `title=${i === 3 ? "Commentary" : "UNTRUSTED"}`]),
    "-disposition:a:0", "default", "-disposition:a:1", "default", "-disposition:s:0", "default", "-disposition:s:2", "forced", source],
  { windowsHide: true, timeout: 20_000 });

  const clean = async (name, options) => {
    const file = path.join(root, name);
    const input = { filename: "source.mkv", localPath: source };
    const shared = { ffmpegBin: ffmpeg, ffprobeBin: ffprobe, originalLanguage: "ja", timeoutMs: 30_000, ...options };
    if (options.quality) await remuxToStaging(input, file, shared);
    else await remuxToStream(input, async (body, signal) => {
      await pipeline(Readable.fromWeb(body), fs.createWriteStream(file), { signal });
    }, shared);
    const { streams } = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_streams", "-of", "json", file], { encoding: "utf8", windowsHide: true }));
    return streams.filter((s) => s.codec_type !== "video").map((s) => [s.codec_type, s.tags.language, s.tags.title, s.disposition.default, s.disposition.forced]);
  };
  const channels = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_streams", "-of", "json", source], { encoding: "utf8", windowsHide: true })).streams[0].channels;
  const layout = { 1: "1.0", 2: "2.0", 6: "5.1" }[channels];
  const expected = [
    ["audio", "eng", `English · AAC ${layout}`, 0, 0], ["audio", "jpn", `Japanese · AAC ${layout}`, 1, 0],
    ["subtitle", "eng", "English", 1, 0], ["subtitle", "swe", "Swedish (Forced)", 0, 1],
  ];
  assert.deepEqual(await clean("clean.mkv", {}), expected);
  if (process.platform === "win32" && await canEncodeRawNvenc(ffmpeg)) {
    assert.deepEqual(await clean("converted.mkv", { quality: { resolution: "source", videoKbps: 5000 } }), expected, "the GPU pipeline writes the same tracks");
  } else t.diagnostic("GPU pipeline not checked: no NVENC");
});
