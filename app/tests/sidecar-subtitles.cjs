const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { findSidecarSubtitles, MAX_SIDECAR_SUBTITLE_BYTES } = require(path.join(dist, "main/sidecar-subtitles.js"));
const { describeTrack, resolveTrackChoice, validMovieSettings } = require(path.join(dist, "main/movie-playback-settings.js"));

const file = (Path, Size = 40_000) => ({ Path, Name: Path.slice(Path.lastIndexOf("/") + 1), Size });

test("sidecar subtitles match the movie name in the same folder", () => {
  const files = [
    file("Movies/Dune (2021)/Dune (2021).mkv", 9e9),
    file("Movies/Dune (2021)/Dune (2021).srt"),
    file("Movies/Dune (2021)/dune (2021).EN.srt"),
    file("Movies/Dune (2021)/Dune (2021).eng.forced.srt"),
    file("Movies/Dune (2021)/Dune (2021).sv.sdh.ass"),
    file("Movies/Dune (2021)/Dune (2021).fr.vtt"),
    file("Movies/Dune (2021)/Dune (2021).en.ssa"),
    // Not sidecars of this movie.
    file("Movies/Dune (2021)/Dune (2021) Extras.srt"),
    file("Movies/Dune (2021)/Dune (2021).nfo"),
    file("Movies/Dune (2021)/Subs/Dune (2021).de.srt"),
    file("Movies/Dune (2021).srt"),
    file("Movies/Dune (2021)/Dune (2021).huge.srt", MAX_SIDECAR_SUBTITLE_BYTES + 1),
    file("Movies/Dune (2021)/Dune (2021).one two.three.four.srt"),
  ];
  const subs = findSidecarSubtitles("Movies/Dune (2021)/Dune (2021).mkv", files);
  assert.deepEqual(subs.map((s) => [s.name, s.lang, s.forced, s.hearingImpaired, s.title]), [
    ["Dune (2021).srt", undefined, false, false, "External"],
    ["dune (2021).EN.srt", "en", false, false, "English"],
    ["Dune (2021).en.ssa", "en", false, false, "English (SSA)"],
    ["Dune (2021).eng.forced.srt", "eng", true, false, "English · Forced"],
    ["Dune (2021).fr.vtt", "fr", false, false, "French"],
    ["Dune (2021).sv.sdh.ass", "sv", false, true, "Swedish · SDH"],
  ]);
  assert.equal(new Set(subs.map((s) => s.title.toLowerCase())).size, subs.length, "titles are unique");
  assert.equal(subs[0].relPath, "Movies/Dune (2021)/Dune (2021).srt");
});

test("sidecar matching needs a dot boundary and handles a movie at the remote root", () => {
  const files = [file("Part1.mp4"), file("Part10.srt"), file("Part1.srt"), file("Part1.english.srt"), file("Part1.hi.srt")];
  const subs = findSidecarSubtitles("Part1.mp4", files);
  assert.deepEqual(subs.map((s) => [s.name, s.lang]), [["Part1.srt", undefined], ["Part1.english.srt", "en"], ["Part1.hi.srt", "hi"]]);
  assert.deepEqual(findSidecarSubtitles("Part1.mp4", [file("Part1.en.hi.srt")]).map((s) => [s.lang, s.hearingImpaired]), [["en", true]]);
});

const tracks = [
  { id: 1, type: "audio", lang: "jpn", codec: "truehd", channels: "7.1" },
  { id: 2, type: "audio", lang: "eng", codec: "eac3", channels: "5.1" },
  { id: 3, type: "audio", lang: "eng", title: "Commentary", codec: "aac", channels: "2.0" },
  { id: 1, type: "sub", lang: "eng", codec: "subrip" },
  { id: 2, type: "sub", lang: "eng", forced: true, codec: "subrip" },
  { id: 3, type: "sub", external: true, title: "Swedish", lang: "sv", externalName: "Movie.sv.srt", codec: "subrip" },
];

test("remembered tracks are found again after track ids shift", () => {
  const audio = describeTrack(tracks, "audio", "2");
  const commentary = describeTrack(tracks, "audio", "3");
  const forced = describeTrack(tracks, "sub", "2");
  const sidecar = describeTrack(tracks, "sub", "3");
  assert.deepEqual(sidecar, { id: 3, lang: "sv", title: "Swedish", codec: "subrip", external: "Movie.sv.srt" });
  assert.deepEqual(describeTrack(tracks, "sub", "no"), { off: true });
  assert.equal(describeTrack(tracks, "sub", "9"), undefined);
  // An external track Lumex did not add has no stable identity.
  assert.equal(describeTrack([{ id: 4, type: "sub", external: true, title: "x" }], "sub", "4"), undefined);

  assert.equal(resolveTrackChoice(tracks, "audio", audio), "2");
  assert.equal(resolveTrackChoice(tracks, "audio", commentary), "3");
  assert.equal(resolveTrackChoice(tracks, "sub", forced), "2");
  assert.equal(resolveTrackChoice(tracks, "sub", sidecar), "3");
  assert.equal(resolveTrackChoice(tracks, "sub", { off: true }), "no");
  assert.equal(resolveTrackChoice(tracks, "sub", undefined), undefined);

  // A new embedded track before them and an extra sidecar shift every id.
  const shifted = [
    { id: 1, type: "audio", lang: "fre", codec: "ac3" },
    ...tracks.map((t) => ({ ...t, id: t.id + 1 })),
    { id: 2, type: "sub", external: true, title: "French", lang: "fr", externalName: "Movie.fr.srt" },
  ].map((t, i) => t.type === "sub" ? { ...t, id: 10 + i } : t);
  const id = (type, predicate) => String(shifted.find((t) => t.type === type && predicate(t)).id);
  assert.equal(resolveTrackChoice(shifted, "audio", audio), id("audio", (t) => t.codec === "eac3"));
  assert.equal(resolveTrackChoice(shifted, "audio", commentary), id("audio", (t) => t.title === "Commentary"));
  assert.equal(resolveTrackChoice(shifted, "sub", forced), id("sub", (t) => t.forced));
  assert.equal(resolveTrackChoice(shifted, "sub", sidecar), id("sub", (t) => t.externalName === "Movie.sv.srt"));
});

