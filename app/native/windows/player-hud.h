#pragma once

#include <gdiplus.h>
#include <objidl.h>
#include "player-glass.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

struct TrackItem {
    std::string id;
    std::string type; // "audio" or "sub"
    std::wstring label;
    std::wstring tooltip;
    bool isDefault = false;
    std::string language;
    std::wstring parsedLabel = {}; // label before the viewer renamed the track
};

inline std::wstring hudWide(const char* text) {
    if (!text || !*text) return {};
    const int size = MultiByteToWideChar(CP_UTF8, 0, text, -1, nullptr, 0);
    if (size <= 1) return {};
    std::wstring out(size - 1, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, text, -1, out.data(), size);
    return out;
}

inline std::string hudLower(std::string s) {
    for (char& c : s) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return s;
}

// Reduce a track or TMDB language tag to one comparable code (ISO 639-1 where known).
inline std::string canonicalTrackLanguage(const std::string& raw) {
    std::string lang = hudLower(raw);
    lang = lang.substr(0, lang.find_first_of("-_"));
    struct Alias { const char* from; const char* to; };
    static constexpr Alias aliases[] = {
        {"eng", "en"}, {"english", "en"}, {"swe", "sv"}, {"swedish", "sv"},
        {"ara", "ar"}, {"ben", "bn"}, {"bul", "bg"}, {"cat", "ca"}, {"ces", "cs"}, {"cze", "cs"},
        {"chi", "zh"}, {"zho", "zh"}, {"cmn", "zh"}, {"dan", "da"}, {"deu", "de"}, {"ger", "de"},
        {"dut", "nl"}, {"nld", "nl"}, {"ell", "el"}, {"gre", "el"}, {"est", "et"}, {"fas", "fa"},
        {"per", "fa"}, {"fin", "fi"}, {"fra", "fr"}, {"fre", "fr"}, {"heb", "he"}, {"hin", "hi"},
        {"hrv", "hr"}, {"hun", "hu"}, {"ind", "id"}, {"isl", "is"}, {"ice", "is"}, {"ita", "it"},
        {"jpn", "ja"}, {"kor", "ko"}, {"lav", "lv"}, {"lit", "lt"}, {"mal", "ml"}, {"mar", "mr"},
        {"msa", "ms"}, {"may", "ms"}, {"nor", "no"}, {"nob", "no"}, {"nno", "no"}, {"nb", "no"},
        {"nn", "no"}, {"pol", "pl"}, {"por", "pt"}, {"ron", "ro"}, {"rum", "ro"}, {"rus", "ru"},
        {"slk", "sk"}, {"slo", "sk"}, {"slv", "sl"}, {"spa", "es"}, {"srp", "sr"}, {"tam", "ta"},
        {"tel", "te"}, {"tha", "th"}, {"tur", "tr"}, {"ukr", "uk"}, {"urd", "ur"}, {"vie", "vi"},
        {"kan", "kn"}, {"guj", "gu"}, {"pan", "pa"}, {"tgl", "tl"}, {"fil", "tl"},
    };
    for (const auto& a : aliases) {
        if (lang == a.from) return a.to;
    }
    return lang;
}

// English, Swedish, untagged tracks, and the title's original language are shown by default.
inline bool preferredTrackLanguage(const std::string& raw, const std::string& original = "") {
    const std::string lang = canonicalTrackLanguage(raw);
    if (lang.empty() || lang == "und" || lang == "mul" || lang == "zxx" || lang == "en" || lang == "sv") return true;
    const std::string orig = canonicalTrackLanguage(original);
    return !orig.empty() && lang == orig;
}

inline std::wstring formatTrackLanguage(const std::string& rawLang) {
    if (rawLang.empty()) return L"Unknown language";
    std::string base = hudLower(rawLang);
    const auto sep = base.find_first_of("-_");
    if (sep != std::string::npos) base.resize(sep);
    struct Entry { const char* code; const wchar_t* name; };
    static constexpr Entry table[] = {
        {"en", L"English"}, {"eng", L"English"},
        {"sv", L"Swedish"}, {"swe", L"Swedish"},
        {"hi", L"Hindi"}, {"hin", L"Hindi"},
        {"fr", L"French"}, {"fre", L"French"}, {"fra", L"French"},
        {"de", L"German"}, {"ger", L"German"}, {"deu", L"German"},
        {"es", L"Spanish"}, {"spa", L"Spanish"},
        {"it", L"Italian"}, {"ita", L"Italian"},
        {"ja", L"Japanese"}, {"jpn", L"Japanese"},
        {"ko", L"Korean"}, {"kor", L"Korean"},
        {"zh", L"Chinese"}, {"chi", L"Chinese"}, {"zho", L"Chinese"},
        {"nl", L"Dutch"}, {"dut", L"Dutch"}, {"nld", L"Dutch"},
        {"da", L"Danish"}, {"dan", L"Danish"},
        {"no", L"Norwegian"}, {"nor", L"Norwegian"},
        {"fi", L"Finnish"}, {"fin", L"Finnish"},
        {"pt", L"Portuguese"}, {"por", L"Portuguese"},
        {"ru", L"Russian"}, {"rus", L"Russian"},
        {"ar", L"Arabic"}, {"ara", L"Arabic"},
        {"pl", L"Polish"}, {"pol", L"Polish"},
        {"ta", L"Tamil"}, {"tam", L"Tamil"},
        {"te", L"Telugu"}, {"tel", L"Telugu"},
    };
    for (const auto& e : table) {
        if (base == e.code) return e.name;
    }
    if (base == "und" || base == "mul" || base == "zxx") return L"Unknown language";
    return hudWide(rawLang.c_str());
}

inline std::wstring formatTrackCodec(const std::string& rawCodec, const std::string& profile) {
    const std::string c = hudLower(rawCodec);
    const std::string p = hudLower(profile);
    if (c == "dts" && (p.find("master") != std::string::npos || p == "dts-hd ma")) return L"DTS-HD MA";
    struct Entry { const char* raw; const wchar_t* label; };
    static constexpr Entry table[] = {
        {"eac3", L"Dolby Digital Plus"}, {"ac3", L"Dolby Digital"}, {"truehd", L"Dolby TrueHD"},
        {"dts", L"DTS"}, {"aac", L"AAC"}, {"flac", L"FLAC"}, {"opus", L"Opus"}, {"mp3", L"MP3"},
        {"subrip", L"SRT"}, {"srt", L"SRT"}, {"ass", L"ASS"}, {"ssa", L"SSA"},
        {"hdmv_pgs_subtitle", L"PGS"}, {"dvd_subtitle", L"VobSub"}, {"webvtt", L"WebVTT"},
    };
    for (const auto& e : table) {
        if (c == e.raw) return e.label;
    }
    if (c.empty()) return {};
    std::string up = c;
    for (char& ch : up) if (ch >= 'a' && ch <= 'z') ch = static_cast<char>(ch - 'a' + 'A');
    return hudWide(up.c_str());
}

inline std::wstring buildTrackLabel(const std::string& id, bool isSub, const std::string& lang,
                                    const std::string& codec, const std::string& profile,
                                    const std::string& channels, bool forced, bool sdh,
                                    bool visualImpaired, bool commentary) {
    if (id == "no") return L"Off";
    std::vector<std::wstring> parts;
    const std::wstring language = formatTrackLanguage(lang);
    parts.push_back(language);
    if (forced) parts.push_back(L"Forced");
    if (isSub && sdh) parts.push_back(L"SDH");
    if (!isSub && visualImpaired) parts.push_back(L"Audio Description");
    if (commentary) parts.push_back(L"Commentary");
    const std::wstring codecLabel = formatTrackCodec(codec, profile);
    if (!codecLabel.empty()) parts.push_back(codecLabel);
    if (!isSub && !channels.empty()) {
        if (channels == "2.0" || hudLower(channels) == "stereo") parts.push_back(L"Stereo");
        else parts.push_back(hudWide(channels.c_str()));
    }
    if (language == L"Unknown language") {
        parts.push_back((isSub ? L"Subtitle " : L"Track ") + hudWide(id.c_str()));
    }
    std::wstring result;
    for (size_t i = 0; i < parts.size(); ++i) {
        if (i) result += L" \x00B7 ";
        result += parts[i];
    }
    return result;
}

inline std::wstring formatClock(double seconds, bool negative = false) {
    const int total = std::max(0, static_cast<int>(std::floor(seconds)));
    const int hours = total / 3600;
    const int mins = (total / 60) % 60;
    const int secs = total % 60;
    wchar_t buf[32]{};
    if (hours > 0) {
        std::swprintf(buf, std::size(buf), L"%ls%d:%02d:%02d", negative ? L"-" : L"", hours, mins, secs);
    } else {
        std::swprintf(buf, std::size(buf), L"%ls%d:%02d", negative ? L"-" : L"", mins, secs);
    }
    return buf;
}

// Strict, bounded base64 decoder and read-only in-memory IStream so GDI+ decodes bounded poster
// bytes passed over IPC with zero filesystem access and without linking ole32/shlwapi.
inline bool decodeBase64Bounded(const char* input, std::vector<BYTE>& out, size_t maxBytes) {
    out.clear();
    if (!input || !*input) return false;
    static const auto valOf = [](unsigned char c) -> int {
        if (c >= 'A' && c <= 'Z') return c - 'A';
        if (c >= 'a' && c <= 'z') return c - 'a' + 26;
        if (c >= '0' && c <= '9') return c - '0' + 52;
        if (c == '+') return 62;
        if (c == '/') return 63;
        return -1;
    };
    const size_t len = std::strlen(input);
    if (len == 0 || (len % 4) != 0 || (len / 4) * 3 > maxBytes + 3) return false;
    out.reserve((len / 4) * 3);
    for (size_t i = 0; i < len; i += 4) {
        const unsigned char c0 = static_cast<unsigned char>(input[i]);
        const unsigned char c1 = static_cast<unsigned char>(input[i + 1]);
        const unsigned char c2 = static_cast<unsigned char>(input[i + 2]);
        const unsigned char c3 = static_cast<unsigned char>(input[i + 3]);
        const int v0 = valOf(c0), v1 = valOf(c1);
        if (v0 < 0 || v1 < 0) return false;
        const bool pad2 = (c2 == '='), pad3 = (c3 == '=');
        if (pad2 && !pad3) return false;
        if ((pad2 || pad3) && i + 4 != len) return false;
        const int v2 = pad2 ? 0 : valOf(c2);
        const int v3 = pad3 ? 0 : valOf(c3);
        if (v2 < 0 || v3 < 0) return false;
        const uint32_t triple = (static_cast<uint32_t>(v0) << 18) | (static_cast<uint32_t>(v1) << 12) |
            (static_cast<uint32_t>(v2) << 6) | static_cast<uint32_t>(v3);
        out.push_back(static_cast<BYTE>((triple >> 16) & 0xff));
        if (!pad2) out.push_back(static_cast<BYTE>((triple >> 8) & 0xff));
        if (!pad3) out.push_back(static_cast<BYTE>(triple & 0xff));
        if (out.size() > maxBytes) { out.clear(); return false; }
    }
    return !out.empty();
}