test("a remembered track that is gone falls back to the language preferences", () => {
  const audio = describeTrack(tracks, "audio", "1");
  const commentary = describeTrack(tracks, "audio", "3");
  const sidecar = describeTrack(tracks, "sub", "3");
  const english = tracks.filter((t) => t.lang === "eng" && t.title !== "Commentary");
  assert.equal(resolveTrackChoice(english, "audio", audio), undefined, "no Japanese track any more");
  assert.equal(resolveTrackChoice(english, "audio", commentary), undefined, "a different title is not the commentary");
  assert.equal(resolveTrackChoice(english, "sub", sidecar), undefined, "the sidecar file was removed");
  // The same language with a re-encoded codec is still the remembered track.
  assert.equal(resolveTrackChoice([{ id: 7, type: "audio", lang: "jpn", codec: "aac" }], "audio", audio), "7");
});

test("a choice saved with another tag form of the same language is still found (mpv en-US vs FFmpeg eng)", () => {
  // Web Sharing saves FFmpeg's ISO 639-2 codes; mpv reports the file's IETF tags.
  const mpv = [
    { id: 1, type: "audio", lang: "en-US", codec: "truehd" },
    { id: 2, type: "audio", lang: "en-US", codec: "ac3" },
    { id: 1, type: "sub", lang: "en", codec: "subrip" },
    { id: 2, type: "sub", lang: "sv", codec: "subrip" },
  ];
  assert.equal(resolveTrackChoice(mpv, "audio", { id: 2, lang: "eng", codec: "ac3", ordinal: 1 }), "2");
  assert.equal(resolveTrackChoice(mpv, "sub", { id: 2, lang: "swe", forced: false, ordinal: 0 }), "2");
  assert.equal(resolveTrackChoice(mpv, "sub", { id: 2, lang: "ger", ordinal: 0 }), undefined);
});

test("a choice on a cleaned movie survives a conversion that renames its audio", () => {
  const audio = (...titles) => titles.map((title, i) => ({ id: i + 1, type: "audio", lang: "eng", title, codec: /AAC/.test(title) ? "aac" : /TrueHD/.test(title) ? "truehd" : "ac3", channels: /7\.1/.test(title) ? "7.1" : "5.1" }));
  const cleaned = audio("English · TrueHD Atmos 7.1", "English · AC3 5.1");
  const converted = audio("English · AAC 7.1", "English · AAC 5.1");
  for (const id of ["1", "2"]) {
    const choice = describeTrack(cleaned, "audio", id);
    assert.equal(resolveTrackChoice(cleaned, "audio", choice), id);
    assert.equal(resolveTrackChoice(converted, "audio", choice), id);
    assert.equal(resolveTrackChoice(audio("Commentary"), "audio", choice), undefined, "never a differently titled track");
  }
  assert.equal(resolveTrackChoice(converted, "audio", { id: 1, lang: "eng", title: "English · AC3 2.0 (Commentary)" }), undefined);
});

test("a movie payload lists the sidecar subtitles that belong to it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-sidecar-library-"));
  const config = require(path.join(dist, "main/config"));
  config.getDataDir = () => root;
  const store = require(path.join(dist, "main/store"));
  const { buildLibraryFilePayload } = require(path.join(dist, "main/media"));
  store.setLibrarySnapshot([
    { Path: "Phantom Thread (2017).mkv", Name: "Phantom Thread (2017).mkv", Size: 8e9, ModTime: "", MimeType: "" },
    { Path: "Phantom Thread (2017).en.sdh.srt", Name: "Phantom Thread (2017).en.sdh.srt", Size: 80_000, ModTime: "", MimeType: "" },
    { Path: "Once Upon a Time.en.srt", Name: "Once Upon a Time.en.srt", Size: 80_000, ModTime: "", MimeType: "" },
  ], null, "now");
  const movie = buildLibraryFilePayload({
    Path: "Phantom Thread (2017).mkv",
    Name: "Phantom Thread (2017).mkv",
    Size: 8e9,
    ModTime: "",
    MimeType: "",
  }).file;
  assert.deepEqual(movie.sidecars, [{ name: "Phantom Thread (2017).en.sdh.srt", title: "English · SDH", lang: "en", hearingImpaired: true }]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("stored track choices are validated", () => {
  const audio = describeTrack(tracks, "audio", "2");
  assert.deepEqual(validMovieSettings({ audio, subtitle: { off: true, id: 4 }, subtitleTrack: "3" }), { subtitleTrack: "3", audio, subtitle: { off: true } });
  assert.deepEqual(validMovieSettings({ audio: { lang: "eng" }, subtitle: "2" }), {});
  assert.deepEqual(validMovieSettings({ audio: { id: -1, external: 5 } }), {});
  assert.deepEqual(validMovieSettings({ audio: { id: 2, lang: "x".repeat(100) } }).audio.lang.length, 32);
});