class MemoryIStream final : public IStream {
public:
    explicit MemoryIStream(const BYTE* bytes, size_t count) : data(bytes), size(count) {}
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        static constexpr GUID kIUnknown = {0x00000000, 0x0000, 0x0000, {0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}};
        static constexpr GUID kISeqStream = {0x0C733A30, 0x2A1C, 0x11CE, {0xAD, 0xE5, 0x00, 0xAA, 0x00, 0x44, 0x77, 0x3D}};
        static constexpr GUID kIStream = {0x0000000C, 0x0000, 0x0000, {0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}};
        if (std::memcmp(&riid, &kIUnknown, sizeof(GUID)) == 0 ||
            std::memcmp(&riid, &kISeqStream, sizeof(GUID)) == 0 ||
            std::memcmp(&riid, &kIStream, sizeof(GUID)) == 0) {
            *ppv = static_cast<IStream*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override { return refs > 0 ? --refs : 0; }
    HRESULT STDMETHODCALLTYPE Read(void* pv, ULONG cb, ULONG* pcbRead) override {
        if (!pv) return STG_E_INVALIDPOINTER;
        const size_t avail = pos < size ? size - pos : 0;
        const ULONG take = static_cast<ULONG>(std::min<size_t>(avail, cb));
        if (take > 0) std::memcpy(pv, data + pos, take);
        pos += take;
        if (pcbRead) *pcbRead = take;
        return take == cb ? S_OK : S_FALSE;
    }
    HRESULT STDMETHODCALLTYPE Write(const void*, ULONG, ULONG*) override { return STG_E_ACCESSDENIED; }
    HRESULT STDMETHODCALLTYPE Seek(LARGE_INTEGER dlibMove, DWORD dwOrigin, ULARGE_INTEGER* plibNewPosition) override {
        int64_t base = 0;
        if (dwOrigin == STREAM_SEEK_SET) base = 0;
        else if (dwOrigin == STREAM_SEEK_CUR) base = static_cast<int64_t>(pos);
        else if (dwOrigin == STREAM_SEEK_END) base = static_cast<int64_t>(size);
        else return STG_E_INVALIDFUNCTION;
        const int64_t next = base + dlibMove.QuadPart;
        if (next < 0) return STG_E_INVALIDFUNCTION;
        pos = static_cast<size_t>(std::min<int64_t>(next, static_cast<int64_t>(size)));
        if (plibNewPosition) plibNewPosition->QuadPart = pos;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE SetSize(ULARGE_INTEGER) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE CopyTo(IStream*, ULARGE_INTEGER, ULARGE_INTEGER*, ULARGE_INTEGER*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE Commit(DWORD) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE Revert() override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE LockRegion(ULARGE_INTEGER, ULARGE_INTEGER, DWORD) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE UnlockRegion(ULARGE_INTEGER, ULARGE_INTEGER, DWORD) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE Stat(STATSTG* pstatstg, DWORD) override {
        if (!pstatstg) return STG_E_INVALIDPOINTER;
        std::memset(pstatstg, 0, sizeof(*pstatstg));
        pstatstg->type = STGTY_STREAM;
        pstatstg->cbSize.QuadPart = size;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE Clone(IStream**) override { return E_NOTIMPL; }
private:
    const BYTE* data = nullptr;
    size_t size = 0;
    size_t pos = 0;
    ULONG refs = 1;
};

inline std::unique_ptr<Gdiplus::Bitmap> decodePosterBitmap(const char* base64) {
    std::vector<BYTE> bytes;
    if (!decodeBase64Bounded(base64, bytes, 36 * 1024)) return nullptr;
    MemoryIStream stream(bytes.data(), bytes.size());
    std::unique_ptr<Gdiplus::Bitmap> src(Gdiplus::Bitmap::FromStream(&stream, FALSE));
    if (!src || src->GetLastStatus() != Gdiplus::Ok) return nullptr;
    const UINT w = src->GetWidth();
    const UINT h = src->GetHeight();
    if (w == 0 || h == 0 || w > 640 || h > 960) return nullptr;
    auto copy = std::make_unique<Gdiplus::Bitmap>(static_cast<INT>(w), static_cast<INT>(h), PixelFormat32bppPARGB);
    if (copy->GetLastStatus() != Gdiplus::Ok) return nullptr;
    Gdiplus::Graphics g(copy.get());
    g.SetCompositingMode(Gdiplus::CompositingModeSourceCopy);
    g.DrawImage(src.get(), 0, 0, static_cast<INT>(w), static_cast<INT>(h));
    return copy;
}


class PlayerHud {
public:
    enum class PopupKind { None, Audio, Subtitles, SubtitleSettings, Picture, Info };
    enum class ControlId {
        None,
        Back10,
        PlayPause,
        Forward10,
        Mute,
        VolumeSlider,
        SeekSlider,
        AudioBtn,
        SubBtn,
        InfoBtn,
        FullscreenBtn,
        PictureBtn,
        SkipBtn,
        UpNextCloseBtn,
        UpNextCancelAutoBtn,
        UpNextCardBase = 80,
        PopupTrackBase = 100,
        PopupSubBrightSlider = 501,
        // Brightness, contrast, gamma and saturation, in that order.
        PopupPicSlider0 = 502,
        PopupPicSlider1 = 503,
        PopupPicSlider2 = 504,
        PopupPicSlider3 = 505,
        PopupPicReset = 506,
        PopupSubPosSlider = 507,
        // The Subtitles popup's Settings view: size, text color and dark background.
        PopupSubSettingsBtn = 508,
        PopupSubSettingsBack = 509,
        PopupSubSizeSlider = 510,
        PopupSubWhite = 511,
        PopupSubYellow = 512,
        PopupSubBackground = 513,
    };

    // mpv's equalizer properties. The sliders cover a gentle part of mpv's -100..100 range.
    static constexpr int kPictureCount = 4;
    static constexpr int kPictureLimit = 30;
    static constexpr const char* kPictureProps[kPictureCount] = {"brightness", "contrast", "gamma", "saturation"};

    struct UpNextCard {
        std::string id;
        bool isEpisode = false;
        std::wstring title;
        std::wstring subtitle;
        std::unique_ptr<Gdiplus::Bitmap> poster;
    };

    struct Callbacks {
        std::function<void()> onPlayPause;
        std::function<void(double)> onSeekRelative;
        std::function<void(double)> onSeekAbsolute;
        std::function<void(double)> onVolume;
        std::function<void()> onMuteToggle;
        std::function<void()> onFullscreenToggle;
        std::function<void(const std::string&)> onSelectAudio;
        std::function<void(const std::string&)> onSelectSubtitle;
        // An empty name gives the track its own label back.
        std::function<void(bool subtitle, const std::string& id, const std::wstring& name)> onRenameTrack;
        std::function<void(double)> onSubBrightness;
        std::function<void(double)> onSubPosition;
        std::function<void(double)> onSubScale;
        std::function<void(bool yellow, bool background)> onSubStyle;
        std::function<void(const char*, int)> onPicture;
        std::function<void()> onActivity;
        std::function<void()> onNeedFrame;
        // Skip Intro / Skip Credits / Up Next pill, and the in-player Up Next row actions.
        std::function<void()> onSkip;
        std::function<void(const std::string&)> onUpNextSelect;
        std::function<void()> onUpNextDismiss;
        std::function<void()> onUpNextClose;
    };

    using InspectorEntry = glass::InfoEntry;

    Callbacks callbacks;

    ~PlayerHud() = default;

    bool create(HWND parent, HINSTANCE instance) {
        owner = parent;
        WNDCLASSW wc{};
        wc.style = CS_DBLCLKS;
        wc.hInstance = instance;
        wc.lpszClassName = L"LumexPlayerHudOverlay";
        wc.lpfnWndProc = windowProc;
        wc.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        if (!RegisterClassW(&wc)) return false;
        window = CreateWindowExW(WS_EX_LAYERED, wc.lpszClassName, L"Playback controls",
            WS_CHILD | WS_CLIPSIBLINGS, 0, 0, 0, 0, owner, nullptr, instance, this);
        refreshAccent();
        return window != nullptr;
    }

    HWND hwnd() const { return window; }
    bool isPopupOpen() const { return popup != PopupKind::None; }
    PopupKind activePopup() const { return popup; }
    bool isDragging() const { return activeDrag != ControlId::None; }
    bool isHudTargetVisible() const { return hudTargetVisible; }
    // Eased HUD visibility 0..1; the caption bar follows it so both fade as one.
    float fade() const { return glass::smoothstep(hudT); }

    // True while any animation still has frames to produce.
    bool needsFrames() const {
        if (!window || resizing) return false;
        const bool wantVisible = hudTargetVisible || popup != PopupKind::None || upNextVisible || upNextOpen.v > 0.004f;
        if (hudT != (wantVisible ? 1.0f : 0.0f)) return true;
        if (hasDirty || allDirty) return IsWindowVisible(window) != FALSE;
        for (const auto& c : ctl) if (c.hover.busy() || c.press.busy() || c.active.busy()) return true;
        if (loading || loadT > 0.0f) return true;
        if (upNextOpen.busy() || (upNextVisible && upNextAutoplay && !upNextFired)) return true;
        return playMorph.busy() || muteMorph.busy() || wave2.busy() || fsMorph.busy() ||
            popupOpen.busy() || contentFade.busy() || hlAlpha.busy() || tipAnim.busy() ||
            std::fabs(scrollCur - static_cast<float>(popupScroll)) > 0.5f || cardMoving() || highlightMoving() ||
            (tipHover != ControlId::None && tipTimer < 0.55f && popup == PopupKind::None);
    }

    bool containsPoint(POINT screenPt) const {
        if (!window || !IsWindowVisible(window)) return false;
        POINT pt = screenPt;
        ScreenToClient(window, &pt);
        if (popup != PopupKind::None && PtInRect(&popupRect, pt)) return true;
        if (upNextVisible && PtInRect(&upNextPanelRect, pt)) return true;
        if (fade() <= 0.01f) return false;
        if (upNextVisible) return false;
        return PtInRect(&barHitRect, pt) != FALSE || PtInRect(&transportRect, pt) != FALSE ||
            (!skipKind.empty() && PtInRect(&skipRect, pt) != FALSE);
    }

    // Lumex decides what is offered; "none" (or empty) hides the pill. "notice" is a confirmation
    // with no action. The pill is part of the HUD and shows and hides with it.
    void setSkipPrompt(const std::string& kind, const std::wstring& label) {
        skipKind = (kind == "none") ? std::string() : kind;
        skipLabel = label;
        if (hovered == ControlId::SkipBtn && skipKind.empty()) hovered = ControlId::None;
        computeGeometry();
        allDirty = true;
        wake();
    }
    bool skipActionable() const { return !upNextVisible && !skipKind.empty() && skipKind != "notice"; }
    const std::string& skipPromptKind() const { return skipKind; }

    // In-player Up Next row: slides up at credits or EOF; keeps existing posters when upgrading to EOF.
    void setUpNext(std::vector<UpNextCard> cards, bool ended, int autoplaySec) {
        if (cards.empty()) {
            hideUpNext();
            return;
        }
        const bool wasVisible = upNextVisible;
        for (auto& next : cards) {
            for (auto& old : upNextCards) {
                if (old.id == next.id && old.title == next.title && old.poster) {
                    next.poster = std::move(old.poster);
                    break;
                }
            }
        }
        closePopup();
        upNextCards = std::move(cards);
        upNextVisible = true;
        upNextEnded = ended;
        upNextFired = false;
        upNextHoveredCard = -1;
        upNextLastMouse = {-1, -1};
        if (!wasVisible) upNextSelected = 0;
        else upNextSelected = std::clamp(upNextSelected, 0, static_cast<int>(upNextCards.size()) - 1);
        upNextAutoplay = ended && !upNextCards.empty() && upNextCards[0].isEpisode && autoplaySec > 0;
        upNextAutoplayTotal = upNextAutoplay ? static_cast<double>(std::clamp(autoplaySec, 1, 30)) : 0.0;
        upNextAutoplayLeft = upNextAutoplayTotal;
        hudTargetVisible = true;
        if (reduceMotion) hudT = 1.0f;
        upNextOpen.set(1.0f, reduceMotion);
        hovered = ControlId::None;
        pressed = ControlId::None;
        computeGeometry();
        allDirty = true;
        wake();
    }

    void hideUpNext() {
        if (!upNextVisible && upNextOpen.v <= 0.004f) {
            upNextCards.clear();
            return;
        }
        upNextVisible = false;
        upNextEnded = false;
        upNextAutoplay = false;
        upNextAutoplayTotal = 0.0;
        upNextAutoplayLeft = 0.0;
        upNextFired = false;
        upNextHoveredCard = -1;
        upNextOpen.set(0.0f, reduceMotion);
        if (reduceMotion) upNextCards.clear();
        hovered = ControlId::None;
        pressed = ControlId::None;
        computeGeometry();
        allDirty = true;
        wake();
    }

    void setUpNextPoster(const std::string& id, const char* base64) {
        if (!base64 || !*base64) return;
        for (size_t i = 0; i < upNextCards.size(); ++i) {
            if (upNextCards[i].id != id) continue;
            auto bmp = decodePosterBitmap(base64);
            if (!bmp) return;
            upNextCards[i].poster = std::move(bmp);
            if (static_cast<int>(i) < upNextVisibleCount) invalidate(upNextCardRects[i], dp(8.0f));
            else allDirty = true;
            wake();
            return;
        }
    }

    bool isUpNextVisible() const { return upNextVisible; }
    bool isUpNextEnded() const { return upNextVisible && upNextEnded; }

    void moveUpNextSelection(int delta) {
        if (!upNextVisible || upNextVisibleCount <= 0) return;
        const int next = std::clamp(upNextSelected + delta, 0, upNextVisibleCount - 1);
        upNextAutoplay = false;
        if (next != upNextSelected) upNextSelected = next;
        invalidate(upNextPanelRect, dp(12.0f));
        wake();
    }

    void activateSelectedUpNext() {
        if (!upNextVisible || upNextFired || upNextSelected < 0 || upNextSelected >= static_cast<int>(upNextCards.size())) return;
        upNextFired = true;
        upNextAutoplay = false;
        invalidate(upNextPanelRect, dp(8.0f));
        wake();
        if (callbacks.onUpNextSelect) callbacks.onUpNextSelect(upNextCards[upNextSelected].id);
    }

    void cancelUpNextAutoplay() {
        if (!upNextAutoplay) return;
        upNextAutoplay = false;
        invalidate(upNextPanelRect, dp(8.0f));
        wake();
    }

    void suspendForResize() {
        finishRename(true);
        resizing = true;
        ShowWindow(window, SW_HIDE);
    }

    void layout(bool isFullscreen) {
        if (!window) return;
        finishRename(true);
        fullscreen = isFullscreen;
        resizing = false;
        RECT area{};
        GetClientRect(owner, &area);
        dpi = std::max<UINT>(96, GetDpiForWindow(owner));
        width = area.right;
        height = area.bottom;
        if (width <= 0 || height <= 0) return;
        SetWindowPos(window, HWND_TOP, 0, 0, width, height, SWP_NOACTIVATE);
        computeGeometry();
        if (surface.resize(width, height)) allDirty = true;
        allDirty = true;
        if (fade() > 0.004f || popup != PopupKind::None) {
            flush();
            ShowWindow(window, SW_SHOWNOACTIVATE);
        }
    }

    void setReduceMotion(bool reduced) { reduceMotion = reduced; }
    // The loading ring's size, shared with the player's startup loading screen so both match.
    float spinnerRadius() const { return sp(18.0f); }
    float spinnerStroke() const { return sp(3.0f); }
    void setHdrActive(bool hdr) {
        if (hdrActive == hdr) return;
        hdrActive = hdr;
        invalidateAll();
    }
    // The subtitle brightness slider only changes anything for HDR video on an HDR output.
    void setSubtitleHdr(bool hdr) {
        if (subtitleHdr == hdr) return;
        subtitleHdr = hdr;
        if (shown == PopupKind::SubtitleSettings) invalidatePopup();
    }
    void setTitle(const std::wstring& value) {
        if (title == value) return;
        title = value;
        invalidate(titleRect);
        wake();
    }
    void setPaused(bool value) {
        if (paused == value) return;
        paused = value;
        wake();
    }
    void setLoaded(bool value) {
        if (loaded == value) return;
        loaded = value;
        invalidateAll();
    }
    // Seeking or refilling: the skip buttons slide into play/pause, which turns into a spinner until
    // the picture moves again; then the spinner goes and the buttons spring back out. Under reduced
    // motion they fade in place instead. The transport buttons ignore clicks meanwhile.
    void setLoading(bool value) {
        if (loading == value) return;
        loading = value;
        if (loading && loadT <= 0.0f) spinClock = 0.0f;
        if (loading && (pressed == ControlId::Back10 || pressed == ControlId::PlayPause || pressed == ControlId::Forward10))
            pressed = ControlId::None;
        invalidateTransport();
        wake();
    }
    // mpv reports time-pos every video frame; repaint the seek row only when what it shows changes:
    // the elapsed or remaining clock (each flips once a second, at different instants when the
    // duration is fractional) or the played fill's end, measured on the padded track drawSlider uses.
    void setTime(double pos, double dur) {
        const double nextPos = activeDrag == ControlId::SeekSlider ? position : pos;
        const auto displayed = [this](double p, double d) {
            const float x0 = seekSliderRect.left + dp(7);
            const float trackW = std::max(1.0f, static_cast<float>(seekSliderRect.right) - dp(7) - x0);
            const int fillPx = d > 0 ? static_cast<int>(std::clamp(p / d, 0.0, 1.0) * trackW) : 0;
            return std::array<int, 3>{static_cast<int>(std::floor(p)), static_cast<int>(std::floor(std::max(0.0, d - p))), fillPx};
        };
        const bool changed = (duration > 0) != (dur > 0) || displayed(position, duration) != displayed(nextPos, dur);
        position = nextPos;
        duration = dur;
        if (changed) {
            invalidate(seekRow);
            // A hidden HUD repaints in full when it shows again, so it needs no frame now.
            if (IsWindowVisible(window)) wake();
        }
    }
    void setVolume(double vol, bool isMuted) {
        if (activeDrag != ControlId::VolumeSlider) volume = std::clamp(vol, 0.0, 100.0);
        muted = isMuted;
        invalidate(volumeCluster);
        wake();
    }
    void setSubtitleBrightness(double brightNits) {
        if (activeDrag != ControlId::PopupSubBrightSlider) subBrightness = std::clamp(brightNits, 80.0, 1000.0);
        if (shown == PopupKind::SubtitleSettings) invalidatePopup();
        wake();
    }
    // mpv sub-pos: 100 is the bottom of the picture; lower values raise the subtitles.
    void setSubtitlePosition(double pos) {
        if (activeDrag != ControlId::PopupSubPosSlider) subPosition = std::clamp(std::round(pos), kSubPosMin, kSubPosMax);
        if (shown == PopupKind::SubtitleSettings) invalidatePopup();
        wake();
    }
    // Subtitle size (mpv sub-scale) and style, as Lumex restored them or the viewer last chose.
    void setSubtitleScale(double scale) {
        if (activeDrag != ControlId::PopupSubSizeSlider && std::isfinite(scale))
            subScale = std::clamp(scale, kSubScaleMin, kSubScaleMax);
        if (shown == PopupKind::SubtitleSettings) invalidatePopup();
        wake();
    }
    void setSubtitleStyle(bool yellow, bool background) {
        subYellow = yellow;
        subBackground = background;
        if (shown == PopupKind::SubtitleSettings) invalidatePopup();
        wake();
    }
    void setPicture(int index, int value) {
        if (index < 0 || index >= kPictureCount) return;
        if (activeDrag == picSliderId(index)) return;
        picture[index] = std::clamp(value, -100, 100);
        if (shown == PopupKind::Picture) invalidatePopup();
        wake();
    }
    void setTracks(std::vector<TrackItem> audio, std::vector<TrackItem> subs,
                   const std::string& curAid, const std::string& curSid) {
        audioTracks = std::move(audio);
        subTracks = std::move(subs);
        currentAid = curAid.empty() ? "no" : curAid;
        currentSid = curSid.empty() ? "no" : curSid;
        if (shown == PopupKind::Audio || shown == PopupKind::Subtitles) {
            computeGeometry();
            placeRename();
            invalidatePopup();
        }
        wake();
    }
    // The first entry of mpv's alang list is the title's original language.
    void setOriginalLanguage(const std::string& alang) {
        const std::string next = alang.substr(0, alang.find(','));
        if (next == originalLanguage) return;
        originalLanguage = next;
        if (shown == PopupKind::Audio || shown == PopupKind::Subtitles) {
            computeGeometry();
            placeRename();
            invalidatePopup();
        }
        wake();
    }
    void setInspectorRows(std::vector<InspectorEntry> rows) {
        inspectorRows = std::move(rows);
        if (shown == PopupKind::Info) {
            invalidatePopup();
            wake();
        }
    }

    void setRemoteInfo(const glass::RemoteInfo& remote) {
        remoteInfo = remote;
        if (shown == PopupKind::Info) {
            invalidatePopup();
            computeGeometry();
            invalidatePopup();
            wake();
        }
    }

    void setHudTargetVisible(bool visible) {
        if (hudTargetVisible == visible) return;
        hudTargetVisible = visible;
        if (!visible && popup == PopupKind::None) {
            hovered = ControlId::None;
            hoveredTrackIdx = -1;
        }
        if (reduceMotion) hudT = (visible || popup != PopupKind::None) ? 1.0f : 0.0f;
        wake();
    }

    // Renaming a track: right-click turns its row into a text field. The HUD is painted with
    // UpdateLayeredWindow and cannot hold a control, so the field is a layered sibling above it.
    bool isRenaming() const { return renameEdit != nullptr; }

    // Ends a rename. No name, or the parsed label itself, gives the track its own label back.
    void finishRename(bool save) {
        // Cleared first: destroying the field takes its focus, which must not come back here.
        const HWND edit = std::exchange(renameEdit, nullptr);
        if (!edit) return;
        std::wstring name(static_cast<size_t>(GetWindowTextLengthW(edit)) + 1, L'\0');
        name.resize(static_cast<size_t>(GetWindowTextW(edit, name.data(), static_cast<int>(name.size()))));
        const bool hadFocus = GetFocus() == edit;
        DestroyWindow(edit);
        DeleteObject(std::exchange(renameFont, nullptr));
        if (hadFocus) SetFocus(owner);
        invalidatePopup();
        wake();
        if (!save) return;
        const auto& tracks = renameSub ? subTracks : audioTracks;
        const auto track = std::find_if(tracks.begin(), tracks.end(), [this](const TrackItem& t) { return t.id == renameId; });
        if (track == tracks.end() || name == track->label) return;
        const auto first = name.find_first_not_of(L" \t");
        name = first == std::wstring::npos ? std::wstring() : name.substr(first, name.find_last_not_of(L" \t") - first + 1);
        if (name == track->label) return;
        if (name == track->parsedLabel) name.clear();
        if (name.empty() && track->label == track->parsedLabel) return;
        if (callbacks.onRenameTrack) callbacks.onRenameTrack(renameSub, std::string(renameId), name);
    }

    // Enter saves and Esc cancels; every other key is for the text field.
    bool renameKey(const MSG& message) {
        if (message.wParam != VK_RETURN && message.wParam != VK_ESCAPE && message.wParam != VK_TAB) return false;
        if (message.message == WM_KEYDOWN && message.wParam != VK_TAB) finishRename(message.wParam == VK_RETURN);
        return true;
    }

    // WM_CTLCOLOREDIT reaches the player window, the field's parent.
    HBRUSH renameColors(HDC dc, HWND edit) const {
        if (!renameEdit || edit != renameEdit) return nullptr;
        SetTextColor(dc, RGB(243, 243, 243));
        SetBkColor(dc, kRenameFill);
        SetDCBrushColor(dc, kRenameFill);
        return static_cast<HBRUSH>(GetStockObject(DC_BRUSH));
    }

    void closePopup() {
        finishRename(true);
        if (popup == PopupKind::None) return;
        popup = PopupKind::None;
        popupScroll = 0;
        hoveredTrackIdx = -1;
        popupOpen.set(0.0f, reduceMotion);
        if (reduceMotion) {
            shown = PopupKind::None;
            invalidateAll();
        } else {
            invalidatePopup();
        }
        wake();
    }

    void togglePopup(PopupKind kind) {
        finishRename(true);
        if (popup == kind) {
            closePopup();
            return;
        }
        const bool fromNone = shown == PopupKind::None || popupOpen.v <= 0.02f;
        if (!fromNone) invalidatePopup();
        popup = kind;
        shown = kind;
        popupScroll = 0;
        scrollCur = 0.0f;
        hoveredTrackIdx = -1;
        hlAlpha.set(0.0f, true);
        hudTargetVisible = true;
        if (hudT < 1.0f && reduceMotion) hudT = 1.0f;
        computeGeometry();
        if (fromNone) {
            curCard = glass::toRectF(popupRect);
            popupOpen.v = reduceMotion ? 1.0f : 0.0f;
            contentFade.set(1.0f, true);
        } else {
            contentFade.v = 0.0f;
            contentFade.t = 1.0f;
        }
        popupOpen.set(1.0f, reduceMotion);
        invalidatePopup();
        wake();
    }

    // Advances every animation by dt and repaints what changed. Returns true while more frames are needed.
    bool tick(float dtSeconds) {
        if (!window || resizing || width <= 0) return false;
        const float dt = std::clamp(dtSeconds, 0.0f, 0.1f);
        const bool rm = reduceMotion;

        const bool wantVisible = hudTargetVisible || popup != PopupKind::None || upNextVisible || upNextOpen.v > 0.004f;
        const float hudGoal = wantVisible ? 1.0f : 0.0f;
        if (hudT != hudGoal) {
            const float step = rm ? 1.0f : dt / (wantVisible ? 0.20f : 0.32f);
            hudT = wantVisible ? std::min(1.0f, hudT + step) : std::max(0.0f, hudT - step);
        }
        const float a = glass::smoothstep(hudT);
        const bool visible = IsWindowVisible(window) != FALSE;
        if (a <= 0.003f && popup == PopupKind::None && shown == PopupKind::None && !upNextVisible && upNextOpen.v <= 0.004f) {
            if (visible) ShowWindow(window, SW_HIDE);
            hovered = ControlId::None;
            hoveredTrackIdx = -1;
            return false;
        }
        if (upNextOpen.step(dt, 14.0f)) {
            allDirty = true;
            if (!upNextVisible && upNextOpen.v <= 0.004f) {
                upNextOpen.v = 0.0f;
                upNextCards.clear();
                computeGeometry();
            }
        }
        if (upNextVisible && upNextAutoplay && !upNextFired && !upNextCards.empty()) {
            // Repaint only when the "Playing in Ns" text or the countdown bar's pixel length changes.
            const auto countdown = [this] {
                const double frac = std::clamp(1.0 - upNextAutoplayLeft / upNextAutoplayTotal, 0.0, 1.0);
                const double barW = static_cast<double>(upNextCardRects[0].right - upNextCardRects[0].left);
                return std::make_pair(static_cast<int>(std::ceil(upNextAutoplayLeft)), static_cast<int>(frac * barW));
            };
            const auto before = countdown();
            upNextAutoplayLeft = std::max(0.0, upNextAutoplayLeft - static_cast<double>(dt));
            if (countdown() != before || upNextAutoplayLeft <= 0.0) invalidate(upNextPanelRect, dp(8.0f));
            if (upNextAutoplayLeft <= 0.0) {
                upNextFired = true;
                upNextAutoplay = false;
                if (callbacks.onUpNextSelect) callbacks.onUpNextSelect(upNextCards[0].id);
            }
        }

        for (int i = 0; i < kCount; ++i) {
            auto& c = ctl[i];
            const ControlId id = kIds[i];
            const bool hot = hovered == id || activeDrag == id;
            c.hover.set(hot ? 1.0f : 0.0f, rm);
            c.press.set(pressed == id ? 1.0f : 0.0f, rm);
            const bool isActive = (id == ControlId::AudioBtn && popup == PopupKind::Audio) ||
                (id == ControlId::SubBtn && (popup == PopupKind::Subtitles || popup == PopupKind::SubtitleSettings)) ||
                (id == ControlId::PictureBtn && popup == PopupKind::Picture) ||
                (id == ControlId::InfoBtn && popup == PopupKind::Info);
            c.active.set(isActive ? 1.0f : 0.0f, rm);
            const bool hoverChanged = c.hover.step(dt, 18.0f);
            const bool pressChanged = c.press.step(dt, 34.0f);
            const bool activeChanged = c.active.step(dt, 16.0f);
            if (hoverChanged || pressChanged || activeChanged) invalidate(ctlRect(i), dp(16.0f));
        }
        playMorph.set(paused ? 0.0f : 1.0f, rm);
        muteMorph.set((muted || volume <= 0.5) ? 1.0f : 0.0f, rm);
        wave2.set(volume > 45.0 ? 1.0f : 0.0f, rm);
        fsMorph.set(fullscreen ? 1.0f : 0.0f, rm);
        if (playMorph.step(dt, 20.0f)) invalidate(playRect, dp(10.0f));
        // Linear clock: the slide in takes the first ~0.15 s, the spinner fades in after it. Going
        // out, the spinner fades first and the buttons spring out over the rest.
        const float loadGoal = loading ? 1.0f : 0.0f;
        if (loadT != loadGoal) {
            const float step = rm ? 1.0f : dt / (loading ? 0.28f : 0.42f);
            loadT = loading ? std::min(1.0f, loadT + step) : std::max(0.0f, loadT - step);
            invalidateTransport();
        }
        if (loadT > 0.0f) {
            spinClock += dt;
            if (!rm) spinAngle = std::fmod(spinAngle + dt * 300.0f, 360.0f);
            invalidate(playRect, dp(10.0f));
        }
        const bool muteChanged = muteMorph.step(dt, 20.0f);
        const bool wave2Changed = wave2.step(dt, 20.0f);
        if (muteChanged || wave2Changed) invalidate(muteRect, dp(6.0f));
        if (fsMorph.step(dt, 18.0f)) invalidate(fsBtnRect, dp(6.0f));

        // Tooltips appear after the pointer rests on a control.
        const ControlId tipTarget = (popup == PopupKind::None && activeDrag == ControlId::None && pressed == ControlId::None)
            ? tipCandidate(hovered) : ControlId::None;
        if (tipTarget != tipHover) {
            tipHover = tipTarget;
            tipTimer = 0.0f;
            if (tipAnim.v > 0.0f) invalidate(tipRect(tipLabel));
        } else if (tipHover != ControlId::None) {
            tipTimer += dt;
        }
        const bool tipOn = tipHover != ControlId::None && tipTimer >= 0.5f;
        if (tipOn) tipLabel = tipHover;
        tipAnim.set(tipOn ? 1.0f : 0.0f, rm);
        if (tipAnim.step(dt, 22.0f)) invalidate(tipRect(tipLabel));

        // Popup open / close, card morph, content fade, row highlight and smooth scrolling.
        if (shown != PopupKind::None) {
            if (popupOpen.step(dt, 17.0f)) invalidatePopup();
            if (popupOpen.v <= 0.0f && popup == PopupKind::None) {
                invalidatePopup();
                shown = PopupKind::None;
                popupRect = {};
                invalidateAll();
            }
        }
        if (shown != PopupKind::None) {
            const RectF target = glass::toRectF(popupRect);
            if (rm) {
                curCard = target;
            } else if (cardMoving()) {
                // Repaint where the card is leaving first, or its old edges are left behind as ghosts.
                invalidatePopup();
                const float k = 1.0f - std::exp(-24.0f * dt);
                curCard.X += (target.X - curCard.X) * k;
                curCard.Y += (target.Y - curCard.Y) * k;
                curCard.Width += (target.Width - curCard.Width) * k;
                curCard.Height += (target.Height - curCard.Height) * k;
                if (!cardMoving()) curCard = target;
                invalidatePopup();
            }
            if (contentFade.step(dt, 16.0f)) invalidatePopup();
            const bool rowHot = hoveredTrackIdx >= 0 && popup != PopupKind::None;
            hlAlpha.set(rowHot ? 1.0f : 0.0f, rm);
            if (rowHot) {
                const float rowTarget = hoverRowTarget();
                const float previousY = hlY;
                if (hlAlpha.v < 0.05f || rm) hlY = rowTarget;
                else hlY = glass::approach(hlY, rowTarget, 30.0f, dt);
                if (std::fabs(hlY - rowTarget) < 0.4f) hlY = rowTarget;
                // A highlight resting on its row is unchanged; repainting it every tick kept an
                // open track list presenting at the controls timer's rate.
                if (hlY != previousY) invalidatePopup();
            }
            if (hlAlpha.step(dt, 20.0f)) invalidatePopup();
            const float scrollGoal = static_cast<float>(popupScroll);
            if (std::fabs(scrollCur - scrollGoal) > 0.5f) {
                scrollCur = rm ? scrollGoal : glass::approach(scrollCur, scrollGoal, 22.0f, dt);
                invalidatePopup();
            } else if (scrollCur != scrollGoal) {
                scrollCur = scrollGoal;
                invalidatePopup();
            }
        }

        if (!visible) allDirty = true;
        flush();
        if (!visible && IsWindowVisible(window) == FALSE) {
            const ULONGLONG showStart = GetTickCount64();
            ShowWindow(window, SW_SHOWNOACTIVATE);
            lastShowMs = GetTickCount64() - showStart;
        }
        return needsFrames();
    }

private:
    static constexpr int kCount = 27;
    enum Idx { iBack, iPlay, iFwd, iMute, iVol, iSeek, iAudio, iSub, iInfo, iFull, iSubBright,
        iPic, iPicSlider0, iPicSlider1, iPicSlider2, iPicSlider3, iPicReset, iSkip, iUpNextClose, iUpNextCancelAuto,
        iSubPos, iSubSettings, iSubBack, iSubSize, iSubWhite, iSubYellow, iSubBox };
    static constexpr ControlId kIds[kCount] = {
        ControlId::Back10, ControlId::PlayPause, ControlId::Forward10, ControlId::Mute,
        ControlId::VolumeSlider, ControlId::SeekSlider, ControlId::AudioBtn, ControlId::SubBtn,
        ControlId::InfoBtn, ControlId::FullscreenBtn,
        ControlId::PopupSubBrightSlider, ControlId::PictureBtn, ControlId::PopupPicSlider0,
        ControlId::PopupPicSlider1, ControlId::PopupPicSlider2, ControlId::PopupPicSlider3,
        ControlId::PopupPicReset, ControlId::SkipBtn, ControlId::UpNextCloseBtn, ControlId::UpNextCancelAutoBtn,
        ControlId::PopupSubPosSlider, ControlId::PopupSubSettingsBtn, ControlId::PopupSubSettingsBack,
        ControlId::PopupSubSizeSlider, ControlId::PopupSubWhite, ControlId::PopupSubYellow, ControlId::PopupSubBackground};
    // The position slider runs from the bottom (left) to well up the picture (right).
    static constexpr double kSubPosMin = 20.0;
    static constexpr double kSubPosMax = 100.0;
    // Same range and steps as the Size slider in Lumex's Settings.
    static constexpr double kSubScaleMin = 0.5;
    static constexpr double kSubScaleMax = 2.0;
    static ControlId picSliderId(int index) {
        return static_cast<ControlId>(static_cast<int>(ControlId::PopupPicSlider0) + index);
    }
    static int picSliderIndex(ControlId id) {
        const int i = static_cast<int>(id) - static_cast<int>(ControlId::PopupPicSlider0);
        return i >= 0 && i < kPictureCount ? i : -1;
    }
    struct CtlAnim { glass::Anim hover, press, active; };

    using RectF = Gdiplus::RectF;

    HWND owner = nullptr;
    HWND window = nullptr;
    UINT dpi = 96;
    int width = 0;
    int height = 0;
    bool fullscreen = false;
    bool resizing = false;
    bool reduceMotion = false;
    bool hdrActive = false;
    bool subtitleHdr = false;
    bool loaded = false;
    bool paused = false;
    bool loading = false;
    float loadT = 0.0f;          // 0 = transport buttons at rest, 1 = loading spinner
    float spinAngle = 0.0f;
    float spinClock = 0.0f;
    float inkFade = 1.0f;        // multiplies ink() and button plates while the transport fades
    bool inkShadow = false;      // ink() paints the soft drop shadow under the centre icons
    bool muted = false;
    double position = 0;
    double duration = 0;
    double volume = 100;
    double subBrightness = 200.0;
    double subPosition = kSubPosMax;
    double subScale = 1.0;
    bool subYellow = false;
    bool subBackground = false;
    int picture[kPictureCount]{};
    std::wstring title = L"Lumex";
    std::vector<TrackItem> audioTracks;
    std::vector<TrackItem> subTracks;
    bool showAllAudio = false;
    bool showAllSubs = false;
    std::string originalLanguage;
    std::string currentAid = "no";
    std::string currentSid = "no";
    std::vector<InspectorEntry> inspectorRows;
    glass::RemoteInfo remoteInfo;

    static constexpr COLORREF kRenameFill = RGB(40, 40, 40);
    static constexpr UINT kRenameLostFocus = WM_APP + 40;
    static constexpr int kTrackNameMax = 80;
    HWND renameEdit = nullptr; // set only while a track is being renamed
    HFONT renameFont = nullptr;
    WNDPROC renameEditProc = nullptr;
    std::string renameId;
    bool renameSub = false;

    void beginRename(int row) {
        const bool isSub = popup == PopupKind::Subtitles;
        const auto list = visibleTracks(isSub);
        if (row < 0 || row >= static_cast<int>(list.size())) return;
        const TrackItem& track = list[static_cast<size_t>(row)];
        if (track.id == "no" || track.id == "lumex-language-toggle") return;
        renameId = track.id;
        renameSub = isSub;
        renameEdit = CreateWindowExW(WS_EX_LAYERED, L"EDIT", track.label.c_str(), WS_CHILD | WS_CLIPSIBLINGS | ES_AUTOHSCROLL,
            0, 0, 0, 0, owner, nullptr, reinterpret_cast<HINSTANCE>(GetWindowLongPtrW(owner, GWLP_HINSTANCE)), nullptr);
        if (!renameEdit) return;
        SetLayeredWindowAttributes(renameEdit, 0, 255, LWA_ALPHA);
        SetWindowLongPtrW(renameEdit, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
        renameEditProc = reinterpret_cast<WNDPROC>(SetWindowLongPtrW(renameEdit, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(renameProc)));
        renameFont = CreateFontW(-ip(13), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_DONTCARE, L"Segoe UI Semibold");
        SendMessageW(renameEdit, WM_SETFONT, reinterpret_cast<WPARAM>(renameFont), FALSE);
        SendMessageW(renameEdit, EM_SETMARGINS, EC_LEFTMARGIN | EC_RIGHTMARGIN, 0);
        SendMessageW(renameEdit, EM_LIMITTEXT, kTrackNameMax, 0);
        SendMessageW(renameEdit, EM_SETCUEBANNER, TRUE, reinterpret_cast<LPARAM>(track.parsedLabel.c_str()));
        placeRename();
        if (!renameEdit) return;
        ShowWindow(renameEdit, SW_SHOW);
        SetFocus(renameEdit);
        SendMessageW(renameEdit, EM_SETSEL, 0, -1);
        invalidatePopup();
        wake();
    }

    // Keeps the field over its row, scrolled fully into view.
    void placeRename() {
        if (!renameEdit) return;
        const auto list = visibleTracks(renameSub);
        const auto row = std::find_if(list.begin(), list.end(), [this](const TrackItem& t) { return t.id == renameId; });
        if (row == list.end()) {
            finishRename(false);
            return;
        }
        const int rowH = ip(32);
        const int top = static_cast<int>(row - list.begin()) * rowH;
        const int listH = popupListRect.bottom - popupListRect.top;
        popupScroll = std::clamp(popupScroll, std::max(0, top + rowH - listH), top);
        scrollCur = static_cast<float>(popupScroll);
        const int textH = ip(18);
        SetWindowPos(renameEdit, HWND_TOP, popupListRect.left + ip(32),
            popupListRect.top + top - popupScroll + (rowH - textH) / 2,
            popupListRect.right - popupListRect.left - ip(44), textH, SWP_NOACTIVATE);
    }

    static LRESULT CALLBACK renameProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
        const auto* hud = reinterpret_cast<const PlayerHud*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        // Clicking away or leaving the window saves. Posted, as a window must not be destroyed here.
        if (msg == WM_KILLFOCUS && hud->renameEdit == hwnd)
            PostMessageW(hud->window, kRenameLostFocus, reinterpret_cast<WPARAM>(hwnd), 0);
        return CallWindowProcW(hud->renameEditProc, hwnd, msg, wParam, lParam);
    }

    std::vector<TrackItem> visibleTracks(bool subtitles) const {
        const auto& source = subtitles ? subTracks : audioTracks;
        const bool showAll = subtitles ? showAllSubs : showAllAudio;
        std::vector<TrackItem> result;
        bool hasHidden = false;
        for (const auto& track : source) {
            const bool preferred = track.id == "no" || preferredTrackLanguage(track.language, originalLanguage);
            hasHidden = hasHidden || !preferred;
            if (showAll || preferred) result.push_back(track);
        }
        if (hasHidden) result.push_back({"lumex-language-toggle", "", showAll ? preferredLanguagesLabel() : L"Show all tracks", L"", false, ""});
        return result;
    }

    std::wstring preferredLanguagesLabel() const {
        const std::string orig = canonicalTrackLanguage(originalLanguage);
        if (orig.empty() || orig == "en" || orig == "sv" || orig == "und" || orig == "mul" || orig == "zxx")
            return L"Show English / Swedish";
        return L"Show English / Swedish / " + formatTrackLanguage(originalLanguage);
    }

    // --- state -----------------------------------------------------------------------------
    bool hudTargetVisible = false;
    float hudT = 0.0f;  // linear 0..1 progress; fade() eases it
    PopupKind popup = PopupKind::None;  // logical: what the user has open
    PopupKind shown = PopupKind::None;  // rendered: stays set while the popup fades out
    int popupScroll = 0;
    float scrollCur = 0.0f;
    int popupMaxScroll = 0;
    glass::Anim popupOpen;
    glass::Anim contentFade;
    glass::Anim hlAlpha;
    float hlY = 0.0f;
    RectF curCard;

    ControlId hovered = ControlId::None;
    ControlId pressed = ControlId::None;
    ControlId activeDrag = ControlId::None;
    int hoveredTrackIdx = -1;
    int mouseX = 0;
    CtlAnim ctl[kCount];
    glass::Anim playMorph, muteMorph, wave2, fsMorph, tipAnim;
    ControlId tipHover = ControlId::None;
    ControlId tipLabel = ControlId::None;
    float tipTimer = 0.0f;

    glass::LayerSurface surface;
    RECT dirty{};
    bool hasDirty = false;
    bool allDirty = true;
    Gdiplus::Color accent{255, 237, 237, 237};

    float uiScale = 1.0f;
    RECT backRect{}, playRect{}, forwardRect{}, muteRect{}, volSliderRect{}, volumeCluster{};
    RECT audioBtnRect{}, subBtnRect{}, infoBtnRect{}, fsBtnRect{};
    RECT transportRect{};
    RECT barRect{}, barHitRect{}, titleRect{}, elapsedRect{}, seekSliderRect{}, remainingRect{}, seekRow{};
    RECT popupRect{}, popupListRect{}, subBrightSliderRect{}, subPosSliderRect{};
    RECT subSettingsBtnRect{}, subBackBtnRect{}, subSizeSliderRect{}, subWhiteRect{}, subYellowRect{}, subBoxRect{};
    RECT picBtnRect{}, picSliderRect[kPictureCount]{}, picResetRect{};
    RECT skipRect{};
    std::string skipKind;
    std::wstring skipLabel;
    bool upNextVisible = false;
    bool upNextEnded = false;
    bool upNextAutoplay = false;
    double upNextAutoplayTotal = 0.0;
    double upNextAutoplayLeft = 0.0;
    bool upNextFired = false;
    int upNextSelected = 0;
    int upNextHoveredCard = -1;
    int upNextVisibleCount = 0;
    POINT upNextLastMouse{-1, -1};
    glass::Anim upNextOpen;
    std::vector<UpNextCard> upNextCards;
    RECT upNextPanelRect{}, upNextCloseRect{}, upNextCancelAutoRect{};
    std::array<RECT, 6> upNextCardRects{};

    // --- units -----------------------------------------------------------------------------
    float dp(float v) const { return v * (dpi / 96.0f); }
    int ip(float v) const { return static_cast<int>(std::lround(dp(v))); }
    float sp(float v) const { return dp(v * uiScale); }
    int isp(float v) const { return static_cast<int>(std::lround(sp(v))); }
    float dpiScale() const { return dpi / 96.0f; }

    // Slightly soften white intensity in HDR mode so the HUD doesn't sear on HDR displays.
    BYTE inkTone(BYTE sdrValue) const {
        return hdrActive ? static_cast<BYTE>(sdrValue * 88 / 100) : sdrValue;
    }

    void refreshAccent() {
        // Match the Lumex app's light neutral --accent (#ededed) instead of Windows system colorization.
        accent = Gdiplus::Color(255, 237, 237, 237);
    }

    Gdiplus::Color accentColor(float alpha) const {
        const BYTE t = inkTone(accent.GetR());
        return Gdiplus::Color(glass::alphaByte(alpha), t, t, t);
    }

    void wake() const {
        if (callbacks.onNeedFrame) callbacks.onNeedFrame();
    }

    // --- invalidation ----------------------------------------------------------------------
    void invalidate(RECT r, float margin = 0.0f) {
        if (r.right <= r.left || r.bottom <= r.top) return;
        const int m = static_cast<int>(std::ceil(margin));
        r.left = std::max<LONG>(0, r.left - m);
        r.top = std::max<LONG>(0, r.top - m);
        r.right = std::min<LONG>(width, r.right + m);
        r.bottom = std::min<LONG>(height, r.bottom + m);
        if (r.right <= r.left || r.bottom <= r.top) return;
        if (!hasDirty) {
            dirty = r;
            hasDirty = true;
        } else {
            RECT merged{};
            UnionRect(&merged, &dirty, &r);
            dirty = merged;
        }
    }
    void invalidateAll() { allDirty = true; }
    void invalidatePopup() {
        const float m = dp(48.0f);
        RectF box = glass::toRectF(popupRect);
        RectF cur = curCard;
        if (cur.Width > 1.0f) {
            RectF merged;
            RectF::Union(merged, box, cur);
            box = merged;
        }
        invalidate(RECT{static_cast<LONG>(std::floor(box.X)), static_cast<LONG>(std::floor(box.Y)),
            static_cast<LONG>(std::ceil(box.GetRight())), static_cast<LONG>(std::ceil(box.GetBottom()))}, m);
    }

    RECT ctlRect(int i) const {
        switch (i) {
        case iBack: return backRect;
        case iPlay: return playRect;
        case iFwd: return forwardRect;
        case iMute: return muteRect;
        case iVol: return volSliderRect;
        case iSeek: return RECT{seekSliderRect.left, seekSliderRect.top - ip(34), seekSliderRect.right, seekSliderRect.bottom};
        case iAudio: return audioBtnRect;
        case iSub: return subBtnRect;
        case iInfo: return infoBtnRect;
        case iFull: return fsBtnRect;
        case iSubBright: return subBrightSliderRect;
        case iSubPos: return subPosSliderRect;
        case iSubSettings: return subSettingsBtnRect;
        case iSubBack: return subBackBtnRect;
        case iSubSize: return subSizeSliderRect;
        case iSubWhite: return subWhiteRect;
        case iSubYellow: return subYellowRect;
        case iSubBox: return subBoxRect;
        case iPic: return picBtnRect;
        case iPicReset: return picResetRect;
        case iSkip: return skipRect;
        case iUpNextClose: return upNextCloseRect;
        case iUpNextCancelAuto: return upNextCancelAutoRect;
        default: return picSliderRect[std::clamp(i - iPicSlider0, 0, kPictureCount - 1)];
        }
    }
    static int idxOf(ControlId id) {
        for (int i = 0; i < kCount; ++i) if (kIds[i] == id) return i;
        return -1;
    }

    bool cardMoving() const {
        if (shown == PopupKind::None) return false;
        const RectF t = glass::toRectF(popupRect);
        return std::fabs(curCard.X - t.X) > 0.4f || std::fabs(curCard.Y - t.Y) > 0.4f ||
            std::fabs(curCard.Width - t.Width) > 0.4f || std::fabs(curCard.Height - t.Height) > 0.4f;
    }

    // Where the track-row highlight rests, and whether it is still gliding there.
    float hoverRowTarget() const { return static_cast<float>(hoveredTrackIdx) * static_cast<float>(ip(32)); }
    bool highlightMoving() const {
        return shown != PopupKind::None && hoveredTrackIdx >= 0 && popup != PopupKind::None && hlY != hoverRowTarget();
    }

    static ControlId tipCandidate(ControlId id) {
        switch (id) {
        case ControlId::Back10: case ControlId::PlayPause: case ControlId::Forward10: case ControlId::Mute:
        case ControlId::AudioBtn: case ControlId::SubBtn: case ControlId::InfoBtn: case ControlId::FullscreenBtn:
        case ControlId::PictureBtn: case ControlId::UpNextCloseBtn:
            return id;
        default: return ControlId::None;
        }
    }
    const wchar_t* tipText(ControlId id) const {
        switch (id) {
        case ControlId::Back10: return L"Back 10 seconds";
        case ControlId::PlayPause: return loading ? L"Loading" : paused ? L"Play" : L"Pause";
        case ControlId::Forward10: return L"Forward 10 seconds";
        case ControlId::Mute: return (muted || volume <= 0.5) ? L"Unmute" : L"Mute";
        case ControlId::AudioBtn: return L"Audio";
        case ControlId::SubBtn: return L"Subtitles";
        case ControlId::PictureBtn: return L"Picture";
        case ControlId::InfoBtn: return L"Playback info";
        case ControlId::FullscreenBtn: return fullscreen ? L"Exit full screen" : L"Full screen";
        case ControlId::UpNextCloseBtn: return L"Stop and mark watched";
        default: return L"";
        }
    }
    RECT tipRect(ControlId id) const {
        const int i = idxOf(id);
        if (i < 0) return {};
        const RECT r = ctlRect(i);
        const int cx = (r.left + r.right) / 2;
        return RECT{cx - ip(110), r.top - ip(52), cx + ip(110), r.top};
    }

    // --- geometry --------------------------------------------------------------------------
    void computeGeometry() {
        const float dipW = width * 96.0f / dpi;
        const float dipH = height * 96.0f / dpi;
        // Windowed and fullscreen playback share one size: full-size controls that only shrink
        // when the bottom row's button groups need to fit, and grow on large surfaces.
        const float fit = std::min(1.0f, dipW / 750.0f);
        const float grow = std::min(1.2f, std::min(dipW / 1600.0f, dipH / 900.0f));
        uiScale = std::max(fit, grow);
        const int inset = isp(16);

        // The macOS player's layout, drawn as bare icons (no surfaces): back / play-pause / forward
        // in the middle of the picture; at the bottom a 1080 px column with the seek line on the
        // bottom row and, above it, the title on the left and volume + track tools on the right.
        const int barMaxW = isp(1080);
        const int barW = std::min(width - inset * 2, barMaxW);
        const int barH = isp(84);
        const int barLeft = (width - barW) / 2;
        const int barTop = height - isp(20) - barH;
        barRect = {barLeft, barTop, barLeft + barW, barTop + barH};
        barHitRect = {barRect.left - isp(8), barRect.top - isp(8), barRect.right + isp(8), height};

        // Bottom row: elapsed, seek line, remaining.
        const int seekH = isp(28);
        const int seekY = barRect.bottom - seekH;
        const int timeW = isp(58);
        elapsedRect = {barRect.left, seekY, barRect.left + timeW, seekY + seekH};
        remainingRect = {barRect.right - timeW, seekY, barRect.right, seekY + seekH};
        seekSliderRect = {elapsedRect.right + isp(6), seekY, remainingRect.left - isp(6), seekY + seekH};
        seekRow = {elapsedRect.left, seekY - isp(6), remainingRect.right, seekY + seekH + isp(6)};

        // Row above: centred 53 px above the bottom, like the Mac track pill.
        const int cy = barRect.bottom - isp(53);
        const auto square = [cy](int cx, int size) {
            return RECT{cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2};
        };
        const int skipSize = isp(52);
        const int playSize = isp(76);
        const int tgap = isp(50);
        // Centred in the window, but never lower than just above the bottom column.
        const int tcy = std::max(playSize / 2, std::min(height / 2, static_cast<int>(barRect.top) - isp(24) - playSize / 2));
        const int tcx = width / 2;
        const auto centred = [tcy](int cx, int size) {
            return RECT{cx - size / 2, tcy - size / 2, cx + size / 2, tcy + size / 2};
        };
        playRect = centred(tcx, playSize);
        backRect = centred(playRect.left - tgap - skipSize / 2, skipSize);
        forwardRect = centred(playRect.right + tgap + skipSize / 2, skipSize);
        transportRect = {backRect.left - isp(12), playRect.top - isp(12), forwardRect.right + isp(12), playRect.bottom + isp(12)};

        // Track tools, right-aligned: Audio, Subtitles, Info, Fullscreen, 32 px apart.
        const int btn = isp(32);
        fsBtnRect = square(barRect.right - btn / 2, btn);
        infoBtnRect = square(fsBtnRect.left - btn / 2, btn);
        // No Picture button: brightness/contrast/gamma/saturation adjustments were removed.
        picBtnRect = {};
        subBtnRect = square(infoBtnRect.left - btn / 2, btn);
        audioBtnRect = square(subBtnRect.left - btn / 2, btn);

        // Volume to their left: speaker, then a short slider.
        const int volW = isp(80);
        volSliderRect = {audioBtnRect.left - isp(14) - volW, cy - isp(13), audioBtnRect.left - isp(14), cy + isp(13)};
        muteRect = square(volSliderRect.left - isp(2) - btn / 2, btn);
        volumeCluster = {muteRect.left, muteRect.top, volSliderRect.right, muteRect.bottom};

        // The title shares the row, left-aligned (fullscreen only; windowed mode shows it in the caption).
        const int titleH = isp(32);
        titleRect = {barRect.left, cy - titleH / 2, std::max(static_cast<int>(barRect.left), static_cast<int>(muteRect.left) - isp(16)), cy + titleH / 2};

        // The skip pill sits right-aligned above the title row. Its width follows the label
        // (about 8 px per character of Segoe UI Semibold at this size).
        skipRect = {};
        if (!skipKind.empty()) {
            const int skipW = std::min(barW, std::max(isp(132), static_cast<int>(skipLabel.size()) * isp(8) + isp(44)));
            const int skipH = isp(40);
            const int skipBottom = titleRect.top - isp(10);
            skipRect = {barRect.right - skipW, skipBottom - skipH, barRect.right, skipBottom};
        }
        // In-player Up Next row: compact horizontal strip at the bottom of the picture.
        upNextPanelRect = {};
        upNextCloseRect = {};
        upNextCancelAutoRect = {};
        upNextCardRects.fill({});
        upNextVisibleCount = 0;
        if ((upNextVisible || upNextOpen.v > 0.004f) && !upNextCards.empty()) {
            const int padU = isp(14);
            const int hdrH = isp(30);
            const int gapU = isp(12);
            const int maxPanelW = std::min(width - inset * 2, isp(940));
            const int minCardW = isp(108);
            const int maxCardW = isp(154);
            const int maxFit = std::max(1, (maxPanelW - padU * 2 + gapU) / std::max(1, minCardW + gapU));
            upNextVisibleCount = std::min<int>(static_cast<int>(upNextCards.size()), std::min(5, maxFit));
            if (upNextSelected >= upNextVisibleCount) upNextSelected = std::max(0, upNextVisibleCount - 1);
            int cardW = std::clamp(
                (maxPanelW - padU * 2 - gapU * std::max(0, upNextVisibleCount - 1)) / std::max(1, upNextVisibleCount),
                minCardW, maxCardW);
            const int textH = isp(42);
            const int cardPad = isp(6);
            const int maxPosterH = std::max(isp(84), height - inset * 3 - padU * 2 - hdrH - isp(10) - cardPad * 2 - isp(8) - textH);
            int posterW = std::max(isp(60), cardW - cardPad * 2);
            int posterH = std::min(maxPosterH, posterW * 3 / 2);
            if (posterH < posterW * 3 / 2) {
                posterW = std::max(isp(56), posterH * 2 / 3);
                cardW = posterW + cardPad * 2;
            }
            const int cardH = cardPad + posterH + isp(8) + textH + cardPad;
            const int cardsRowW = upNextVisibleCount * cardW + std::max(0, upNextVisibleCount - 1) * gapU;
            const int panelW = std::min(maxPanelW, std::max(isp(340), padU * 2 + cardsRowW));
            const int panelH = padU + hdrH + isp(10) + cardH + padU;
            const int panelLeft = (width - panelW) / 2;
            const int panelTop = std::max(inset, height - inset - panelH);
            upNextPanelRect = {panelLeft, panelTop, panelLeft + panelW, panelTop + panelH};
            const int closeW = isp(74);
            const int closeH = isp(28);
            const int btnY = panelTop + padU + (hdrH - closeH) / 2;
            upNextCloseRect = {panelLeft + panelW - padU - closeW, btnY, panelLeft + panelW - padU, btnY + closeH};
            if (upNextAutoplay) {
                const int cancelW = isp(68);
                upNextCancelAutoRect = {upNextCloseRect.left - isp(8) - cancelW, btnY, upNextCloseRect.left - isp(8), btnY + closeH};
            }
            const int cardsTop = panelTop + padU + hdrH + isp(10);
            const int cardsLeft = panelLeft + (panelW - cardsRowW) / 2;
            for (int i = 0; i < upNextVisibleCount; ++i) {
                const int cx = cardsLeft + i * (cardW + gapU);
                upNextCardRects[i] = {cx, cardsTop, cx + cardW, cardsTop + cardH};
            }
        }
        if (upNextVisible) {
            // While the Up Next row is open, hide regular playback controls so they never overlap it.
            barRect = {};
            barHitRect = {};
            transportRect = {};
            skipRect = {};
        }

        popupRect = {};
        popupListRect = {};
        subBrightSliderRect = {};
        subPosSliderRect = {};
        subSettingsBtnRect = subBackBtnRect = subSizeSliderRect = subWhiteRect = subYellowRect = subBoxRect = {};
        picResetRect = {};
        for (auto& r : picSliderRect) r = {};
        if (shown == PopupKind::Audio || shown == PopupKind::Subtitles) {
            const bool isSub = shown == PopupKind::Subtitles;
            const int popW = std::min(width - inset * 2, ip(300));
            const int headerH = ip(34);
            const int rowItem = ip(32);
            const int padP = ip(12);
            const int footerH = 0;
            const int count = static_cast<int>(visibleTracks(isSub).size());
            const int maxPopH = std::min(ip(440), std::max(ip(170), static_cast<int>(barRect.top) - inset - ip(12)));
            const int availListH = std::max(rowItem, maxPopH - padP * 2 - headerH - footerH);
            const int contentListH = std::max(rowItem, count * rowItem);
            const int listH = std::min(availListH, contentListH);
            popupMaxScroll = std::max(0, contentListH - listH);
            popupScroll = std::clamp(popupScroll, 0, popupMaxScroll);
            const int popH = padP * 2 + headerH + listH + footerH;
            const RECT& anchor = isSub ? subBtnRect : audioBtnRect;
            int px = (anchor.left + anchor.right) / 2 - popW / 2;
            px = std::clamp(px, inset, std::max(inset, width - inset - popW));
            const int py = std::max(inset, static_cast<int>(barRect.top) - ip(12) - popH);
            popupRect = {px, py, px + popW, py + popH};
            // Rows sit 4px in from the card edge, like the app's popup menus.
            popupListRect = {px + ip(4), py + padP + headerH, px + popW - ip(4), py + padP + headerH + listH};
            if (isSub) {
                subSettingsBtnRect = {px + popW - padP - ip(76), py + padP, px + popW - padP, py + padP + ip(26)};
            }
        } else if (shown == PopupKind::SubtitleSettings) {
            const int popW = std::min(width - inset * 2, ip(300));
            const int padP = ip(12);
            const int headerH = ip(34);
            const int popH = padP * 2 + headerH + ip(50) + ip(44) + ip(40) + ip(50) * 2 + ip(8);
            int px = (subBtnRect.left + subBtnRect.right) / 2 - popW / 2;
            px = std::clamp(px, inset, std::max(inset, width - inset - popW));
            const int py = std::max(inset, static_cast<int>(barRect.top) - ip(12) - popH);
            popupRect = {px, py, px + popW, py + popH};
            subBackBtnRect = {px + popW - padP - ip(64), py + padP, px + popW - padP, py + padP + ip(26)};
            const int sizeY = py + padP + headerH + ip(20);
            subSizeSliderRect = {px + padP, sizeY, px + popW - padP, sizeY + ip(22)};
            // Text color: a two-part White | Yellow control on the right of its row.
            const int colorY = py + padP + headerH + ip(50) + ip(8);
            const int segW = ip(68);
            subYellowRect = {px + popW - padP - segW, colorY, px + popW - padP, colorY + ip(28)};
            subWhiteRect = {subYellowRect.left - segW, colorY, subYellowRect.left, colorY + ip(28)};
            const int boxY = colorY + ip(44);
            subBoxRect = {px + popW - padP - ip(44), boxY, px + popW - padP, boxY + ip(24)};
            // Position and HDR brightness sliders, below a divider.
            const int posY = boxY + ip(24) + ip(36);
            subPosSliderRect = {px + padP, posY, px + popW - padP, posY + ip(22)};
            const int brightY = posY + ip(50);
            subBrightSliderRect = {px + padP, brightY, px + popW - padP, brightY + ip(22)};
        } else if (shown == PopupKind::Picture) {
            const int popW = std::min(width - inset * 2, ip(300));
            const int padP = ip(12);
            const int headerH = ip(34);
            const int rowH = ip(50);
            const int popH = padP * 2 + headerH + rowH * kPictureCount;
            int px = (picBtnRect.left + picBtnRect.right) / 2 - popW / 2;
            px = std::clamp(px, inset, std::max(inset, width - inset - popW));
            const int py = std::max(inset, static_cast<int>(barRect.top) - ip(12) - popH);
            popupRect = {px, py, px + popW, py + popH};
            picResetRect = {px + popW - padP - ip(64), py + padP, px + popW - padP, py + padP + ip(26)};
            for (int i = 0; i < kPictureCount; ++i) {
                const int ry = py + padP + headerH + i * rowH + ip(20);
                picSliderRect[i] = {px + padP, ry, px + popW - padP, ry + ip(22)};
            }
        } else if (shown == PopupKind::Info) {
            const int popW = std::min(width - inset * 2, ip(640));
            const int popH = std::min(ip(glass::infoCardHeightFor(remoteInfo)), std::max(ip(230), static_cast<int>(barRect.top) - inset - ip(12)));
            const int px = std::clamp<int>(static_cast<int>(infoBtnRect.right) - popW, inset, std::max(inset, width - inset - popW));
            const int py = std::max(inset, static_cast<int>(barRect.top) - ip(12) - popH);
            popupRect = {px, py, px + popW, py + popH};
        }
        if (shown != PopupKind::None && curCard.Width < 1.0f) curCard = glass::toRectF(popupRect);
    }

    // --- painting --------------------------------------------------------------------------
    struct Fonts {
        std::unique_ptr<Gdiplus::Font> time, title, tip, heading, item, itemBold, small, mono;
        float key = -1.0f;
    } fonts;

    void ensureFonts() {
        const float key = sp(1.0f) * 1000.0f + dp(1.0f);
        if (fonts.key == key) return;
        using namespace Gdiplus;
        fonts.time = std::make_unique<Font>(L"Segoe UI Semibold", sp(12.5f), FontStyleRegular, UnitPixel);
        fonts.title = std::make_unique<Font>(L"Segoe UI Semibold", sp(19.0f), FontStyleRegular, UnitPixel);
        fonts.tip = std::make_unique<Font>(L"Segoe UI Semibold", dp(12.0f), FontStyleRegular, UnitPixel);
        fonts.heading = std::make_unique<Font>(L"Segoe UI", dp(14.0f), FontStyleBold, UnitPixel);
        fonts.item = std::make_unique<Font>(L"Segoe UI Semibold", dp(13.0f), FontStyleRegular, UnitPixel);
        fonts.itemBold = std::make_unique<Font>(L"Segoe UI", dp(13.0f), FontStyleBold, UnitPixel);
        fonts.small = std::make_unique<Font>(L"Segoe UI Semibold", dp(12.0f), FontStyleRegular, UnitPixel);
        fonts.mono = std::make_unique<Font>(L"Consolas", dp(12.0f), FontStyleRegular, UnitPixel);
        fonts.key = key;
    }

    Gdiplus::Color ink(float alpha, BYTE sdr = 243) const {
        if (inkShadow) return Gdiplus::Color(glass::alphaByte(alpha * inkFade * 0.5f), 0, 0, 0);
        const BYTE t = inkTone(sdr);
        return Gdiplus::Color(glass::alphaByte(alpha * inkFade), t, t, t);
    }

    // Rounded hover / pressed / active plate behind an icon button.
    void drawButtonPlate(Gdiplus::Graphics& g, const RECT& r, int i, bool circle) {
        using namespace Gdiplus;
        const auto& c = ctl[i];
        const float strength = 0.10f * c.hover.v + 0.07f * c.press.v + 0.13f * c.active.v;
        if (strength < 0.004f) return;
        RectF box = glass::toRectF(r);
        const float shrink = c.press.v * dp(2.0f);
        box.Inflate(-shrink, -shrink);
        GraphicsPath path;
        glass::addRoundedRect(path, box, circle ? box.Width * 0.5f : dp(8.0f));
        const SolidBrush brush(Color(glass::alphaByte(strength * 1.5f * inkFade), 255, 255, 255));
        g.FillPath(&brush, &path);
    }

    // The skip buttons travel through the gaps, so repaint the whole row.
    void invalidateTransport() {
        RECT row{};
        UnionRect(&row, &backRect, &forwardRect);
        UnionRect(&row, &row, &playRect);
        invalidate(row, dp(16.0f));
    }

    // How far the skip buttons have moved toward play/pause: 0 at rest, 1 merged. Going out it
    // overshoots below 0, so they spring past their spot and settle back.
    float transportConverge() const {
        const float u = std::clamp(loadT / 0.55f, 0.0f, 1.0f);
        if (loading) return 1.0f - (1.0f - u) * (1.0f - u) * (1.0f - u);
        const float q = -u;  // (1 - u) - 1
        return 1.0f - (1.0f + 2.4f * q * q * q + 1.4f * q * q);
    }

    // The same ring as the startup loading screen, drawn where play/pause sits.
    void drawLoadingSpinner(Gdiplus::Graphics& g, const RECT& r, float alpha) {
        using namespace Gdiplus;
        if (alpha <= 0.004f) return;
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float k = 0.82f + 0.18f * alpha;
        const float rad = spinnerRadius() * k;
        Pen track(Color(glass::alphaByte(0.16f * alpha), 255, 255, 255), spinnerStroke());
        g.DrawEllipse(&track, cx - rad, cy - rad, rad * 2, rad * 2);
        Pen arc(ink(0.95f * alpha), spinnerStroke());
        arc.SetStartCap(LineCapRound);
        arc.SetEndCap(LineCapRound);
        // The arc breathes between short and long while it turns.
        const float sweep = 110.0f + 70.0f * std::sin(spinClock * 3.2f);
        g.DrawArc(&arc, cx - rad, cy - rad, rad * 2, rad * 2, spinAngle - 90.0f, sweep);
    }

    // Scales an icon around its centre when pressed.
    struct IconScope {
        Gdiplus::Graphics& g;
        Gdiplus::GraphicsState state;
        IconScope(Gdiplus::Graphics& graphics, const RECT& r, float press)
            : g(graphics), state(graphics.Save()) {
            const float cx = (r.left + r.right) * 0.5f;
            const float cy = (r.top + r.bottom) * 0.5f;
            const float s = 1.0f - 0.10f * press;
            g.TranslateTransform(cx, cy);
            g.ScaleTransform(s, s);
            g.TranslateTransform(-cx, -cy);
        }
        ~IconScope() { g.Restore(state); }
    };

    void drawActiveDot(Gdiplus::Graphics& g, const RECT& r, int i) {
        const float v = ctl[i].active.v;
        if (v < 0.01f) return;
        using namespace Gdiplus;
        const float w = dp(14.0f) * v;
        const float h = dp(3.0f);
        const float cx = (r.left + r.right) * 0.5f;
        GraphicsPath path;
        glass::addRoundedRect(path, RectF(cx - w * 0.5f, r.bottom - h - dp(3.0f), w, h), h * 0.5f);
        const SolidBrush brush(accentColor(v));
        g.FillPath(&brush, &path);
    }

    void drawSkipIcon(Gdiplus::Graphics& g, const RECT& r, bool forward, float press) {
        using namespace Gdiplus;
        IconScope scope(g, r, press);
        const Color col = ink(0.96f);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float rad = sp(10.5f);
        Pen pen(col, sp(1.7f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        // GDI+ angles run clockwise. Forward turns clockwise and the head sits on the arc's end,
        // leaving the gap just ahead of it; backward is the exact mirror image.
        constexpr float endAngle = -95.0f;
        constexpr float sweep = 285.0f;
        float start = endAngle - sweep;
        float end = endAngle;
        float travel = sweep;
        if (!forward) {
            start = 180.0f - start;
            end = 180.0f - end;
            travel = -sweep;
        }
        g.DrawArc(&pen, cx - rad, cy - rad, rad * 2, rad * 2, start, travel);
        const float th = end * 3.14159265f / 180.0f;
        const float dir = forward ? 1.0f : -1.0f;
        const PointF p(cx + rad * std::cos(th), cy + rad * std::sin(th));
        const PointF t(-std::sin(th) * dir, std::cos(th) * dir);
        const PointF n(std::cos(th), std::sin(th));
        const float h = sp(4.4f);
        const float w = sp(3.3f);
        const PointF tri[3] = {
            PointF(p.X + t.X * h, p.Y + t.Y * h),
            PointF(p.X - t.X * h * 0.45f + n.X * w, p.Y - t.Y * h * 0.45f + n.Y * w),
            PointF(p.X - t.X * h * 0.45f - n.X * w, p.Y - t.Y * h * 0.45f - n.Y * w)};
        const SolidBrush headBrush(col);
        g.FillPolygon(&headBrush, tri, 3);
        Pen join(col, sp(0.9f));
        join.SetLineJoin(LineJoinRound);
        g.DrawPolygon(&join, tri, 3);
        const Font font(L"Segoe UI", sp(8.8f), FontStyleBold, UnitPixel);
        StringFormat fmt;
        fmt.SetAlignment(StringAlignmentCenter);
        fmt.SetLineAlignment(StringAlignmentCenter);
        g.DrawString(L"10", -1, &font, RectF(cx - rad, cy - rad + sp(0.5f), rad * 2, rad * 2), &fmt, &headBrush);
    }

    void drawPlayPauseIcon(Gdiplus::Graphics& g, const RECT& r, float press) {
        using namespace Gdiplus;
        IconScope scope(g, r, press);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float s = sp(15.0f);
        const float m = playMorph.v;  // 0 = play glyph, 1 = pause glyph
        if (m < 0.995f) {
            const float k = 0.82f + 0.18f * (1.0f - m);
            const SolidBrush ink1(ink(1.0f - m));
            const PointF tri[3] = {{cx - s * 0.42f * k, cy - s * 0.74f * k}, {cx + s * 0.78f * k, cy},
                {cx - s * 0.42f * k, cy + s * 0.74f * k}};
            g.FillPolygon(&ink1, tri, 3);
            Pen join(ink(1.0f - m), sp(1.6f));
            join.SetLineJoin(LineJoinRound);
            g.DrawPolygon(&join, tri, 3);
        }
        if (m > 0.005f) {
            const float k = 0.82f + 0.18f * m;
            const SolidBrush ink2(ink(m));
            const float barW = s * 0.36f * k;
            const float barH = s * 1.36f * k;
            const float gap = s * 0.36f * k;
            GraphicsPath p1, p2;
            glass::addRoundedRect(p1, RectF(cx - gap * 0.5f - barW, cy - barH * 0.5f, barW, barH), barW * 0.32f);
            glass::addRoundedRect(p2, RectF(cx + gap * 0.5f, cy - barH * 0.5f, barW, barH), barW * 0.32f);
            g.FillPath(&ink2, &p1);
            g.FillPath(&ink2, &p2);
        }
    }

    void drawSpeakerIcon(Gdiplus::Graphics& g, const RECT& r, float press) {
        using namespace Gdiplus;
        IconScope scope(g, r, press);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const SolidBrush fill(ink(0.96f));
        const PointF body[6] = {
            {cx - sp(8), cy - sp(3)}, {cx - sp(4), cy - sp(3)}, {cx + sp(0.5f), cy - sp(7)},
            {cx + sp(0.5f), cy + sp(7)}, {cx - sp(4), cy + sp(3)}, {cx - sp(8), cy + sp(3)}};
        g.FillPolygon(&fill, body, 6);
        Pen join(ink(0.96f), sp(1.2f));
        join.SetLineJoin(LineJoinRound);
        g.DrawPolygon(&join, body, 6);
        const float m = muteMorph.v;
        if (m < 0.995f) {
            Pen wave(ink(0.96f * (1.0f - m)), sp(1.6f));
            wave.SetStartCap(LineCapRound);
            wave.SetEndCap(LineCapRound);
            g.DrawArc(&wave, cx - sp(1.5f), cy - sp(4.5f), sp(7.0f), sp(9.0f), -50, 100);
            if (wave2.v > 0.01f) {
                Pen outer(ink(0.96f * (1.0f - m) * wave2.v), sp(1.6f));
                outer.SetStartCap(LineCapRound);
                outer.SetEndCap(LineCapRound);
                g.DrawArc(&outer, cx - sp(1.0f), cy - sp(8.0f), sp(11.0f), sp(16.0f), -50, 100);
            }
        }
        if (m > 0.005f) {
            Pen x(ink(0.96f * m), sp(1.6f));
            x.SetStartCap(LineCapRound);
            x.SetEndCap(LineCapRound);
            g.DrawLine(&x, cx + sp(3.5f), cy - sp(3.5f), cx + sp(9.0f), cy + sp(3.5f));
            g.DrawLine(&x, cx + sp(9.0f), cy - sp(3.5f), cx + sp(3.5f), cy + sp(3.5f));
        }
    }

    void drawAudioIcon(Gdiplus::Graphics& g, const RECT& r, float press) {
        using namespace Gdiplus;
        IconScope scope(g, r, press);
        Pen pen(ink(0.96f), sp(1.8f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float heights[5] = {3.5f, 7.0f, 4.5f, 8.0f, 3.5f};
        for (int i = 0; i < 5; ++i) {
            const float x = cx + (i - 2) * sp(3.6f);
            const float hh = sp(heights[i]) * 0.72f;
            g.DrawLine(&pen, x, cy - hh, x, cy + hh);
        }
    }

    void drawSubtitlesIcon(Gdiplus::Graphics& g, const RECT& r, float press) {
        using namespace Gdiplus;
        IconScope scope(g, r, press);
        Pen pen(ink(0.96f), sp(1.6f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        GraphicsPath box;
        glass::addRoundedRect(box, RectF(cx - sp(9.5f), cy - sp(6.8f), sp(19.0f), sp(13.6f)), sp(3.0f));
        g.DrawPath(&pen, &box);
        g.DrawLine(&pen, cx - sp(5.5f), cy + sp(0.8f), cx - sp(1.0f), cy + sp(0.8f));
        g.DrawLine(&pen, cx + sp(1.5f), cy + sp(0.8f), cx + sp(5.5f), cy + sp(0.8f));
        g.DrawLine(&pen, cx - sp(5.5f), cy + sp(3.6f), cx - sp(2.0f), cy + sp(3.6f));
        g.DrawLine(&pen, cx + sp(0.5f), cy + sp(3.6f), cx + sp(5.5f), cy + sp(3.6f));
    }

    void drawInfoIcon(Gdiplus::Graphics& g, const RECT& r, float press) {
        using namespace Gdiplus;
        IconScope scope(g, r, press);
        const Color col = ink(0.96f);
        Pen pen(col, sp(1.6f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float rad = sp(8.4f);
        g.DrawEllipse(&pen, cx - rad, cy - rad, rad * 2, rad * 2);
        const SolidBrush dot(col);
        g.FillEllipse(&dot, cx - sp(1.05f), cy - sp(4.6f), sp(2.1f), sp(2.1f));
        g.DrawLine(&pen, cx, cy - sp(1.0f), cx, cy + sp(4.4f));
    }

    // A circle split into a filled and an open half: the usual "picture adjustments" glyph.
    void drawPictureIcon(Gdiplus::Graphics& g, const RECT& r, float press) {
        using namespace Gdiplus;
        IconScope scope(g, r, press);
        const Color col = ink(0.96f);
        Pen pen(col, sp(1.6f));
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float rad = sp(8.4f);
        g.DrawEllipse(&pen, cx - rad, cy - rad, rad * 2, rad * 2);
        const SolidBrush fill(col);
        g.FillPie(&fill, cx - rad, cy - rad, rad * 2, rad * 2, 90.0f, 180.0f);
    }

    void drawFullscreenIcon(Gdiplus::Graphics& g, const RECT& r, float press) {
        using namespace Gdiplus;
        IconScope scope(g, r, press);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float o = sp(7.2f);
        const float l = sp(4.2f);
        const float inner = sp(3.0f);
        const auto corners = [&](float reach, float arm, float alpha) {
            if (alpha < 0.005f) return;
            Pen pen(ink(0.96f * alpha), sp(1.7f));
            pen.SetStartCap(LineCapRound);
            pen.SetEndCap(LineCapRound);
            pen.SetLineJoin(LineJoinRound);
            for (int sx = -1; sx <= 1; sx += 2) {
                for (int sy = -1; sy <= 1; sy += 2) {
                    const PointF pts[3] = {PointF(cx + sx * (reach - arm), cy + sy * reach), PointF(cx + sx * reach, cy + sy * reach),
                        PointF(cx + sx * reach, cy + sy * (reach - arm))};
                    g.DrawLines(&pen, pts, 3);
                }
            }
        };
        // Enter glyph: corners point outward. Exit glyph: corners pulled in toward the centre.
        corners(o, l, 1.0f - fsMorph.v);
        const float exitReach = inner + l;
        if (fsMorph.v > 0.005f) {
            Pen pen(ink(0.96f * fsMorph.v), sp(1.7f));
            pen.SetStartCap(LineCapRound);
            pen.SetEndCap(LineCapRound);
            pen.SetLineJoin(LineJoinRound);
            for (int sx = -1; sx <= 1; sx += 2) {
                for (int sy = -1; sy <= 1; sy += 2) {
                    const PointF pts[3] = {PointF(cx + sx * exitReach, cy + sy * inner), PointF(cx + sx * inner, cy + sy * inner),
                        PointF(cx + sx * inner, cy + sy * exitReach)};
                    g.DrawLines(&pen, pts, 3);
                }
            }
        }
    }

    // A centred slider fills from its midpoint toward the knob, for values that default to zero.
    // A text button in a popup header (Reset, Settings, Back): a plate appears on hover.
    void drawTextButton(Gdiplus::Graphics& g, const RECT& r, const wchar_t* label, int i, bool enabled, float ca,
        const Gdiplus::Brush& textOn, const Gdiplus::Brush& textOff) {
        using namespace Gdiplus;
        const RectF rb = glass::toRectF(r);
        const float hot = enabled ? ctl[i].hover.v : 0.0f;
        if (hot > 0.01f) {
            GraphicsPath rp;
            glass::addRoundedRect(rp, rb, dp(7.0f));
            const SolidBrush plate(Color(glass::alphaByte((0.10f * hot + 0.06f * ctl[i].press.v) * ca), 255, 255, 255));
            g.FillPath(&plate, &rp);
        }
        StringFormat centreFmt;
        centreFmt.SetFormatFlags(StringFormatFlagsNoWrap);
        centreFmt.SetAlignment(StringAlignmentCenter);
        centreFmt.SetLineAlignment(StringAlignmentCenter);
        g.DrawString(label, -1, fonts.small.get(), rb, &centreFmt, enabled ? &textOn : &textOff);
    }

    void drawSlider(Gdiplus::Graphics& g, const RECT& r, double fraction, int i, float alpha, bool accented, bool centred = false) {
        using namespace Gdiplus;
        const auto& c = ctl[i];
        const float hot = c.hover.v;
        const float f = static_cast<float>(std::clamp(fraction, 0.0, 1.0));
        const float cy = (r.top + r.bottom) * 0.5f;
        const float padX = dp(7);
        const float x0 = r.left + padX;
        const float x1 = std::max(x0 + 1.0f, r.right - padX);
        const float trackH = dp(3.0f + 2.0f * hot);
        const float knobD = dp(10.0f + 5.0f * hot - 1.5f * c.press.v);

        GraphicsPath bg;
        glass::addRoundedRect(bg, RectF(x0, cy - trackH * 0.5f, x1 - x0, trackH), trackH * 0.5f);
        const SolidBrush bgBrush(Color(glass::alphaByte(0.22f * alpha), 255, 255, 255));
        g.FillPath(&bgBrush, &bg);

        const float fillW = (x1 - x0) * f;
        const float fillFrom = centred ? x0 + (x1 - x0) * std::min(f, 0.5f) : x0;
        const float fillLen = centred ? (x1 - x0) * std::fabs(f - 0.5f) : fillW;
        if (centred) {
            const SolidBrush tick(Color(glass::alphaByte(0.35f * alpha), 255, 255, 255));
            const float mid = (x0 + x1) * 0.5f;
            g.FillRectangle(&tick, mid - dp(0.75f), cy - dp(5.0f), dp(1.5f), dp(10.0f));
        }
        if (fillLen > 0.5f) {
            GraphicsPath fill;
            glass::addRoundedRect(fill, RectF(fillFrom, cy - trackH * 0.5f, std::max(fillLen, trackH), trackH), trackH * 0.5f);
            const Color fc = accented ? accentColor(alpha) : ink(alpha);
            const SolidBrush fillBrush(fc);
            g.FillPath(&fillBrush, &fill);
        }
        const float kx = x0 + fillW;
        const SolidBrush shadow(Color(glass::alphaByte(0.28f * alpha), 0, 0, 0));
        g.FillEllipse(&shadow, kx - knobD * 0.5f - dp(0.6f), cy - knobD * 0.5f + dp(0.8f), knobD + dp(1.2f), knobD + dp(1.2f));
        const SolidBrush knob(ink(alpha));
        g.FillEllipse(&knob, kx - knobD * 0.5f, cy - knobD * 0.5f, knobD, knobD);
    }

    // A small rounded label used for tooltips and the scrub-time bubble.
    void drawBubble(Gdiplus::Graphics& g, const wchar_t* text, float centerX, float bottomY, float alpha) {
        using namespace Gdiplus;
        if (alpha < 0.01f) return;
        StringFormat fmt;
        fmt.SetFormatFlags(StringFormatFlagsNoWrap | StringFormatFlagsMeasureTrailingSpaces);
        fmt.SetAlignment(StringAlignmentCenter);
        fmt.SetLineAlignment(StringAlignmentCenter);
        RectF text_bounds;
        g.MeasureString(text, -1, fonts.tip.get(), PointF(0, 0), &fmt, &text_bounds);
        const float padX = dp(10.0f);
        const float w = text_bounds.Width + padX * 2.0f;
        const float h = dp(26.0f);
        float x = std::clamp(centerX - w * 0.5f, dp(8.0f), std::max(dp(8.0f), static_cast<float>(width) - w - dp(8.0f)));
        const float rise = (1.0f - alpha) * dp(4.0f);
        const RectF box(x, bottomY - h + rise, w, h);
        glass::GlassStyle style;
        style.fill = 0.96f;
        style.shadow = 0.8f;
        style.opacity = alpha;
        glass::paintGlass(g, box, dp(7.0f), dpiScale(), style);
        const SolidBrush brush(ink(alpha));
        g.DrawString(text, -1, fonts.tip.get(), box, &fmt, &brush);
    }

    // In-player Up Next row: Fluent translucent glass card with poster cards and Close button.
    void paintUpNext(Gdiplus::Graphics& g) {
        using namespace Gdiplus;
        const float open = upNextOpen.v;
        if (open <= 0.004f || upNextVisibleCount <= 0 || upNextPanelRect.right <= upNextPanelRect.left) return;
        const float e = glass::smoothstep(open);
        const float slideY = reduceMotion ? 0.0f : (1.0f - glass::easeOutCubic(open)) * dp(28.0f);

        const float scrimH = std::min<float>(static_cast<float>(height),
            static_cast<float>(upNextPanelRect.bottom - upNextPanelRect.top) + sp(140.0f));
        glass::paintScrim(g, RectF(0, height - scrimH, static_cast<float>(width), scrimH), 0.78f * e, true);

        const auto saved = g.Save();
        g.TranslateTransform(0.0f, slideY);

        const RectF panelBox = glass::toRectF(upNextPanelRect);
        glass::GlassStyle panelStyle;
        panelStyle.fill = 0.95f;
        panelStyle.shadow = 1.0f;
        panelStyle.opacity = e;
        glass::paintGlass(g, panelBox, dp(14.0f), dpiScale(), panelStyle);

        const SolidBrush textMain(ink(e));
        const SolidBrush textSec(ink(e, 168));
        const SolidBrush textMut(ink(e, 128));
        StringFormat leftFmt;
        leftFmt.SetFormatFlags(StringFormatFlagsNoWrap);
        leftFmt.SetTrimming(StringTrimmingEllipsisCharacter);
        leftFmt.SetLineAlignment(StringAlignmentCenter);
        StringFormat centreFmt;
        centreFmt.SetFormatFlags(StringFormatFlagsNoWrap);
        centreFmt.SetTrimming(StringTrimmingEllipsisCharacter);
        centreFmt.SetAlignment(StringAlignmentCenter);
        centreFmt.SetLineAlignment(StringAlignmentCenter);

        const float padU = sp(14.0f);
        const float hdrH = sp(30.0f);
        const float hdrRight = (upNextCancelAutoRect.right > upNextCancelAutoRect.left ? upNextCancelAutoRect.left : upNextCloseRect.left) - sp(10.0f);
        const RectF hdrRect(panelBox.X + padU, panelBox.Y + padU, std::max(dp(80.0f), hdrRight - (panelBox.X + padU)), hdrH);
        std::wstring headerText = L"Up Next";
        if (upNextAutoplay && upNextAutoplayTotal > 0.0) {
            const int secs = std::max(1, static_cast<int>(std::ceil(upNextAutoplayLeft)));
            wchar_t buf[64]{};
            std::swprintf(buf, std::size(buf), L"Up Next  \x00B7  Playing in %ds", secs);
            headerText = buf;
        } else if (!upNextEnded) {
            headerText = L"Up Next  \x00B7  Esc to hide";
        }
        g.DrawString(headerText.c_str(), -1, fonts.heading.get(), hdrRect, &leftFmt, &textMain);

        // Optional Cancel autoplay button (EOF next-episode countdown only).
        if (upNextAutoplay && upNextCancelAutoRect.right > upNextCancelAutoRect.left) {
            const RectF cb = glass::toRectF(upNextCancelAutoRect);
            const auto& c = ctl[iUpNextCancelAuto];
            GraphicsPath path;
            glass::addRoundedRect(path, cb, cb.Height * 0.5f);
            const SolidBrush fill(Color(glass::alphaByte((0.08f + 0.08f * c.hover.v + 0.06f * c.press.v) * e), 255, 255, 255));
            const Pen rim(Color(glass::alphaByte((0.14f + 0.10f * c.hover.v) * e), 255, 255, 255), dp(1.0f));
            g.FillPath(&fill, &path);
            g.DrawPath(&rim, &path);
            g.DrawString(L"Cancel", -1, fonts.small.get(), cb, &centreFmt, &textSec);
        }

        // Close button: stops credits/EOF and marks the movie watched.
        if (upNextCloseRect.right > upNextCloseRect.left) {
            const RectF cb = glass::toRectF(upNextCloseRect);
            const auto& c = ctl[iUpNextClose];
            GraphicsPath path;
            glass::addRoundedRect(path, cb, cb.Height * 0.5f);
            const SolidBrush fill(Color(glass::alphaByte((0.09f + 0.09f * c.hover.v + 0.06f * c.press.v) * e), 255, 255, 255));
            const Pen rim(Color(glass::alphaByte((0.16f + 0.12f * c.hover.v) * e), 255, 255, 255), dp(1.0f));
            g.FillPath(&fill, &path);
            g.DrawPath(&rim, &path);
            // Small x icon + "Close" label.
            const float ix = cb.X + sp(14.0f);
            const float iy = cb.Y + cb.Height * 0.5f;
            const float io = sp(3.6f);
            Pen xpen(ink(0.92f * e), dp(1.5f));
            xpen.SetStartCap(LineCapRound);
            xpen.SetEndCap(LineCapRound);
            g.DrawLine(&xpen, ix - io, iy - io, ix + io, iy + io);
            g.DrawLine(&xpen, ix - io, iy + io, ix + io, iy - io);
            const RectF lbl(cb.X + sp(20.0f), cb.Y, cb.Width - sp(24.0f), cb.Height);
            g.DrawString(L"Close", -1, fonts.small.get(), lbl, &centreFmt, &textMain);
        }

        // Cards row.
        const float cardPad = sp(6.0f);
        const float textH = sp(42.0f);
        for (int i = 0; i < upNextVisibleCount && i < static_cast<int>(upNextCards.size()); ++i) {
            const auto& card = upNextCards[i];
            const RectF box = glass::toRectF(upNextCardRects[i]);
            const bool active = (i == upNextSelected) || (i == upNextHoveredCard);
            const bool isPressed = pressed == ControlId::UpNextCardBase && upNextHoveredCard == i;

            GraphicsPath cardPath;
            glass::addRoundedRect(cardPath, box, dp(10.0f));
            const float bgAlpha = isPressed ? 0.18f : active ? 0.12f : 0.03f;
            const SolidBrush cardFill(Color(glass::alphaByte(bgAlpha * e), 255, 255, 255));
            g.FillPath(&cardFill, &cardPath);
            if (active || card.isEpisode) {
                const float rimAlpha = active ? 0.34f : 0.14f;
                const Pen cardRim(Color(glass::alphaByte(rimAlpha * e), 255, 255, 255), dp(1.0f));
                g.DrawPath(&cardRim, &cardPath);
            }

            const RectF posterBox(box.X + cardPad, box.Y + cardPad, box.Width - cardPad * 2.0f,
                std::max(dp(40.0f), box.Height - cardPad * 2.0f - sp(8.0f) - textH));
            GraphicsPath posterClip;
            glass::addRoundedRect(posterClip, posterBox, dp(7.0f));
            {
                const auto pSave = g.Save();
                g.SetClip(&posterClip, CombineModeIntersect);
                const SolidBrush phFill(Color(glass::alphaByte(0.96f * e), 14, 14, 14));
                g.FillRectangle(&phFill, posterBox);

                if (card.poster && card.poster->GetWidth() > 0 && card.poster->GetHeight() > 0) {
                    const float imgW = static_cast<float>(card.poster->GetWidth());
                    const float imgH = static_cast<float>(card.poster->GetHeight());
                    const float boxAspect = posterBox.Width / std::max(1.0f, posterBox.Height);
                    const float imgAspect = imgW / imgH;
                    float srcX = 0.0f, srcY = 0.0f, srcW = imgW, srcH = imgH;
                    if (imgAspect > boxAspect) {
                        srcW = imgH * boxAspect;
                        srcX = (imgW - srcW) * 0.5f;
                    } else {
                        srcH = imgW / boxAspect;
                        srcY = (imgH - srcH) * 0.5f;
                    }
                    g.SetInterpolationMode(InterpolationModeHighQualityBicubic);
                    ImageAttributes attrs;
                    if (e < 0.995f) {
                        ColorMatrix cm = {{{1,0,0,0,0}, {0,1,0,0,0}, {0,0,1,0,0}, {0,0,0,e,0}, {0,0,0,0,1}}};
                        attrs.SetColorMatrix(&cm);
                    }
                    g.DrawImage(card.poster.get(), posterBox, srcX, srcY, srcW, srcH, UnitPixel, &attrs);
                } else {
                    // Subtle neutral film icon placeholder when no poster bytes are available.
                    const float cx = posterBox.X + posterBox.Width * 0.5f;
                    const float cy = posterBox.Y + posterBox.Height * 0.5f;
                    const float fw = sp(22.0f), fh = sp(16.0f);
                    Pen fpen(ink(0.32f * e), dp(1.4f));
                    GraphicsPath fp;
                    glass::addRoundedRect(fp, RectF(cx - fw * 0.5f, cy - fh * 0.5f, fw, fh), dp(3.0f));
                    g.DrawPath(&fpen, &fp);
                }

                // Subtle top-left badge on the Next Episode lead card.
                if (card.isEpisode) {
                    const RectF badge(posterBox.X + sp(6.0f), posterBox.Y + sp(6.0f), sp(44.0f), sp(18.0f));
                    GraphicsPath bp;
                    glass::addRoundedRect(bp, badge, badge.Height * 0.5f);
                    const SolidBrush bFill(Color(glass::alphaByte(0.76f * e), 14, 14, 16));
                    const Pen bRim(Color(glass::alphaByte(0.24f * e), 255, 255, 255), dp(1.0f));
                    g.FillPath(&bFill, &bp);
                    g.DrawPath(&bRim, &bp);
                    const Font badgeFont(L"Segoe UI", sp(9.5f), FontStyleBold, UnitPixel);
                    g.DrawString(L"NEXT", -1, &badgeFont, badge, &centreFmt, &textMain);
                }

                // Soft play indicator on the selected/hovered card.
                if (active) {
                    const float d = sp(34.0f);
                    const float cx = posterBox.X + posterBox.Width * 0.5f;
                    const float cy = posterBox.Y + posterBox.Height * 0.5f;
                    const SolidBrush circle(Color(glass::alphaByte(0.68f * e), 14, 14, 16));
                    const Pen circleRim(Color(glass::alphaByte(0.28f * e), 255, 255, 255), dp(1.0f));
                    g.FillEllipse(&circle, cx - d * 0.5f, cy - d * 0.5f, d, d);
                    g.DrawEllipse(&circleRim, cx - d * 0.5f, cy - d * 0.5f, d, d);
                    const float triS = sp(6.5f);
                    const PointF tri[3] = {
                        PointF(cx - triS * 0.45f, cy - triS * 0.85f),
                        PointF(cx + triS * 0.95f, cy),
                        PointF(cx - triS * 0.45f, cy + triS * 0.85f),
                    };
                    g.FillPolygon(&textMain, tri, 3);
                }

                // EOF next-episode autoplay countdown bar along the bottom of card 0's poster.
                if (i == 0 && upNextAutoplay && upNextAutoplayTotal > 0.0) {
                    const float frac = static_cast<float>(std::clamp(1.0 - (upNextAutoplayLeft / upNextAutoplayTotal), 0.0, 1.0));
                    const float barH = dp(3.5f);
                    const RectF track(posterBox.X, posterBox.GetBottom() - barH, posterBox.Width, barH);
                    const SolidBrush trackBg(Color(glass::alphaByte(0.35f * e), 255, 255, 255));
                    g.FillRectangle(&trackBg, track);
                    const SolidBrush trackFg(ink(0.96f * e));
                    g.FillRectangle(&trackFg, RectF(track.X, track.Y, track.Width * frac, track.Height));
                }
                g.Restore(pSave);
            }

            const float textTop = posterBox.GetBottom() + sp(7.0f);
            const RectF titleBox(box.X + cardPad, textTop, box.Width - cardPad * 2.0f, sp(19.0f));
            const RectF subBox(box.X + cardPad, textTop + sp(19.0f), box.Width - cardPad * 2.0f, sp(17.0f));
            g.DrawString(card.title.c_str(), -1, active ? fonts.itemBold.get() : fonts.item.get(), titleBox, &leftFmt, &textMain);
            g.DrawString(card.subtitle.c_str(), -1, fonts.small.get(), subBox, &leftFmt, active ? &textSec : &textMut);
        }

        if (tipAnim.v > 0.01f && tipLabel == ControlId::UpNextCloseBtn && upNextCloseRect.right > upNextCloseRect.left) {
            drawBubble(g, tipText(tipLabel), (upNextCloseRect.left + upNextCloseRect.right) * 0.5f,
                static_cast<float>(upNextCloseRect.top) - dp(6.0f), tipAnim.v * e);
        }

        g.Restore(saved);
    }

    // Skip Intro / Skip Credits / Up Next (or a notice): a glass pill above the title row.
    void paintSkip(Gdiplus::Graphics& g) {
        using namespace Gdiplus;
        if (skipKind.empty() || skipRect.right <= skipRect.left) return;
        const RectF box = glass::toRectF(skipRect);
        glass::GlassStyle style;
        style.fill = 0.92f;
        style.shadow = 0.8f;
        style.lift = skipKind == "notice" ? 0.0f : 0.10f * ctl[iSkip].hover.v + 0.07f * ctl[iSkip].press.v;
        glass::paintGlass(g, box, box.Height * 0.5f, dpiScale(), style);
        StringFormat fmt;
        fmt.SetFormatFlags(StringFormatFlagsNoWrap);
        fmt.SetTrimming(StringTrimmingEllipsisCharacter);
        fmt.SetAlignment(StringAlignmentCenter);
        fmt.SetLineAlignment(StringAlignmentCenter);
        const SolidBrush brush(ink(1.0f));
        g.DrawString(skipLabel.c_str(), -1, fonts.item.get(), box, &fmt, &brush);
    }

    void paintContent(Gdiplus::Graphics& g) {
        using namespace Gdiplus;
        ensureFonts();
        if (upNextVisible) {
            paintUpNext(g);
            return;
        }

        // No control surface: the controls sit straight on a deep bottom scrim whose
        // edge eases to zero so no line shows across the picture.
        const float bottomH = std::min<float>(static_cast<float>(height), sp(fullscreen ? 230.0f : 190.0f));
        glass::paintScrim(g, RectF(0, height - bottomH, static_cast<float>(width), bottomH), 0.84f, true);
        // Text gets a soft drop shadow so it stays legible over bright frames.
        const SolidBrush textShadow(Color(glass::alphaByte(0.55f), 0, 0, 0));
        const auto shadowedText = [&](const std::wstring& text, Font* font, RectF box, const StringFormat* fmt, const Brush* brush) {
            RectF shadowBox = box;
            shadowBox.Offset(0.0f, dp(1.0f));
            g.DrawString(text.c_str(), -1, font, shadowBox, fmt, &textShadow);
            g.DrawString(text.c_str(), -1, font, box, fmt, brush);
        };
        if (fullscreen) {
            const SolidBrush titleBrush(ink(1.0f));
            // Typographic layout drops GDI+'s per-font side padding, so the title, elapsed time and
            // speaker glyph all start on the same column.
            StringFormat leftFmt(StringFormat::GenericTypographic());
            leftFmt.SetFormatFlags(leftFmt.GetFormatFlags() | StringFormatFlagsNoWrap);
            leftFmt.SetTrimming(StringTrimmingEllipsisCharacter);
            leftFmt.SetLineAlignment(StringAlignmentCenter);
            shadowedText(title, fonts.title.get(), glass::toRectF(titleRect), &leftFmt, &titleBrush);
        }

        // Bottom row: elapsed, seek line, remaining.
        {
            const SolidBrush timeBrush(ink(0.88f, 228));
            StringFormat leftFmt(StringFormat::GenericTypographic());
            leftFmt.SetFormatFlags(leftFmt.GetFormatFlags() | StringFormatFlagsNoWrap);
            leftFmt.SetLineAlignment(StringAlignmentCenter);
            StringFormat rightFmt(StringFormat::GenericTypographic());
            rightFmt.SetFormatFlags(rightFmt.GetFormatFlags() | StringFormatFlagsNoWrap);
            rightFmt.SetAlignment(StringAlignmentFar);
            rightFmt.SetLineAlignment(StringAlignmentCenter);
            const std::wstring elapsed = loaded ? formatClock(position) : L"0:00";
            const std::wstring remaining = (loaded && duration > 0) ? formatClock(std::max(0.0, duration - position), true) : L"--:--";
            shadowedText(elapsed, fonts.time.get(), glass::toRectF(elapsedRect), &leftFmt, &timeBrush);
            shadowedText(remaining, fonts.time.get(), glass::toRectF(remainingRect), &rightFmt, &timeBrush);
            const double seekFrac = (loaded && duration > 0) ? (position / duration) : 0.0;
            drawSlider(g, seekSliderRect, seekFrac, iSeek, 1.0f, true);
        }

        // Row above the seek line: volume and track tools (transport sits in the picture).
        drawButtonPlate(g, muteRect, iMute, true);
        drawSpeakerIcon(g, muteRect, ctl[iMute].press.v);
        const double volFrac = muted ? 0.0 : (1.0 - std::sqrt(1.0 - std::clamp(volume / 100.0, 0.0, 1.0)));
        drawSlider(g, volSliderRect, volFrac, iVol, 1.0f, false);

        // Loading: in reduced motion everything fades in place; otherwise the skip buttons slide in.
        const float converge = reduceMotion ? loadT : transportConverge();
        const float spinner = reduceMotion ? loadT : glass::smoothstep(std::clamp((loadT - 0.45f) / 0.55f, 0.0f, 1.0f));
        inkFade = 1.0f - std::clamp(converge, 0.0f, 1.0f);
        const float playCx = (playRect.left + playRect.right) * 0.5f;
        // Plain icons on the picture: no plate, just a soft drop shadow so they read over bright
        // frames. Hovering brightens them a touch; pressing scales them down.
        // The glyphs were drawn for the small bottom-row buttons; the centre ones are larger.
        // Skip buttons a step smaller than play/pause.
        constexpr float playScale = 1.6f;
        constexpr float skipScale = 1.3f;
        const auto plainIcon = [&](const RECT& r, float iconScale, const auto& draw) {
            const float base = inkFade;
            const auto scaled = g.Save();
            const float icx = (r.left + r.right) * 0.5f;
            const float icy = (r.top + r.bottom) * 0.5f;
            g.TranslateTransform(icx, icy);
            g.ScaleTransform(iconScale, iconScale);
            g.TranslateTransform(-icx, -icy);
            const auto state = g.Save();
            g.TranslateTransform(0.0f, dp(1.5f));
            inkShadow = true;
            draw();
            inkShadow = false;
            g.Restore(state);
            draw();
            g.Restore(scaled);
            inkFade = base;
        };
        const auto drawSkip = [&](const RECT& r, int i, bool forward) {
            if (inkFade <= 0.004f) return;
            const auto state = g.Save();
            if (!reduceMotion) g.TranslateTransform((playCx - (r.left + r.right) * 0.5f) * converge, 0.0f);
            const float fade = inkFade;
            inkFade = fade * (0.86f + 0.14f * ctl[i].hover.v);
            plainIcon(r, skipScale, [&] { drawSkipIcon(g, r, forward, ctl[i].press.v); });
            inkFade = fade;
            g.Restore(state);
        };
        // The HUD is a per-pixel-alpha layered window: Windows passes clicks through fully
        // transparent pixels whatever WM_NCHITTEST says. A 1-alpha disc (invisible) behind each
        // centre button makes its whole circle clickable instead of just the glyph's ink.
        if (!loading) {
            const auto hitState = g.Save();
            g.SetSmoothingMode(SmoothingModeNone);
            const SolidBrush hitFill(Color(1, 0, 0, 0));
            for (const RECT* r : {&backRect, &playRect, &forwardRect}) {
                g.FillEllipse(&hitFill, static_cast<INT>(r->left), static_cast<INT>(r->top),
                    static_cast<INT>(r->right - r->left), static_cast<INT>(r->bottom - r->top));
            }
            g.Restore(hitState);
        }
        drawSkip(backRect, iBack, false);
        if (inkFade > 0.004f) {
            const float fade = inkFade;
            inkFade = fade * (0.86f + 0.14f * ctl[iPlay].hover.v);
            plainIcon(playRect, playScale, [&] { drawPlayPauseIcon(g, playRect, ctl[iPlay].press.v); });
            inkFade = fade;
        }
        drawSkip(forwardRect, iFwd, true);
        inkFade = 1.0f;
        drawLoadingSpinner(g, playRect, spinner);

        drawButtonPlate(g, audioBtnRect, iAudio, true);
        drawAudioIcon(g, audioBtnRect, ctl[iAudio].press.v);
        drawActiveDot(g, audioBtnRect, iAudio);
        drawButtonPlate(g, subBtnRect, iSub, true);
        drawSubtitlesIcon(g, subBtnRect, ctl[iSub].press.v);
        drawActiveDot(g, subBtnRect, iSub);
        if (picBtnRect.right > picBtnRect.left) {
            drawButtonPlate(g, picBtnRect, iPic, true);
            drawPictureIcon(g, picBtnRect, ctl[iPic].press.v);
            drawActiveDot(g, picBtnRect, iPic);
        }
        drawButtonPlate(g, infoBtnRect, iInfo, true);
        drawInfoIcon(g, infoBtnRect, ctl[iInfo].press.v);
        drawActiveDot(g, infoBtnRect, iInfo);
        drawButtonPlate(g, fsBtnRect, iFull, true);
        drawFullscreenIcon(g, fsBtnRect, ctl[iFull].press.v);
        paintSkip(g);

        // Scrub-time bubble above the pointer while hovering or dragging the timeline.
        if (loaded && duration > 0 && ctl[iSeek].hover.v > 0.02f) {
            const float x0 = seekSliderRect.left + dp(7.0f);
            const float x1 = std::max(x0 + 1.0f, static_cast<float>(seekSliderRect.right) - dp(7.0f));
            const double f = activeDrag == ControlId::SeekSlider
                ? std::clamp((position / duration), 0.0, 1.0)
                : std::clamp((mouseX - x0) / static_cast<double>(x1 - x0), 0.0, 1.0);
            const std::wstring label = formatClock(f * duration);
            drawBubble(g, label.c_str(), static_cast<float>(x0 + (x1 - x0) * f), static_cast<float>(seekSliderRect.top) - dp(4.0f), ctl[iSeek].hover.v);
        }
        if (tipAnim.v > 0.01f && tipLabel != ControlId::None) {
            const int i = idxOf(tipLabel);
            if (i >= 0) {
                const RECT r = ctlRect(i);
                drawBubble(g, tipText(tipLabel), (r.left + r.right) * 0.5f, static_cast<float>(r.top) - dp(6.0f), tipAnim.v);
            }
        }

        paintPopup(g);
        if (upNextOpen.v > 0.004f) paintUpNext(g);
    }

    void paintPopup(Gdiplus::Graphics& g) {
        if (shown == PopupKind::None || popupOpen.v <= 0.004f) return;
        using namespace Gdiplus;
        const float open = popupOpen.v;
        const float e = glass::smoothstep(open);
        const float scale = reduceMotion ? 1.0f : 0.94f + 0.06f * glass::easeOutCubic(open);
        const RectF card = curCard;
        const float pivotX = (shown == PopupKind::Subtitles || shown == PopupKind::SubtitleSettings)
            ? (subBtnRect.left + subBtnRect.right) * 0.5f
            : shown == PopupKind::Audio ? (audioBtnRect.left + audioBtnRect.right) * 0.5f
            : shown == PopupKind::Picture ? (picBtnRect.left + picBtnRect.right) * 0.5f
            : (infoBtnRect.left + infoBtnRect.right) * 0.5f;
        const float pivotY = card.GetBottom() + dp(12.0f);
        const auto saved = g.Save();
        g.TranslateTransform(pivotX, pivotY);
        g.ScaleTransform(scale, scale);
        g.TranslateTransform(-pivotX, -pivotY);

        // Popups share the app's menu look: opaque near-black, hairline edge, near-square corners.
        glass::GlassStyle style;
        style.fill = 0.97f;
        style.solid = true;
        style.shadow = 0.8f;
        style.opacity = e;
        glass::paintGlass(g, card, dp(3.0f), dpiScale(), style);

        // Content is laid out against the target rectangle and follows the animated card.
        const float dx = card.X - static_cast<float>(popupRect.left);
        const float dy = card.Y - static_cast<float>(popupRect.top);
        GraphicsPath clipPath;
        glass::addRoundedRect(clipPath, card, dp(3.0f));
        g.SetClip(&clipPath, CombineModeIntersect);
        g.TranslateTransform(dx, dy);

        const float ca = e * contentFade.v;
        const SolidBrush textMain(ink(ca));
        const SolidBrush textSec(ink(ca, 168));
        const SolidBrush textMut(ink(ca, 128));
        StringFormat leftFmt;
        leftFmt.SetFormatFlags(StringFormatFlagsNoWrap);
        leftFmt.SetTrimming(StringTrimmingEllipsisCharacter);
        leftFmt.SetLineAlignment(StringAlignmentCenter);
        StringFormat rightFmt;
        rightFmt.SetFormatFlags(StringFormatFlagsNoWrap);
        rightFmt.SetTrimming(StringTrimmingEllipsisCharacter);
        rightFmt.SetAlignment(StringAlignmentFar);
        rightFmt.SetLineAlignment(StringAlignmentCenter);
        const float pad = dp(12.0f);
        const RectF box = glass::toRectF(popupRect);

        if (shown == PopupKind::Audio || shown == PopupKind::Subtitles) {
            const bool isSub = shown == PopupKind::Subtitles;
            // Section label in monospace, lined up with the track names past the check column.
            g.DrawString(isSub ? L"Subtitles" : L"Audio", -1, fonts.mono.get(),
                RectF(box.X + dp(34.0f), box.Y + pad, box.Width - dp(34.0f) - pad, dp(26.0f)), &leftFmt, &textMut);
            if (isSub) drawTextButton(g, subSettingsBtnRect, L"Settings", iSubSettings, true, ca, textSec, textMut);

            const auto list = visibleTracks(isSub);
            const std::string& selectedId = isSub ? currentSid : currentAid;
            const float rowH = dp(32.0f);
            const RectF listBox = glass::toRectF(popupListRect);
            const auto listSave = g.Save();
            g.SetClip(listBox, CombineModeIntersect);
            // One highlight that glides between rows instead of each row snapping on and off.
            if (hlAlpha.v > 0.01f) {
                GraphicsPath hp;
                glass::addRoundedRect(hp, RectF(listBox.X, listBox.Y + hlY - scrollCur, listBox.Width, rowH), dp(2.0f));
                const SolidBrush hb(Color(glass::alphaByte(hlAlpha.v * ca), 28, 28, 28));
                g.FillPath(&hb, &hp);
            }
            for (size_t i = 0; i < list.size(); ++i) {
                const float ry = listBox.Y + static_cast<float>(i) * rowH - scrollCur;
                if (ry + rowH < listBox.Y || ry > listBox.GetBottom()) continue;
                const bool isSel = list[i].id == selectedId;
                const bool isToggle = list[i].id == "lumex-language-toggle";
                if (isSel) {
                    // The chosen track gets a check in the left column instead of a filled row.
                    const float cx = listBox.X + dp(15.0f);
                    const float cy = ry + rowH * 0.5f;
                    Pen check(ink(ca), dp(1.8f));
                    check.SetLineJoin(LineJoinRound);
                    check.SetStartCap(LineCapRound);
                    check.SetEndCap(LineCapRound);
                    const PointF pts[3] = {
                        PointF(cx - dp(5.0f), cy + dp(0.3f)),
                        PointF(cx - dp(1.6f), cy + dp(3.6f)),
                        PointF(cx + dp(5.0f), cy - dp(3.4f)),
                    };
                    g.DrawLines(&check, pts, 3);
                }
                if (renameEdit && list[i].id == renameId) {
                    GraphicsPath field;
                    glass::addRoundedRect(field, RectF(listBox.X + dp(26.0f), ry + dp(2.0f), listBox.Width - dp(32.0f), rowH - dp(4.0f)), dp(2.0f));
                    const SolidBrush fill(Color(glass::alphaByte(ca), GetRValue(kRenameFill), GetGValue(kRenameFill), GetBValue(kRenameFill)));
                    g.FillPath(&fill, &field);
                    continue;
                }
                g.DrawString(list[i].label.c_str(), -1, fonts.item.get(),
                    RectF(listBox.X + dp(30.0f), ry, listBox.Width - dp(40.0f), rowH), &leftFmt,
                    isSel ? &textMain : (isToggle ? &textMut : &textSec));
            }
            g.Restore(listSave);

            if (popupMaxScroll > 0) {
                const float trackH = listBox.Height;
                const float thumbH = std::max(dp(24.0f), trackH * trackH / (trackH + popupMaxScroll));
                const float thumbY = listBox.Y + (trackH - thumbH) * (scrollCur / static_cast<float>(popupMaxScroll));
                GraphicsPath thumb;
                glass::addRoundedRect(thumb, RectF(listBox.GetRight() - dp(6.0f), thumbY, dp(3.0f), thumbH), dp(1.5f));
                const SolidBrush tb(Color(glass::alphaByte(0.28f * ca), 255, 255, 255));
                g.FillPath(&tb, &thumb);
            }

        } else if (shown == PopupKind::SubtitleSettings) {
            g.DrawString(L"Subtitle settings", -1, fonts.heading.get(),
                RectF(box.X + pad + dp(4.0f), box.Y + pad, box.Width - pad * 2, dp(26.0f)), &leftFmt, &textMain);
            drawTextButton(g, subBackBtnRect, L"Back", iSubBack, true, ca, textSec, textMut);
            wchar_t sizeBuf[16]{};
            std::swprintf(sizeBuf, std::size(sizeBuf), L"%.0f%%", subScale * 100.0);
            const float sy = subSizeSliderRect.top - dp(20.0f);
            g.DrawString(L"Size", -1, fonts.small.get(),
                RectF(box.X + pad + dp(4.0f), sy, box.Width * 0.6f, dp(18.0f)), &leftFmt, &textSec);
            g.DrawString(sizeBuf, -1, fonts.small.get(),
                RectF(box.X + pad, sy, box.Width - pad * 2 - dp(4.0f), dp(18.0f)), &rightFmt, &textMut);
            drawSlider(g, subSizeSliderRect, (subScale - kSubScaleMin) / (kSubScaleMax - kSubScaleMin), iSubSize, ca, true);

            g.DrawString(L"Text color", -1, fonts.small.get(),
                RectF(box.X + pad + dp(4.0f), static_cast<float>(subWhiteRect.top), box.Width * 0.5f,
                    static_cast<float>(subWhiteRect.bottom - subWhiteRect.top)), &leftFmt, &textSec);
            {
                // One rounded track; the chosen half carries a subtle neutral active fill.
                const RectF track(static_cast<float>(subWhiteRect.left), static_cast<float>(subWhiteRect.top),
                    static_cast<float>(subYellowRect.right - subWhiteRect.left), static_cast<float>(subWhiteRect.bottom - subWhiteRect.top));
                GraphicsPath tp;
                glass::addRoundedRect(tp, track, dp(7.0f));
                const SolidBrush trackBrush(Color(glass::alphaByte(0.05f * ca), 255, 255, 255));
                const Pen trackRim(Color(glass::alphaByte(0.08f * ca), 255, 255, 255), dp(1.0f));
                g.FillPath(&trackBrush, &tp);
                g.DrawPath(&trackRim, &tp);
                StringFormat centreFmt;
                centreFmt.SetFormatFlags(StringFormatFlagsNoWrap);
                centreFmt.SetAlignment(StringAlignmentCenter);
                centreFmt.SetLineAlignment(StringAlignmentCenter);
                const RECT* segs[2] = {&subWhiteRect, &subYellowRect};
                const wchar_t* names[2] = {L"White", L"Yellow"};
                const int idx[2] = {iSubWhite, iSubYellow};
                for (int i = 0; i < 2; ++i) {
                    const bool on = (i == 1) == subYellow;
                    RectF seg = glass::toRectF(*segs[i]);
                    seg.Inflate(-dp(2.0f), -dp(2.0f));
                    const float hot = ctl[idx[i]].hover.v;
                    const float plateA = on ? 0.14f : 0.06f * hot;
                    if (plateA > 0.005f) {
                        GraphicsPath sp;
                        glass::addRoundedRect(sp, seg, dp(5.5f));
                        const SolidBrush plate(Color(glass::alphaByte(plateA * ca), 255, 255, 255));
                        g.FillPath(&plate, &sp);
                    }
                    g.DrawString(names[i], -1, fonts.small.get(), seg, &centreFmt, on ? &textMain : &textSec);
                }
            }

            g.DrawString(L"Dark background", -1, fonts.small.get(),
                RectF(box.X + pad + dp(4.0f), static_cast<float>(subBoxRect.top), box.Width * 0.6f,
                    static_cast<float>(subBoxRect.bottom - subBoxRect.top)), &leftFmt, &textSec);
            {
                // A switch: neutral --accent track with --on-accent dark knob when on.
                const RectF sw = glass::toRectF(subBoxRect);
                GraphicsPath sp;
                glass::addRoundedRect(sp, sw, sw.Height * 0.5f);
                const float hot = ctl[iSubBox].hover.v;
                const Color trackColor = subBackground
                    ? accentColor(ca)
                    : Color(glass::alphaByte((0.16f + 0.06f * hot) * ca), 255, 255, 255);
                const SolidBrush trackBrush(trackColor);
                g.FillPath(&trackBrush, &sp);
                if (!subBackground) {
                    const Pen trackRim(Color(glass::alphaByte(0.10f * ca), 255, 255, 255), dp(1.0f));
                    g.DrawPath(&trackRim, &sp);
                }
                const float knobD = sw.Height - dp(4.0f);
                const float kx = subBackground ? sw.GetRight() - dp(2.0f) - knobD : sw.X + dp(2.0f);
                const SolidBrush knob(subBackground ? Color(glass::alphaByte(ca), 17, 17, 17) : ink(ca));
                g.FillEllipse(&knob, kx, sw.Y + dp(2.0f), knobD, knobD);
            }

            const Pen div(Color(glass::alphaByte(0.075f * ca), 255, 255, 255), dp(1.0f));
            const float dyDiv = subBoxRect.bottom + dp(10.0f);
            g.DrawLine(&div, box.X + pad, dyDiv, box.GetRight() - pad, dyDiv);
            wchar_t posBuf[32]{};
            const double raised = kSubPosMax - subPosition;
            if (raised < 0.5) std::swprintf(posBuf, std::size(posBuf), L"Bottom");
            else std::swprintf(posBuf, std::size(posBuf), L"%.0f%% up", raised);
            const float py = subPosSliderRect.top - dp(20.0f);
            g.DrawString(L"Position", -1, fonts.small.get(),
                RectF(box.X + pad + dp(4.0f), py, box.Width * 0.7f, dp(18.0f)), &leftFmt, &textSec);
            g.DrawString(posBuf, -1, fonts.small.get(),
                RectF(box.X + pad, py, box.Width - pad * 2 - dp(4.0f), dp(18.0f)), &rightFmt, &textMut);
            drawSlider(g, subPosSliderRect, raised / (kSubPosMax - kSubPosMin), iSubPos, ca, true);
            wchar_t brightBuf[32]{};
            std::swprintf(brightBuf, std::size(brightBuf), L"%.0f nits", subBrightness);
            const float by = subBrightSliderRect.top - dp(20.0f);
            g.DrawString(subtitleHdr ? L"HDR brightness" : L"HDR brightness (SDR)", -1, fonts.small.get(),
                RectF(box.X + pad + dp(4.0f), by, box.Width * 0.7f, dp(18.0f)), &leftFmt, &textSec);
            g.DrawString(brightBuf, -1, fonts.small.get(),
                RectF(box.X + pad, by, box.Width - pad * 2 - dp(4.0f), dp(18.0f)), &rightFmt, &textMut);
            drawSlider(g, subBrightSliderRect, (subBrightness - 80.0) / 920.0, iSubBright,
                subtitleHdr ? ca : ca * 0.55f, true);
        } else if (shown == PopupKind::Picture) {
            g.DrawString(L"Picture", -1, fonts.heading.get(),
                RectF(box.X + pad + dp(4.0f), box.Y + pad, box.Width - pad * 2, dp(26.0f)), &leftFmt, &textMain);
            bool adjusted = false;
            for (int v : picture) adjusted = adjusted || v != 0;
            {
                // Reset is a text button; it dims while the picture is unchanged.
                const RectF rb = glass::toRectF(picResetRect);
                const float hot = adjusted ? ctl[iPicReset].hover.v : 0.0f;
                if (hot > 0.01f) {
                    GraphicsPath rp;
                    glass::addRoundedRect(rp, rb, dp(7.0f));
                    const SolidBrush plate(Color(glass::alphaByte((0.10f * hot + 0.06f * ctl[iPicReset].press.v) * ca), 255, 255, 255));
                    g.FillPath(&plate, &rp);
                }
                StringFormat centreFmt;
                centreFmt.SetFormatFlags(StringFormatFlagsNoWrap);
                centreFmt.SetAlignment(StringAlignmentCenter);
                centreFmt.SetLineAlignment(StringAlignmentCenter);
                g.DrawString(L"Reset", -1, fonts.small.get(), rb, &centreFmt, adjusted ? &textSec : &textMut);
            }
            static constexpr const wchar_t* labels[kPictureCount] = {L"Brightness", L"Contrast", L"Gamma", L"Saturation"};
            for (int i = 0; i < kPictureCount; ++i) {
                const RECT& sr = picSliderRect[i];
                const float ly = sr.top - dp(20.0f);
                wchar_t valueBuf[16]{};
                std::swprintf(valueBuf, std::size(valueBuf), picture[i] > 0 ? L"+%d" : L"%d", picture[i]);
                g.DrawString(labels[i], -1, fonts.small.get(),
                    RectF(box.X + pad + dp(4.0f), ly, box.Width * 0.6f, dp(18.0f)), &leftFmt, &textSec);
                g.DrawString(valueBuf, -1, fonts.small.get(),
                    RectF(box.X + pad, ly, box.Width - pad * 2 - dp(4.0f), dp(18.0f)), &rightFmt,
                    picture[i] != 0 ? &textMain : &textMut);
                const double f = (std::clamp(picture[i], -kPictureLimit, kPictureLimit) + kPictureLimit) / (2.0 * kPictureLimit);
                drawSlider(g, sr, f, iPicSlider0 + i, ca, true, true);
            }
        } else if (shown == PopupKind::Info) {
            glass::paintInfoRows(g, box, dpiScale(), inspectorRows, remoteInfo, inkTone(243), inkTone(168), ca);
        }
        g.Restore(saved);
    }

    void render() {
        using namespace Gdiplus;
        if (!surface.ready()) return;
        RECT region{0, 0, width, height};
        if (!allDirty && hasDirty) region = dirty;
        region.left = std::max<LONG>(0, region.left);
        region.top = std::max<LONG>(0, region.top);
        region.right = std::min<LONG>(width, region.right);
        region.bottom = std::min<LONG>(height, region.bottom);
        if (region.right <= region.left || region.bottom <= region.top) return;
        Bitmap bitmap(width, height, width * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(surface.bits()));
        Graphics g(&bitmap);
        g.SetClip(Rect(region.left, region.top, region.right - region.left, region.bottom - region.top));
        g.SetCompositingMode(CompositingModeSourceCopy);
        // While a popup is open a 1-alpha backdrop lets clicks outside the card dismiss it.
        const SolidBrush clear(popup != PopupKind::None ? Color(1, 0, 0, 0) : Color(0, 0, 0, 0));
        g.FillRectangle(&clear, static_cast<int>(region.left), static_cast<int>(region.top), static_cast<int>(region.right - region.left), static_cast<int>(region.bottom - region.top));
        g.SetCompositingMode(CompositingModeSourceOver);
        g.SetSmoothingMode(SmoothingModeAntiAlias);
        g.SetPixelOffsetMode(PixelOffsetModeHalf);
        g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
        paintContent(g);
        lastRegion = region;
    }
    RECT lastRegion{};

    // Paints pending changes and pushes the current opacity to DWM. A pure fade only updates the
    // layered window's constant alpha, so it costs no repaint.
    void flush() {
        if (!window || !surface.ready()) return;
        const bool pending = allDirty || hasDirty;
        const BYTE alpha = glass::alphaByte(glass::smoothstep(hudT));
        if (pending && IsWindowVisible(window)) {
            const ULONGLONG renderStart = GetTickCount64();
            render();
            lastRenderMs = GetTickCount64() - renderStart;
            const RECT* rect = allDirty ? nullptr : &lastRegion;
            const ULONGLONG presentStart = GetTickCount64();
            surface.present(window, rect, alpha, true);
            lastPresentMs = GetTickCount64() - presentStart;
            allDirty = false;
            hasDirty = false;
            presentedAlpha = alpha;
            return;
        }
        if (!IsWindowVisible(window)) {
            if (pending) {
                const ULONGLONG renderStart = GetTickCount64();
                render();
                lastRenderMs = GetTickCount64() - renderStart;
                const ULONGLONG presentStart = GetTickCount64();
                surface.present(window, nullptr, alpha, true);
                lastPresentMs = GetTickCount64() - presentStart;
                allDirty = false;
                hasDirty = false;
                presentedAlpha = alpha;
            }
            return;
        }
        if (alpha != presentedAlpha) {
            surface.present(window, nullptr, alpha, false);
            presentedAlpha = alpha;
        }
    }
    BYTE presentedAlpha = 255;
public:
    // Diagnostics: the last visible repaint's GDI+ render and layered-window present times.
    ULONGLONG lastRenderMs = 0, lastPresentMs = 0, lastShowMs = 0;
    // Paints the controls into their hidden surface once, so fonts and glyphs are ready before
    // they first appear. Returns the time it took.
    ULONGLONG warmPaint() {
        if (!window || !surface.ready() || IsWindowVisible(window)) return 0;
        const ULONGLONG start = GetTickCount64();
        allDirty = true;
        render();
        return GetTickCount64() - start;
    }
private:

    // --- input -----------------------------------------------------------------------------
    double sliderFractionAt(const RECT& r, int x) const {
        const float padX = dp(7);
        const float x0 = r.left + padX;
        const float x1 = std::max(x0 + 1.0f, r.right - padX);
        return std::clamp((x - x0) / static_cast<double>(x1 - x0), 0.0, 1.0);
    }

    // The centre transport buttons take clicks on a full circle around the glyph, not just its ink.
    static bool inDisc(const RECT& r, POINT pt) {
        const double rx = (r.right - r.left) * 0.5;
        const double dx = pt.x - (r.left + rx);
        const double dy = pt.y - (r.top + r.bottom) * 0.5;
        return rx > 0 && dx * dx + dy * dy <= rx * rx;
    }

    ControlId hitTestControl(POINT pt, int* outTrackIdx = nullptr, int* outCardIdx = nullptr) const {
        if (outTrackIdx) *outTrackIdx = -1;
        if (outCardIdx) *outCardIdx = -1;
        if (popup != PopupKind::None && PtInRect(&popupRect, pt)) {
            if (popup == PopupKind::Subtitles) {
                if (PtInRect(&subSettingsBtnRect, pt)) return ControlId::PopupSubSettingsBtn;
            }
            if (popup == PopupKind::SubtitleSettings) {
                if (PtInRect(&subBackBtnRect, pt)) return ControlId::PopupSubSettingsBack;
                RECT sizeHit = subSizeSliderRect;
                InflateRect(&sizeHit, 0, ip(4));
                if (PtInRect(&sizeHit, pt)) return ControlId::PopupSubSizeSlider;
                if (PtInRect(&subBrightSliderRect, pt)) return ControlId::PopupSubBrightSlider;
                if (PtInRect(&subPosSliderRect, pt)) return ControlId::PopupSubPosSlider;
                if (PtInRect(&subWhiteRect, pt)) return ControlId::PopupSubWhite;
                if (PtInRect(&subYellowRect, pt)) return ControlId::PopupSubYellow;
                RECT boxHit = subBoxRect;
                InflateRect(&boxHit, ip(4), ip(4));
                if (PtInRect(&boxHit, pt)) return ControlId::PopupSubBackground;
            }
            if (popup == PopupKind::Picture) {
                if (PtInRect(&picResetRect, pt)) return ControlId::PopupPicReset;
                for (int i = 0; i < kPictureCount; ++i) {
                    RECT hit = picSliderRect[i];
                    InflateRect(&hit, 0, ip(4));
                    if (PtInRect(&hit, pt)) return picSliderId(i);
                }
            }
            if ((popup == PopupKind::Audio || popup == PopupKind::Subtitles) && PtInRect(&popupListRect, pt)) {
                const int rowH = ip(32);
                const int idx = (pt.y - popupListRect.top + static_cast<int>(std::lround(scrollCur))) / std::max(1, rowH);
                const auto list = visibleTracks(popup == PopupKind::Subtitles);
                if (idx >= 0 && idx < static_cast<int>(list.size())) {
                    if (outTrackIdx) *outTrackIdx = idx;
                    return ControlId::PopupTrackBase;
                }
            }
            return ControlId::None;
        }
        if (upNextVisible) {
            if (PtInRect(&upNextCloseRect, pt)) return ControlId::UpNextCloseBtn;
            if (upNextAutoplay && PtInRect(&upNextCancelAutoRect, pt)) return ControlId::UpNextCancelAutoBtn;
            for (int i = 0; i < upNextVisibleCount; ++i) {
                if (PtInRect(&upNextCardRects[i], pt)) {
                    if (outCardIdx) *outCardIdx = i;
                    return ControlId::UpNextCardBase;
                }
            }
            return ControlId::None;
        }
        if (fade() <= 0.05f) return ControlId::None;
        if (skipActionable() && PtInRect(&skipRect, pt)) return ControlId::SkipBtn;
        if (!loading && inDisc(playRect, pt)) return ControlId::PlayPause;
        if (!loading && inDisc(backRect, pt)) return ControlId::Back10;
        if (!loading && inDisc(forwardRect, pt)) return ControlId::Forward10;
        if (PtInRect(&muteRect, pt)) return ControlId::Mute;
        RECT volHit = volSliderRect;
        InflateRect(&volHit, 0, ip(6));
        if (PtInRect(&volHit, pt)) return ControlId::VolumeSlider;
        RECT seekHit = seekSliderRect;
        InflateRect(&seekHit, 0, ip(4));
        if (PtInRect(&seekHit, pt)) return ControlId::SeekSlider;
        if (PtInRect(&audioBtnRect, pt)) return ControlId::AudioBtn;
        if (PtInRect(&subBtnRect, pt)) return ControlId::SubBtn;
        if (PtInRect(&picBtnRect, pt)) return ControlId::PictureBtn;
        if (PtInRect(&infoBtnRect, pt)) return ControlId::InfoBtn;
        if (PtInRect(&fsBtnRect, pt)) return ControlId::FullscreenBtn;
        return ControlId::None;
    }

    void applyDrag(int x, bool commit = false) {
        mouseX = x;
        if (activeDrag == ControlId::SeekSlider && loaded && duration > 0) {
            const double f = sliderFractionAt(seekSliderRect, x);
            position = f * duration;
            // Preview the scrubber and time bubble during drags; commit the seek on mouse-up so
            // dragging across a cloud stream does not fire a burst of cancelled range requests.
            if (commit && callbacks.onSeekAbsolute) callbacks.onSeekAbsolute(position);
            invalidate(seekRow);
            invalidate(ctlRect(iSeek), dp(6.0f));
        } else if (activeDrag == ControlId::VolumeSlider) {
            const double f = sliderFractionAt(volSliderRect, x);
            volume = f * (2.0 - f) * 100.0;
            muted = false;
            if (callbacks.onVolume) callbacks.onVolume(volume);
            invalidate(volumeCluster);
        } else if (activeDrag == ControlId::PopupSubBrightSlider) {
            const double f = sliderFractionAt(subBrightSliderRect, x);
            subBrightness = std::round(80.0 + f * 920.0);
            if (callbacks.onSubBrightness) callbacks.onSubBrightness(subBrightness);
            invalidatePopup();
        } else if (activeDrag == ControlId::PopupSubSizeSlider) {
            const double f = sliderFractionAt(subSizeSliderRect, x);
            setSubScaleValue(kSubScaleMin + std::round(f * (kSubScaleMax - kSubScaleMin) * 20.0) / 20.0);
        } else if (activeDrag == ControlId::PopupSubPosSlider) {
            const double f = sliderFractionAt(subPosSliderRect, x);
            setSubPositionValue(std::round(kSubPosMax - f * (kSubPosMax - kSubPosMin)));
        } else if (const int pi = picSliderIndex(activeDrag); pi >= 0) {
            const double f = sliderFractionAt(picSliderRect[pi], x);
            setPictureValue(pi, static_cast<int>(std::lround(f * 2.0 * kPictureLimit)) - kPictureLimit);
        }
        wake();
    }

    void setSubScaleValue(double scale) {
        const double next = std::clamp(scale, kSubScaleMin, kSubScaleMax);
        if (std::fabs(next - subScale) < 0.001) return;
        subScale = next;
        if (callbacks.onSubScale) callbacks.onSubScale(subScale);
        invalidatePopup();
    }

    void setSubStyleValue(bool yellow, bool background) {
        if (yellow == subYellow && background == subBackground) return;
        subYellow = yellow;
        subBackground = background;
        if (callbacks.onSubStyle) callbacks.onSubStyle(subYellow, subBackground);
        invalidatePopup();
    }

    void setSubPositionValue(double pos) {
        const double next = std::clamp(pos, kSubPosMin, kSubPosMax);
        if (next == subPosition) return;
        subPosition = next;
        if (callbacks.onSubPosition) callbacks.onSubPosition(subPosition);
        invalidatePopup();
    }

    void setPictureValue(int index, int value) {
        // Snap to neutral near the middle so zero is easy to find by dragging.
        if (std::abs(value) <= 1) value = 0;
        if (picture[index] == value) return;
        picture[index] = value;
        if (callbacks.onPicture) callbacks.onPicture(kPictureProps[index], value);
        invalidatePopup();
    }

    static LRESULT CALLBACK windowProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
        if (msg == WM_NCCREATE) {
            const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lParam);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
        }
        auto* hud = reinterpret_cast<PlayerHud*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (!hud) return DefWindowProcW(hwnd, msg, wParam, lParam);

        switch (msg) {
        case WM_NCHITTEST: {
            if (SendMessageW(hud->owner, WM_NCHITTEST, wParam, lParam) != HTCLIENT) return HTTRANSPARENT;
            POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            ScreenToClient(hwnd, &pt);
            if (hud->popup != PopupKind::None) return HTCLIENT;
            if (hud->upNextVisible && PtInRect(&hud->upNextPanelRect, pt)) return HTCLIENT;
            if (hud->hitTestControl(pt) != ControlId::None) return HTCLIENT;
            if (hud->fade() > 0.05f && PtInRect(&hud->barRect, pt)) return HTCLIENT;
            return HTTRANSPARENT;
        }
        case WM_MOUSEMOVE: {
            TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
            TrackMouseEvent(&tme);
            const POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            const int previousX = hud->mouseX;
            hud->mouseX = pt.x;
            if (hud->activeDrag != ControlId::None) {
                hud->applyDrag(pt.x);
                return 0;
            }
            // Only ask for a frame when the move changes something on screen; a pointer gliding over
            // the bar or a button it already hovers would otherwise run the frame driver flat out.
            bool changed = false;
            int trackIdx = -1;
            int cardIdx = -1;
            const auto hit = hud->hitTestControl(pt, &trackIdx, &cardIdx);
            // The scrub bubble follows the pointer's x.
            if (hit == ControlId::SeekSlider && pt.x != previousX) {
                hud->invalidate(hud->ctlRect(iSeek), hud->dp(6.0f));
                changed = true;
            }
            if (hud->upNextVisible) {
                const bool moved = hud->upNextLastMouse.x >= 0 && (pt.x != hud->upNextLastMouse.x || pt.y != hud->upNextLastMouse.y);
                hud->upNextLastMouse = pt;
                if (moved && cardIdx >= 0) {
                    if (hud->upNextAutoplay) {
                        // The countdown text and bar go away with the autoplay.
                        hud->upNextAutoplay = false;
                        hud->invalidate(hud->upNextPanelRect, hud->dp(8.0f));
                        changed = true;
                    }
                    if (hud->upNextSelected != cardIdx) {
                        hud->upNextSelected = cardIdx;
                        hud->invalidate(hud->upNextPanelRect, hud->dp(8.0f));
                        changed = true;
                    }
                }
                if (cardIdx != hud->upNextHoveredCard) {
                    hud->upNextHoveredCard = cardIdx;
                    hud->invalidate(hud->upNextPanelRect, hud->dp(8.0f));
                    changed = true;
                }
            }
            if (hit != hud->hovered || trackIdx != hud->hoveredTrackIdx) {
                hud->hovered = hit;
                hud->hoveredTrackIdx = trackIdx;
                changed = true;
            }
            if (changed) hud->wake();
            return 0;
        }
        case WM_MOUSELEAVE:
            if (hud->activeDrag == ControlId::None) {
                hud->hovered = ControlId::None;
                hud->hoveredTrackIdx = -1;
                if (hud->upNextHoveredCard != -1) {
                    hud->upNextHoveredCard = -1;
                    hud->invalidate(hud->upNextPanelRect, hud->dp(8.0f));
                }
                hud->wake();
            }
            return 0;
        case WM_MOUSEWHEEL: {
            const int delta = GET_WHEEL_DELTA_WPARAM(wParam);
            if (hud->popup == PopupKind::Audio || hud->popup == PopupKind::Subtitles) {
                hud->finishRename(true);
                hud->popupScroll = std::clamp(hud->popupScroll - delta / 2, 0, hud->popupMaxScroll);
                hud->wake();
                return 0;
            }
            POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            ScreenToClient(hwnd, &pt);
            if (hud->popup == PopupKind::None && (PtInRect(&hud->muteRect, pt) || PtInRect(&hud->volSliderRect, pt))) {
                const double next = std::clamp(hud->volume + (delta > 0 ? 5.0 : -5.0), 0.0, 100.0);
                hud->volume = next;
                hud->muted = false;
                if (hud->callbacks.onVolume) hud->callbacks.onVolume(next);
                hud->invalidate(hud->volumeCluster);
                hud->wake();
                return 0;
            }
            break;
        }
        case WM_LBUTTONDOWN:
        case WM_LBUTTONDBLCLK: {
            if (hud->callbacks.onActivity) hud->callbacks.onActivity();
            // Clicking away from the name being typed saves it and does nothing else.
            if (hud->isRenaming()) {
                hud->finishRename(true);
                return 0;
            }
            const POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            int trackIdx = -1;
            int cardIdx = -1;
            const auto hit = hud->hitTestControl(pt, &trackIdx, &cardIdx);
            if (hud->popup != PopupKind::None && !PtInRect(&hud->popupRect, pt) &&
                hit != ControlId::AudioBtn && hit != ControlId::SubBtn && hit != ControlId::InfoBtn &&
                hit != ControlId::PictureBtn) {
                hud->closePopup();
                return 0;
            }
            // Double-clicking a picture slider returns it to neutral.
            if (msg == WM_LBUTTONDBLCLK && picSliderIndex(hit) >= 0) {
                hud->setPictureValue(picSliderIndex(hit), 0);
                hud->wake();
                return 0;
            }
            // Double-clicking the subtitle position slider returns subtitles to the bottom.
            if (msg == WM_LBUTTONDBLCLK && hit == ControlId::PopupSubPosSlider) {
                hud->setSubPositionValue(kSubPosMax);
                hud->wake();
                return 0;
            }
            // Double-clicking the size slider returns subtitles to 100%.
            if (msg == WM_LBUTTONDBLCLK && hit == ControlId::PopupSubSizeSlider) {
                hud->setSubScaleValue(1.0);
                hud->wake();
                return 0;
            }
            if (hit == ControlId::SeekSlider || hit == ControlId::VolumeSlider ||
                hit == ControlId::PopupSubBrightSlider || hit == ControlId::PopupSubPosSlider ||
                hit == ControlId::PopupSubSizeSlider ||
                picSliderIndex(hit) >= 0) {
                hud->activeDrag = hit;
                SetCapture(hwnd);
                hud->applyDrag(pt.x);
                return 0;
            }
            if (hit != ControlId::None) {
                hud->pressed = hit;
                hud->hoveredTrackIdx = trackIdx;
                if (hit == ControlId::UpNextCardBase && cardIdx >= 0) {
                    hud->upNextHoveredCard = cardIdx;
                    hud->upNextSelected = cardIdx;
                    hud->upNextAutoplay = false;
                    hud->invalidate(hud->upNextPanelRect, hud->dp(8.0f));
                }
                SetCapture(hwnd);
                hud->wake();
                return 0;
            }
            return 0;
        }
        case WM_LBUTTONUP: {
            const POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            // ReleaseCapture sends WM_CAPTURECHANGED synchronously, which clears the press and
            // drag state. Read both first or no button ever fires.
            const auto draggedControl = hud->activeDrag;
            const auto wasPressed = hud->pressed;
            const int pressedCard = hud->upNextHoveredCard;
            if (GetCapture() == hwnd) ReleaseCapture();
            hud->activeDrag = ControlId::None;
            hud->pressed = ControlId::None;
            if (draggedControl != ControlId::None) {
                hud->activeDrag = draggedControl;
                hud->applyDrag(pt.x, true);
                hud->activeDrag = ControlId::None;
                hud->wake();
                return 0;
            }
            int trackIdx = -1;
            int cardIdx = -1;
            const auto hit = hud->hitTestControl(pt, &trackIdx, &cardIdx);
            if (wasPressed != ControlId::None && wasPressed == hit) {
                switch (hit) {
                case ControlId::PlayPause: if (hud->callbacks.onPlayPause) hud->callbacks.onPlayPause(); break;
                case ControlId::Back10: if (hud->callbacks.onSeekRelative) hud->callbacks.onSeekRelative(-10.0); break;
                case ControlId::Forward10: if (hud->callbacks.onSeekRelative) hud->callbacks.onSeekRelative(10.0); break;
                case ControlId::Mute: if (hud->callbacks.onMuteToggle) hud->callbacks.onMuteToggle(); break;
                case ControlId::FullscreenBtn: if (hud->callbacks.onFullscreenToggle) hud->callbacks.onFullscreenToggle(); break;
                case ControlId::SkipBtn: if (hud->callbacks.onSkip) hud->callbacks.onSkip(); break;
                case ControlId::UpNextCloseBtn: if (hud->callbacks.onUpNextClose) hud->callbacks.onUpNextClose(); break;
                case ControlId::UpNextCancelAutoBtn: hud->cancelUpNextAutoplay(); break;
                case ControlId::UpNextCardBase:
                    if (cardIdx >= 0 && cardIdx == pressedCard && cardIdx < static_cast<int>(hud->upNextCards.size())) {
                        hud->upNextSelected = cardIdx;
                        hud->activateSelectedUpNext();
                    }
                    break;
                case ControlId::AudioBtn: hud->togglePopup(PopupKind::Audio); break;
                case ControlId::SubBtn:
                    if (hud->popup == PopupKind::SubtitleSettings) hud->closePopup();
                    else hud->togglePopup(PopupKind::Subtitles);
                    break;
                case ControlId::PopupSubSettingsBtn: hud->togglePopup(PopupKind::SubtitleSettings); break;
                case ControlId::PopupSubSettingsBack: hud->togglePopup(PopupKind::Subtitles); break;
                case ControlId::PopupSubWhite: hud->setSubStyleValue(false, hud->subBackground); break;
                case ControlId::PopupSubYellow: hud->setSubStyleValue(true, hud->subBackground); break;
                case ControlId::PopupSubBackground: hud->setSubStyleValue(hud->subYellow, !hud->subBackground); break;
                case ControlId::PictureBtn: hud->togglePopup(PopupKind::Picture); break;
                case ControlId::PopupPicReset:
                    for (int i = 0; i < kPictureCount; ++i) hud->setPictureValue(i, 0);
                    break;
                case ControlId::InfoBtn: hud->togglePopup(PopupKind::Info); break;
                case ControlId::PopupTrackBase: {
                    const bool isSub = hud->popup == PopupKind::Subtitles;
                    const auto list = hud->visibleTracks(isSub);
                    if (trackIdx >= 0 && trackIdx < static_cast<int>(list.size())) {
                        const std::string chosen = list[trackIdx].id;
                        if (chosen == "lumex-language-toggle") {
                            bool& showAll = isSub ? hud->showAllSubs : hud->showAllAudio;
                            showAll = !showAll;
                            hud->popupScroll = 0;
                            hud->hoveredTrackIdx = -1;
                            hud->contentFade.v = 0.35f;
                            hud->contentFade.t = 1.0f;
                            hud->computeGeometry();
                            hud->invalidatePopup();
                            break;
                        }
                        if (isSub && hud->callbacks.onSelectSubtitle) hud->callbacks.onSelectSubtitle(chosen);
                        else if (!isSub && hud->callbacks.onSelectAudio) hud->callbacks.onSelectAudio(chosen);
                    }
                    hud->closePopup();
                    break;
                }
                default: break;
                }
            }
            hud->wake();
            return 0;
        }
        case WM_RBUTTONUP: {
            hud->finishRename(true);
            int trackIdx = -1;
            const POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            if (hud->hitTestControl(pt, &trackIdx) == ControlId::PopupTrackBase) hud->beginRename(trackIdx);
            return 0;
        }
        case kRenameLostFocus:
            if (hud->renameEdit && reinterpret_cast<HWND>(wParam) == hud->renameEdit) hud->finishRename(true);
            return 0;
        case WM_CAPTURECHANGED:
            hud->activeDrag = ControlId::None;
            hud->pressed = ControlId::None;
            hud->wake();
            return 0;
        case WM_SETTINGCHANGE:
        case WM_DWMCOLORIZATIONCOLORCHANGED:
            hud->refreshAccent();
            hud->invalidateAll();
            hud->wake();
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
};
