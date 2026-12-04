#pragma once

#include <gdiplus.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <functional>
#include <string>
#include <vector>

struct TrackItem {
    std::string id;
    std::string type; // "audio" or "sub"
    std::wstring label;
    std::wstring tooltip;
    bool isDefault = false;
    std::string language;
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

inline bool preferredTrackLanguage(const std::string& raw) {
    std::string lang = hudLower(raw);
    lang = lang.substr(0, lang.find_first_of("-_"));
    return lang.empty() || lang == "und" || lang == "mul" || lang == "zxx" ||
        lang == "en" || lang == "eng" || lang == "english" ||
        lang == "sv" || lang == "swe" || lang == "swedish";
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

class PlayerHud {
public:
    enum class PopupKind { None, Audio, Subtitles, Info };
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
        PopupTrackBase = 100,
        PopupSubSizeSlider = 500,
        PopupSubBrightSlider = 501,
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
        std::function<void(double)> onSubScale;
        std::function<void(double)> onSubBrightness;
        std::function<void()> onActivity;
    };

    struct InspectorEntry {
        const wchar_t* label = nullptr;
        bool isSection = false;
        std::wstring value;
    };

    Callbacks callbacks;

    ~PlayerHud() {
        releaseSurface();
    }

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
        return window != nullptr;
    }

    HWND hwnd() const { return window; }
    bool isPopupOpen() const { return popup != PopupKind::None; }
    PopupKind activePopup() const { return popup; }
    bool isDragging() const { return activeDrag != ControlId::None; }

    bool containsPoint(POINT screenPt) const {
        if (!window || !IsWindowVisible(window)) return false;
        POINT pt = screenPt;
        ScreenToClient(window, &pt);
        if (popup != PopupKind::None && PtInRect(&popupRect, pt)) return true;
        if (hudAlpha <= 0.01f) return false;
        return PtInRect(&transportHitRect, pt) || PtInRect(&volumeHitRect, pt) || PtInRect(&bottomHitRect, pt);
    }

    void layout(bool isFullscreen, bool isResizing) {
        if (!window) return;
        fullscreen = isFullscreen;
        resizing = isResizing;
        RECT area{};
        GetClientRect(owner, &area);
        dpi = std::max<UINT>(96, GetDpiForWindow(owner));
        width = area.right;
        height = area.bottom;
        if (width <= 0 || height <= 0) return;
        SetWindowPos(window, HWND_TOP, 0, 0, width, height, SWP_NOACTIVATE);
        computeGeometry();
        if (resizing) {
            ShowWindow(window, SW_HIDE);
            return;
        }
        if (hudAlpha > 0.01f || popup != PopupKind::None) {
            ShowWindow(window, SW_SHOWNOACTIVATE);
            repaint();
        }
    }

    void setReduceMotion(bool reduced) { reduceMotion = reduced; }
    void setHdrActive(bool hdr) {
        if (hdrActive == hdr) return;
        hdrActive = hdr;
        dirty = true;
    }
    void setTitle(const std::wstring& value) {
        if (title == value) return;
        title = value;
        dirty = true;
    }
    void setPaused(bool value) {
        if (paused == value) return;
        paused = value;
        dirty = true;
    }
    void setLoaded(bool value) {
        if (loaded == value) return;
        loaded = value;
        spriteFrame = -1;
        dirty = true;
    }
    void setSpritePath(const std::wstring& path) { spritePath = path; }
    void setTime(double pos, double dur) {
        const int oldSec = static_cast<int>(position);
        const int newSec = static_cast<int>(pos);
        const int oldDur = static_cast<int>(duration);
        const int newDur = static_cast<int>(dur);
        const int trackW = std::max(1, static_cast<int>(seekSliderRect.right - seekSliderRect.left));
        const int oldPx = duration > 0 ? static_cast<int>((position / duration) * trackW) : 0;
        const int newPx = dur > 0 ? static_cast<int>((pos / dur) * trackW) : 0;
        position = pos;
        duration = dur;
        if (oldSec != newSec || oldDur != newDur || oldPx != newPx) {
            dirty = true;
        }
    }
    void setVolume(double vol, bool isMuted) {
        if (activeDrag != ControlId::VolumeSlider) volume = std::clamp(vol, 0.0, 100.0);
        muted = isMuted;
        dirty = true;
    }
    void setSubtitleSettings(double scaleVal, double brightNits) {
        if (activeDrag != ControlId::PopupSubSizeSlider) subScale = std::clamp(scaleVal, 0.5, 2.0);
        if (activeDrag != ControlId::PopupSubBrightSlider) subBrightness = std::clamp(brightNits, 80.0, 1000.0);
        dirty = true;
    }
    void setTracks(std::vector<TrackItem> audio, std::vector<TrackItem> subs,
                   const std::string& curAid, const std::string& curSid) {
        audioTracks = std::move(audio);
        subTracks = std::move(subs);
        currentAid = curAid.empty() ? "no" : curAid;
        currentSid = curSid.empty() ? "no" : curSid;
        dirty = true;
    }
    void setInspectorRows(std::vector<InspectorEntry> rows) {
        inspectorRows = std::move(rows);
        if (popup == PopupKind::Info) dirty = true;
    }

    void setHudTargetVisible(bool visible) {
        if (hudTargetVisible == visible) return;
        hudTargetVisible = visible;
        if (!visible && popup == PopupKind::None) {
            hovered = ControlId::None;
        }
        if (reduceMotion) {
            hudAlpha = visible ? 1.0f : 0.0f;
            dirty = true;
            syncVisibility();
        } else {
            if (visible && window && !resizing && !IsWindowVisible(window)) {
                ShowWindow(window, SW_SHOWNOACTIVATE);
            }
        }
    }

    void closePopup() {
        if (popup == PopupKind::None) return;
        popup = PopupKind::None;
        popupScroll = 0;
        popupAlpha = 0.0f;
        dirty = true;
        syncVisibility();
        repaint();
    }

    void togglePopup(PopupKind kind) {
        if (popup == kind) {
            closePopup();
            return;
        }
        popup = kind;
        popupScroll = 0;
        popupAlpha = reduceMotion ? 1.0f : 0.01f;
        hudTargetVisible = true;
        if (hudAlpha < 1.0f) hudAlpha = 1.0f;
        computeGeometry();
        if (window && !resizing) ShowWindow(window, SW_SHOWNOACTIVATE);
        dirty = true;
        repaint();
    }

    void tick(float dtSeconds) {
        if (resizing || !window) return;
        bool changed = false;
        const float targetHud = (hudTargetVisible || popup != PopupKind::None) ? 1.0f : 0.0f;
        if (std::fabs(hudAlpha - targetHud) > 0.005f) {
            if (reduceMotion) {
                hudAlpha = targetHud;
            } else {
                const float speed = targetHud > hudAlpha ? (1.0f / 0.15f) : (1.0f / 0.25f);
                if (targetHud > hudAlpha) hudAlpha = std::min(1.0f, hudAlpha + dtSeconds * speed);
                else hudAlpha = std::max(0.0f, hudAlpha - dtSeconds * speed);
            }
            changed = true;
        }
        const float targetPop = popup != PopupKind::None ? 1.0f : 0.0f;
        if (std::fabs(popupAlpha - targetPop) > 0.005f) {
            if (reduceMotion) popupAlpha = targetPop;
            else popupAlpha = std::min(1.0f, popupAlpha + dtSeconds / 0.16f);
            changed = true;
        }
        if (changed || dirty) {
            dirty = false;
            syncVisibility();
            if (IsWindowVisible(window)) repaint();
        }
    }

private:
    static constexpr int spriteWidth = 480;
    static constexpr int spriteHeight = 270;
    static constexpr int spriteCount = 200;
    std::filesystem::path spritePath;
    int previewX = 0;
    mutable int spriteFrame = -1;
    mutable std::vector<BYTE> spritePixels;

    void paintSeekPreview(Gdiplus::Graphics& graphics) const {
        if (!loaded || duration <= 0 || popup != PopupKind::None ||
            (hovered != ControlId::SeekSlider && activeDrag != ControlId::SeekSlider)) return;
        const auto fraction = sliderFractionAt(seekSliderRect, previewX);
        const int frame = std::min(spriteCount - 1, static_cast<int>(fraction * spriteCount));
        if (spriteFrame != frame) {
            std::ifstream input(spritePath, std::ios::binary | std::ios::ate);
            constexpr auto frameBytes = spriteWidth * spriteHeight * 4;
            spritePixels.clear();
            if (input && input.tellg() == frameBytes * spriteCount) {
                spritePixels.resize(frameBytes);
                input.seekg(frame * frameBytes);
                if (!input.read(reinterpret_cast<char*>(spritePixels.data()), frameBytes)) spritePixels.clear();
            }
            spriteFrame = frame;
        }
        if (spritePixels.empty()) return;
        const int topSpace = seekSliderRect.top - isp(8);
        const int previewWidth = std::min({isp(192), width, topSpace * 16 / 9});
        if (previewWidth < 16) return;
        const int previewHeight = previewWidth * 9 / 16;
        const int left = std::clamp(previewX - previewWidth / 2, 0, width - previewWidth);
        Gdiplus::Bitmap image(spriteWidth, spriteHeight, spriteWidth * 4,
            PixelFormat32bppARGB, spritePixels.data());
        graphics.DrawImage(&image, left, topSpace - previewHeight, previewWidth, previewHeight);
    }
    HWND owner = nullptr;
    HWND window = nullptr;
    UINT dpi = 96;
    int width = 0;
    int height = 0;
    bool fullscreen = false;
    bool resizing = false;
    bool reduceMotion = false;
    bool hdrActive = false;
    bool loaded = false;
    bool paused = false;
    bool muted = false;
    double position = 0;
    double duration = 0;
    double volume = 100;
    double subScale = 1.0;
    double subBrightness = 200.0;
    std::wstring title = L"Lumex";
    std::vector<TrackItem> audioTracks;
    std::vector<TrackItem> subTracks;
    bool showAllAudio = false;
    bool showAllSubs = false;

    std::vector<TrackItem> visibleTracks(bool subtitles) const {
        const auto& source = subtitles ? subTracks : audioTracks;
        const bool showAll = subtitles ? showAllSubs : showAllAudio;
        std::vector<TrackItem> result;
        bool hasHidden = false;
        for (const auto& track : source) {
            const bool preferred = track.id == "no" || preferredTrackLanguage(track.language);
            hasHidden = hasHidden || !preferred;
            if (showAll || preferred) result.push_back(track);
        }
        if (hasHidden) result.push_back({"lumex-language-toggle", "", showAll ? L"Show English / Swedish" : L"Show all tracks", L"", false, ""});
        return result;
    }

    std::string currentAid = "no";
    std::string currentSid = "no";
    std::vector<InspectorEntry> inspectorRows;

    bool hudTargetVisible = false;
    float hudAlpha = 0.0f;
    float popupAlpha = 0.0f;
    PopupKind popup = PopupKind::None;
    int popupScroll = 0;
    int popupMaxScroll = 0;
    bool dirty = false;

    ControlId hovered = ControlId::None;
    ControlId pressed = ControlId::None;
    ControlId activeDrag = ControlId::None;
    int hoveredTrackIdx = -1;

    float uiScale = 1.0f;
    RECT backRect{}, playRect{}, forwardRect{}, transportHitRect{};
    RECT volSliderRect{}, muteRect{}, volumeHitRect{};
    RECT titleRect{}, audioBtnRect{}, subBtnRect{}, infoBtnRect{}, fsBtnRect{};
    RECT elapsedRect{}, seekSliderRect{}, remainingRect{}, bottomHitRect{};
    RECT popupRect{}, popupListRect{}, subSizeSliderRect{}, subBrightSliderRect{};

    float dp(float v) const { return v * (dpi / 96.0f); }
    int ip(float v) const { return static_cast<int>(std::lround(dp(v))); }
    float sp(float v) const { return dp(v * uiScale); }
    int isp(float v) const { return static_cast<int>(std::lround(sp(v))); }

    // Slightly soften white intensity in HDR mode so HUD doesn't sear on HDR displays.
    BYTE inkTone(BYTE sdrValue) const {
        return hdrActive ? static_cast<BYTE>(sdrValue * 88 / 100) : sdrValue;
    }

    void syncVisibility() {
        if (!window) return;
        const bool shouldShow = !resizing && (hudAlpha > 0.01f || popup != PopupKind::None);
        const bool isVis = IsWindowVisible(window) != FALSE;
        if (shouldShow && !isVis) ShowWindow(window, SW_SHOWNOACTIVATE);
        else if (!shouldShow && isVis) ShowWindow(window, SW_HIDE);
    }

    void computeGeometry() {
        const float dipW = width * 96.0f / dpi;
        const float dipH = height * 96.0f / dpi;
        uiScale = std::clamp(std::min(dipW / 1600.0f, dipH / 900.0f), 0.75f, 1.25f);
        const int inset = isp(16);

        // Center transport (macOS proportions, no pill containers)
        const int playSize = isp(68);
        const int skipSize = isp(48);
        const int gap = isp(32);
        const int totalTransW = skipSize * 2 + playSize + gap * 2;
        const int tx = (width - totalTransW) / 2;
        const int cy = height / 2;
        backRect = {tx, cy - skipSize / 2, tx + skipSize, cy + skipSize / 2};
        playRect = {backRect.right + gap, cy - playSize / 2, backRect.right + gap + playSize, cy + playSize / 2};
        forwardRect = {playRect.right + gap, cy - skipSize / 2, playRect.right + gap + skipSize, cy + skipSize / 2};
        transportHitRect = {backRect.left - isp(8), playRect.top - isp(8), forwardRect.right + isp(8), playRect.bottom + isp(8)};

        // Top-right volume slider + mute button (below caption bar in windowed mode)
        const int topOffset = fullscreen ? inset : ip(44);
        const int volH = isp(28);
        const int muteSize = isp(28);
        const int volSliderW = isp(96);
        muteRect = {width - inset - muteSize, topOffset, width - inset, topOffset + volH};
        volSliderRect = {muteRect.left - isp(8) - volSliderW, topOffset, muteRect.left - isp(8), topOffset + volH};
        volumeHitRect = {volSliderRect.left - isp(6), topOffset - isp(4), muteRect.right + isp(4), topOffset + volH + isp(4)};

        // Bottom area: Row 2 = scrubber, Row 1 = title (left) + track/info/fullscreen buttons (right)
        const int bottomMargin = isp(18);
        const int scrubH = isp(26);
        const int scrubY = height - bottomMargin - scrubH;
        const int timeW = isp(56);
        elapsedRect = {inset, scrubY, inset + timeW, scrubY + scrubH};
        remainingRect = {width - inset - timeW, scrubY, width - inset, scrubY + scrubH};
        seekSliderRect = {elapsedRect.right + isp(8), scrubY, remainingRect.left - isp(8), scrubY + scrubH};

        const int btnSize = isp(32);
        const int btnGap = isp(6);
        const int row1Y = scrubY - isp(10) - btnSize;
        fsBtnRect = {width - inset - btnSize, row1Y, width - inset, row1Y + btnSize};
        infoBtnRect = {fsBtnRect.left - btnGap - btnSize, row1Y, fsBtnRect.left - btnGap, row1Y + btnSize};
        subBtnRect = {infoBtnRect.left - btnGap - btnSize, row1Y, infoBtnRect.left - btnGap, row1Y + btnSize};
        audioBtnRect = {subBtnRect.left - btnGap - btnSize, row1Y, subBtnRect.left - btnGap, row1Y + btnSize};
        titleRect = {inset, row1Y, std::max<int>(inset, static_cast<int>(audioBtnRect.left) - isp(16)), row1Y + btnSize};
        bottomHitRect = {0, row1Y - isp(10), width, height};

        // Popup geometry (anchored above the active button)
        popupRect = {};
        popupListRect = {};
        subSizeSliderRect = {};
        subBrightSliderRect = {};
        if (popup == PopupKind::Audio || popup == PopupKind::Subtitles) {
            const bool isSub = popup == PopupKind::Subtitles;
            const int popW = std::min(width - inset * 2, ip(284));
            const int headerH = ip(34);
            const int rowH = ip(32);
            const int pad = ip(12);
            const int footerH = isSub ? ip(114) : 0;
            const int count = static_cast<int>(visibleTracks(isSub).size());
            const int maxPopH = std::min(ip(420), std::max(ip(160), row1Y - inset - ip(12)));
            const int availListH = std::max(rowH, maxPopH - pad * 2 - headerH - footerH);
            const int contentListH = std::max(rowH, count * rowH);
            const int listH = std::min(availListH, contentListH);
            popupMaxScroll = std::max(0, contentListH - listH);
            popupScroll = std::clamp(popupScroll, 0, popupMaxScroll);
            const int popH = pad * 2 + headerH + listH + footerH;
            const RECT& anchor = isSub ? subBtnRect : audioBtnRect;
            int px = (anchor.left + anchor.right) / 2 - popW / 2;
            px = std::clamp(px, inset, std::max(inset, width - inset - popW));
            const int py = std::max(inset, row1Y - ip(10) - popH);
            popupRect = {px, py, px + popW, py + popH};
            popupListRect = {px + pad, py + pad + headerH, px + popW - pad, py + pad + headerH + listH};
            if (isSub) {
                const int sy1 = popupListRect.bottom + ip(34);
                subSizeSliderRect = {px + pad, sy1, px + popW - pad, sy1 + ip(22)};
                const int sy2 = sy1 + ip(48);
                subBrightSliderRect = {px + pad, sy2, px + popW - pad, sy2 + ip(22)};
            }
        } else if (popup == PopupKind::Info) {
            const int popW = std::min(width - inset * 2, ip(620));
            const int popH = std::min(ip(406), std::max(ip(220), row1Y - inset - ip(12)));
            const int px = std::clamp<int>(static_cast<int>(infoBtnRect.right) - popW, inset, std::max(inset, width - inset - popW));
            const int py = std::max(inset, row1Y - ip(10) - popH);
            popupRect = {px, py, px + popW, py + popH};
        }
    }

    static void addRoundedRect(Gdiplus::GraphicsPath& path, const Gdiplus::RectF& r, float radius) {
        const float d = std::min(radius * 2.0f, std::min(r.Width, r.Height));
        if (d <= 0.5f) {
            path.AddRectangle(r);
            return;
        }
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.GetRight() - d, r.Y, d, d, 270, 90);
        path.AddArc(r.GetRight() - d, r.GetBottom() - d, d, d, 0, 90);
        path.AddArc(r.X, r.GetBottom() - d, d, d, 90, 90);
        path.CloseFigure();
    }

    void drawSlider(Gdiplus::Graphics& g, const RECT& r, double fraction, bool hot, bool dragging, float alpha) const {
        using namespace Gdiplus;
        // 1-alpha hit target across the full slider rect so clicks near the thin track register.
        SolidBrush hitBrush(Color(1, 0, 0, 0));
        g.FillRectangle(&hitBrush, static_cast<int>(r.left), static_cast<int>(r.top),
            static_cast<int>(r.right - r.left), static_cast<int>(r.bottom - r.top));
        const float f = static_cast<float>(std::clamp(fraction, 0.0, 1.0));
        const float cy = (r.top + r.bottom) * 0.5f;
        const float padX = dp(7);
        const float x0 = r.left + padX;
        const float x1 = std::max(x0 + 1.0f, r.right - padX);
        const float trackH = dp(dragging ? 5.5f : hot ? 4.8f : 3.8f);
        const float knobD = dp(dragging ? 15.0f : hot ? 13.5f : 11.5f);
        const BYTE aTrack = static_cast<BYTE>(std::lround(72 * alpha));
        const BYTE aFill = static_cast<BYTE>(std::lround(238 * alpha));
        const BYTE tone = inkTone(243);

        GraphicsPath bgPath;
        addRoundedRect(bgPath, RectF(x0, cy - trackH * 0.5f, x1 - x0, trackH), trackH * 0.5f);
        SolidBrush bgBrush(Color(aTrack, 255, 255, 255));
        g.FillPath(&bgBrush, &bgPath);

        const float fillW = (x1 - x0) * f;
        if (fillW > 1.0f) {
            GraphicsPath fillPath;
            addRoundedRect(fillPath, RectF(x0, cy - trackH * 0.5f, fillW, trackH), trackH * 0.5f);
            SolidBrush fillBrush(Color(aFill, tone, tone, tone));
            g.FillPath(&fillBrush, &fillPath);
        }

        const float kx = x0 + fillW;
        SolidBrush knobBrush(Color(static_cast<BYTE>(std::lround(255 * alpha)), tone, tone, tone));
        g.FillEllipse(&knobBrush, kx - knobD * 0.5f, cy - knobD * 0.5f, knobD, knobD);
    }

    void drawIconButtonBg(Gdiplus::Graphics& g, const RECT& r, bool hot, bool down, bool active, float alpha) const {
        using namespace Gdiplus;
        // A 1-alpha hit surface keeps borderless buttons clickable on WS_EX_LAYERED windows.
        const BYTE a = (!hot && !down && !active)
            ? static_cast<BYTE>(1)
            : static_cast<BYTE>(std::max<long>(1, std::lround(255 * (down ? 0.24f : active ? 0.18f : 0.12f) * alpha)));
        SolidBrush b(Color(a, 255, 255, 255));
        g.FillEllipse(&b, static_cast<float>(r.left), static_cast<float>(r.top),
            static_cast<float>(r.right - r.left), static_cast<float>(r.bottom - r.top));
    }

    void drawPlayPauseIcon(Gdiplus::Graphics& g, const RECT& r, float alpha) const {
        using namespace Gdiplus;
        const BYTE tone = inkTone(243);
        const SolidBrush ink(Color(static_cast<BYTE>(std::lround(255 * alpha)), tone, tone, tone));
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float s = sp(14);
        if (paused) {
            PointF tri[3] = {{cx - s * 0.45f, cy - s * 0.72f}, {cx + s * 0.75f, cy}, {cx - s * 0.45f, cy + s * 0.72f}};
            g.FillPolygon(&ink, tri, 3);
        } else {
            const float barW = s * 0.34f;
            const float barH = s * 1.35f;
            const float gap = s * 0.34f;
            GraphicsPath p1, p2;
            addRoundedRect(p1, RectF(cx - gap * 0.5f - barW, cy - barH * 0.5f, barW, barH), barW * 0.35f);
            addRoundedRect(p2, RectF(cx + gap * 0.5f, cy - barH * 0.5f, barW, barH), barW * 0.35f);
            g.FillPath(&ink, &p1);
            g.FillPath(&ink, &p2);
        }
    }

    void drawSkipIcon(Gdiplus::Graphics& g, const RECT& r, bool forward, float alpha) const {
        using namespace Gdiplus;
        const BYTE tone = inkTone(243);
        const Color col(static_cast<BYTE>(std::lround(240 * alpha)), tone, tone, tone);
        Pen pen(col, sp(2.0f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float rad = sp(11.5f);
        if (forward) {
            g.DrawArc(&pen, cx - rad, cy - rad, rad * 2, rad * 2, -90.0f, 295.0f);
            PointF head[3] = {
                {cx - sp(1.0f), cy - rad - sp(3.4f)},
                {cx + sp(4.2f), cy - rad},
                {cx - sp(1.0f), cy - rad + sp(3.4f)}
            };
            SolidBrush b(col);
            g.FillPolygon(&b, head, 3);
        } else {
            g.DrawArc(&pen, cx - rad, cy - rad, rad * 2, rad * 2, -90.0f, -295.0f);
            PointF head[3] = {
                {cx + sp(1.0f), cy - rad - sp(3.4f)},
                {cx - sp(4.2f), cy - rad},
                {cx + sp(1.0f), cy - rad + sp(3.4f)}
            };
            SolidBrush b(col);
            g.FillPolygon(&b, head, 3);
        }
        const Font font(L"Segoe UI Semibold", sp(9.0f), FontStyleRegular, UnitPixel);
        SolidBrush txt(col);
        StringFormat fmt;
        fmt.SetAlignment(StringAlignmentCenter);
        fmt.SetLineAlignment(StringAlignmentCenter);
        g.DrawString(L"10", -1, &font, RectF(static_cast<float>(r.left), static_cast<float>(r.top) + sp(1),
            static_cast<float>(r.right - r.left), static_cast<float>(r.bottom - r.top)), &fmt, &txt);
    }

    void drawSpeakerIcon(Gdiplus::Graphics& g, const RECT& r, float alpha) const {
        using namespace Gdiplus;
        const BYTE tone = inkTone(243);
        const Color col(static_cast<BYTE>(std::lround(240 * alpha)), tone, tone, tone);
        SolidBrush fill(col);
        Pen pen(col, sp(1.6f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        PointF body[6] = {
            {cx - sp(7), cy - sp(2.5f)}, {cx - sp(3.5f), cy - sp(2.5f)},
            {cx + sp(0.5f), cy - sp(6)}, {cx + sp(0.5f), cy + sp(6)},
            {cx - sp(3.5f), cy + sp(2.5f)}, {cx - sp(7), cy + sp(2.5f)}
        };
        g.FillPolygon(&fill, body, 6);
        if (muted || volume <= 0.5) {
            g.DrawLine(&pen, cx + sp(3), cy - sp(3), cx + sp(8), cy + sp(3));
            g.DrawLine(&pen, cx + sp(8), cy - sp(3), cx + sp(3), cy + sp(3));
        } else {
            g.DrawArc(&pen, cx - sp(0.5f), cy - sp(4), sp(6), sp(8), -45, 90);
            if (volume > 45.0) {
                g.DrawArc(&pen, cx + sp(1.0f), cy - sp(6.5f), sp(8.5f), sp(13), -45, 90);
            }
        }
    }

    void drawAudioIcon(Gdiplus::Graphics& g, const RECT& r, float alpha) const {
        using namespace Gdiplus;
        const BYTE tone = inkTone(243);
        Pen pen(Color(static_cast<BYTE>(std::lround(240 * alpha)), tone, tone, tone), sp(1.7f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float heights[5] = {3.5f, 7.0f, 4.5f, 8.0f, 3.5f};
        for (int i = 0; i < 5; ++i) {
            const float x = cx + (i - 2) * sp(3.4f);
            const float hh = sp(heights[i]) * 0.65f;
            g.DrawLine(&pen, x, cy - hh, x, cy + hh);
        }
    }

    void drawSubtitlesIcon(Gdiplus::Graphics& g, const RECT& r, float alpha) const {
        using namespace Gdiplus;
        const BYTE tone = inkTone(243);
        const Color col(static_cast<BYTE>(std::lround(240 * alpha)), tone, tone, tone);
        Pen pen(col, sp(1.5f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        GraphicsPath box;
        addRoundedRect(box, RectF(cx - sp(8.5f), cy - sp(6.2f), sp(17.0f), sp(12.4f)), sp(2.5f));
        g.DrawPath(&pen, &box);
        g.DrawLine(&pen, cx - sp(5.0f), cy + sp(1.0f), cx + sp(1.0f), cy + sp(1.0f));
        g.DrawLine(&pen, cx + sp(3.0f), cy + sp(1.0f), cx + sp(5.0f), cy + sp(1.0f));
        g.DrawLine(&pen, cx - sp(5.0f), cy + sp(3.4f), cx - sp(1.5f), cy + sp(3.4f));
        g.DrawLine(&pen, cx + sp(0.5f), cy + sp(3.4f), cx + sp(5.0f), cy + sp(3.4f));
    }

    void drawInfoIcon(Gdiplus::Graphics& g, const RECT& r, float alpha) const {
        using namespace Gdiplus;
        const BYTE tone = inkTone(243);
        const Color col(static_cast<BYTE>(std::lround(240 * alpha)), tone, tone, tone);
        Pen pen(col, sp(1.5f));
        pen.SetStartCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float rad = sp(7.8f);
        g.DrawEllipse(&pen, cx - rad, cy - rad, rad * 2, rad * 2);
        SolidBrush dot(col);
        g.FillEllipse(&dot, cx - sp(1.0f), cy - sp(4.2f), sp(2.0f), sp(2.0f));
        g.DrawLine(&pen, cx, cy - sp(0.8f), cx, cy + sp(4.2f));
    }

    void drawFullscreenIcon(Gdiplus::Graphics& g, const RECT& r, float alpha) const {
        using namespace Gdiplus;
        const BYTE tone = inkTone(243);
        Pen pen(Color(static_cast<BYTE>(std::lround(240 * alpha)), tone, tone, tone), sp(1.6f));
        pen.SetStartCap(LineCapRound);
        pen.SetEndCap(LineCapRound);
        const float cx = (r.left + r.right) * 0.5f;
        const float cy = (r.top + r.bottom) * 0.5f;
        const float o = sp(6.8f);
        const float l = sp(3.8f);
        if (!fullscreen) {
            g.DrawLine(&pen, cx - o, cy - o + l, cx - o, cy - o); g.DrawLine(&pen, cx - o, cy - o, cx - o + l, cy - o);
            g.DrawLine(&pen, cx + o - l, cy - o, cx + o, cy - o); g.DrawLine(&pen, cx + o, cy - o, cx + o, cy - o + l);
            g.DrawLine(&pen, cx - o, cy + o - l, cx - o, cy + o); g.DrawLine(&pen, cx - o, cy + o, cx - o + l, cy + o);
            g.DrawLine(&pen, cx + o - l, cy + o, cx + o, cy + o); g.DrawLine(&pen, cx + o, cy + o, cx + o, cy + o - l);
        } else {
            const float i = sp(2.8f);
            g.DrawLine(&pen, cx - i - l, cy - i, cx - i, cy - i); g.DrawLine(&pen, cx - i, cy - i, cx - i, cy - i - l);
            g.DrawLine(&pen, cx + i + l, cy - i, cx + i, cy - i); g.DrawLine(&pen, cx + i, cy - i, cx + i, cy - i - l);
            g.DrawLine(&pen, cx - i - l, cy + i, cx - i, cy + i); g.DrawLine(&pen, cx - i, cy + i, cx - i, cy + i + l);
            g.DrawLine(&pen, cx + i + l, cy + i, cx + i, cy + i); g.DrawLine(&pen, cx + i, cy + i, cx + i, cy + i + l);
        }
    }

    void paintPopup(Gdiplus::Graphics& g) const {
        if (popup == PopupKind::None || popupAlpha <= 0.01f) return;
        using namespace Gdiplus;
        const float ease = 1.0f - (1.0f - popupAlpha) * (1.0f - popupAlpha);
        const float slideY = reduceMotion ? 0.0f : (1.0f - ease) * dp(6.0f);
        const auto saved = g.Save();
        g.TranslateTransform(0.0f, slideY);

        const RectF box(static_cast<float>(popupRect.left), static_cast<float>(popupRect.top),
            static_cast<float>(popupRect.right - popupRect.left), static_cast<float>(popupRect.bottom - popupRect.top));
        GraphicsPath cardPath;
        addRoundedRect(cardPath, box, dp(14.0f));
        SolidBrush cardBg(Color(static_cast<BYTE>(std::lround(240 * ease)), 14, 14, 14));
        g.FillPath(&cardBg, &cardPath);
        Pen cardBorder(Color(static_cast<BYTE>(std::lround(36 * ease)), 255, 255, 255), dp(1.0f));
        g.DrawPath(&cardBorder, &cardPath);

        const BYTE tone = inkTone(243);
        const BYTE secTone = inkTone(168);
        const BYTE mutTone = inkTone(128);
        const SolidBrush textMain(Color(static_cast<BYTE>(std::lround(255 * ease)), tone, tone, tone));
        const SolidBrush textSec(Color(static_cast<BYTE>(std::lround(255 * ease)), secTone, secTone, secTone));
        const SolidBrush textMut(Color(static_cast<BYTE>(std::lround(255 * ease)), mutTone, mutTone, mutTone));
        const Font headingFont(L"Segoe UI Semibold", dp(14.0f), FontStyleRegular, UnitPixel);
        const Font itemFont(L"Segoe UI", dp(12.5f), FontStyleRegular, UnitPixel);
        const Font smallFont(L"Segoe UI", dp(11.5f), FontStyleRegular, UnitPixel);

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

        if (popup == PopupKind::Audio || popup == PopupKind::Subtitles) {
            const bool isSub = popup == PopupKind::Subtitles;
            g.DrawString(isSub ? L"Subtitles" : L"Audio tracks", -1, &headingFont,
                RectF(box.X + pad, box.Y + pad, box.Width - pad * 2, dp(24.0f)), &leftFmt, &textMain);

            const auto list = visibleTracks(isSub);
            const std::string& selectedId = isSub ? currentSid : currentAid;
            const float rowH = dp(32.0f);

            const auto listSave = g.Save();
            g.SetClip(RectF(static_cast<float>(popupListRect.left), static_cast<float>(popupListRect.top),
                static_cast<float>(popupListRect.right - popupListRect.left), static_cast<float>(popupListRect.bottom - popupListRect.top)));
            for (size_t i = 0; i < list.size(); ++i) {
                const float ry = popupListRect.top + i * rowH - popupScroll;
                if (ry + rowH < popupListRect.top || ry > popupListRect.bottom) continue;
                const RectF rr(static_cast<float>(popupListRect.left), ry,
                    static_cast<float>(popupListRect.right - popupListRect.left), rowH);
                const bool isSel = list[i].id == selectedId;
                const bool isHot = hoveredTrackIdx == static_cast<int>(i);
                if (isHot || isSel) {
                    GraphicsPath rp;
                    addRoundedRect(rp, rr, dp(7.0f));
                    SolidBrush rb(Color(static_cast<BYTE>(std::lround((isHot ? 36 : 20) * ease)), 255, 255, 255));
                    g.FillPath(&rb, &rp);
                }
                if (isSel) {
                    Pen chk(Color(static_cast<BYTE>(std::lround(255 * ease)), tone, tone, tone), dp(1.7f));
                    chk.SetStartCap(LineCapRound);
                    chk.SetEndCap(LineCapRound);
                    const float cx = rr.X + dp(11.0f);
                    const float cy = rr.Y + rowH * 0.5f;
                    g.DrawLine(&chk, cx - dp(3.5f), cy, cx - dp(1.0f), cy + dp(3.0f));
                    g.DrawLine(&chk, cx - dp(1.0f), cy + dp(3.0f), cx + dp(4.0f), cy - dp(3.0f));
                }
                g.DrawString(list[i].label.c_str(), -1, &itemFont,
                    RectF(rr.X + dp(24.0f), rr.Y, rr.Width - dp(30.0f), rowH), &leftFmt, isSel ? &textMain : &textSec);
            }
            g.Restore(listSave);

            if (isSub) {
                Pen div(Color(static_cast<BYTE>(std::lround(18 * ease)), 255, 255, 255), dp(1.0f));
                const float dy = popupListRect.bottom + dp(8.0f);
                g.DrawLine(&div, box.X + pad, dy, box.GetRight() - pad, dy);

                wchar_t sizeBuf[32]{};
                std::swprintf(sizeBuf, std::size(sizeBuf), L"%.0f%%", subScale * 100.0);
                g.DrawString(L"Subtitle size", -1, &smallFont,
                    RectF(box.X + pad, dy + dp(6.0f), box.Width * 0.6f, dp(18.0f)), &leftFmt, &textSec);
                g.DrawString(sizeBuf, -1, &smallFont,
                    RectF(box.X + pad, dy + dp(6.0f), box.Width - pad * 2, dp(18.0f)), &rightFmt, &textMut);
                drawSlider(g, subSizeSliderRect, (subScale - 0.5) / 1.5,
                    hovered == ControlId::PopupSubSizeSlider, activeDrag == ControlId::PopupSubSizeSlider, ease);

                wchar_t brightBuf[32]{};
                std::swprintf(brightBuf, std::size(brightBuf), L"%.0f nits", subBrightness);
                const float by = subSizeSliderRect.bottom + dp(8.0f);
                g.DrawString(hdrActive ? L"HDR brightness" : L"HDR brightness (SDR)", -1, &smallFont,
                    RectF(box.X + pad, by, box.Width * 0.7f, dp(18.0f)), &leftFmt, &textSec);
                g.DrawString(brightBuf, -1, &smallFont,
                    RectF(box.X + pad, by, box.Width - pad * 2, dp(18.0f)), &rightFmt, &textMut);
                drawSlider(g, subBrightSliderRect, (subBrightness - 80.0) / 920.0,
                    hovered == ControlId::PopupSubBrightSlider, activeDrag == ControlId::PopupSubBrightSlider,
                    hdrActive ? ease : ease * 0.55f);
            }
        } else if (popup == PopupKind::Info) {
            const float inset = dp(14.0f);
            g.DrawString(L"Playback info", -1, &headingFont,
                RectF(box.X + inset, box.Y + inset, box.Width - inset * 2, dp(22.0f)), &leftFmt, &textMain);
            const size_t total = inspectorRows.size();
            const size_t perCol = std::max<size_t>(1, total / 2);
            const float rowH = std::max(dp(16.0f), (box.Height - inset * 2 - dp(28.0f)) / static_cast<float>(perCol + 1));
            const float colW = (box.Width - inset * 3.0f) * 0.5f;
            const Font secFont(L"Segoe UI Semibold", dp(11.5f), FontStyleRegular, UnitPixel);
            for (size_t i = 0; i < total; ++i) {
                const auto& row = inspectorRows[i];
                const float x = i < perCol ? box.X + inset : box.X + inset * 2.0f + colW;
                const float y = box.Y + inset + dp(26.0f) + static_cast<float>(i % perCol) * rowH;
                if (row.isSection) {
                    g.DrawString(row.label, -1, &secFont, RectF(x, y, colW, rowH), &leftFmt, &textMain);
                } else {
                    g.DrawString(row.label, -1, &smallFont, RectF(x, y, colW * 0.52f, rowH), &leftFmt, &textSec);
                    const wchar_t* val = row.value.empty() ? L"\x2014" : row.value.c_str();
                    g.DrawString(val, -1, &smallFont, RectF(x + colW * 0.48f, y, colW * 0.52f, rowH), &rightFmt, &textMain);
                }
            }
        }
        g.Restore(saved);
    }

    void paintBitmap(void* bits) const {
        using namespace Gdiplus;
        Bitmap bitmap(width, height, width * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(bits));
        Graphics g(&bitmap);
        // When a popup is open, a 1-alpha backdrop lets clicks outside the popup dismiss it.
        g.Clear(popup != PopupKind::None ? Color(1, 0, 0, 0) : Color(0, 0, 0, 0));
        g.SetSmoothingMode(SmoothingModeAntiAlias);
        g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);

        if (hudAlpha > 0.01f) {
            const float a = hudAlpha * hudAlpha * (3.0f - 2.0f * hudAlpha);

            // Subtle bottom cinema gradient for legibility (no pill containers)
            const int gradH = std::min(height, isp(200));
            LinearGradientBrush bottomGrad(Point(0, height - gradH), Point(0, height),
                Color(0, 0, 0, 0), Color(static_cast<BYTE>(std::lround(175 * a)), 0, 0, 0));
            g.FillRectangle(&bottomGrad, 0, height - gradH, width, gradH);

            // Subtle top-right gradient when fullscreen for volume legibility
            if (fullscreen) {
                const int topGradH = std::min(height, isp(96));
                LinearGradientBrush topGrad(Point(0, 0), Point(0, topGradH),
                    Color(static_cast<BYTE>(std::lround(120 * a)), 0, 0, 0), Color(0, 0, 0, 0));
                g.FillRectangle(&topGrad, 0, 0, width, topGradH);
            }

            // Center transport buttons
            drawIconButtonBg(g, backRect, hovered == ControlId::Back10, pressed == ControlId::Back10, false, a);
            drawSkipIcon(g, backRect, false, a);

            drawIconButtonBg(g, playRect, hovered == ControlId::PlayPause, pressed == ControlId::PlayPause, false, a);
            drawPlayPauseIcon(g, playRect, a);

            drawIconButtonBg(g, forwardRect, hovered == ControlId::Forward10, pressed == ControlId::Forward10, false, a);
            drawSkipIcon(g, forwardRect, true, a);

            // Top-right volume slider + mute
            const double volFrac = muted ? 0.0 : (1.0 - std::sqrt(1.0 - std::clamp(volume / 100.0, 0.0, 1.0)));
            drawSlider(g, volSliderRect, volFrac, hovered == ControlId::VolumeSlider, activeDrag == ControlId::VolumeSlider, a);
            drawIconButtonBg(g, muteRect, hovered == ControlId::Mute, pressed == ControlId::Mute, false, a);
            drawSpeakerIcon(g, muteRect, a);

            // Bottom Row 1: Title + Audio, Subtitles, Info, Fullscreen buttons
            const BYTE tone = inkTone(243);
            const BYTE secTone = inkTone(168);
            const Font titleFont(L"Segoe UI Semibold", sp(19.0f), FontStyleRegular, UnitPixel);
            SolidBrush titleBrush(Color(static_cast<BYTE>(std::lround(255 * a)), tone, tone, tone));
            StringFormat leftFmt;
            leftFmt.SetFormatFlags(StringFormatFlagsNoWrap);
            leftFmt.SetTrimming(StringTrimmingEllipsisCharacter);
            leftFmt.SetLineAlignment(StringAlignmentCenter);
            g.DrawString(title.c_str(), -1, &titleFont,
                RectF(static_cast<float>(titleRect.left), static_cast<float>(titleRect.top),
                    static_cast<float>(titleRect.right - titleRect.left), static_cast<float>(titleRect.bottom - titleRect.top)),
                &leftFmt, &titleBrush);

            drawIconButtonBg(g, audioBtnRect, hovered == ControlId::AudioBtn, pressed == ControlId::AudioBtn, popup == PopupKind::Audio, a);
            drawAudioIcon(g, audioBtnRect, a);

            drawIconButtonBg(g, subBtnRect, hovered == ControlId::SubBtn, pressed == ControlId::SubBtn, popup == PopupKind::Subtitles, a);
            drawSubtitlesIcon(g, subBtnRect, a);

            drawIconButtonBg(g, infoBtnRect, hovered == ControlId::InfoBtn, pressed == ControlId::InfoBtn, popup == PopupKind::Info, a);
            drawInfoIcon(g, infoBtnRect, a);

            drawIconButtonBg(g, fsBtnRect, hovered == ControlId::FullscreenBtn, pressed == ControlId::FullscreenBtn, false, a);
            drawFullscreenIcon(g, fsBtnRect, a);

            // Bottom Row 2: Elapsed, Seek slider, Remaining
            const Font timeFont(L"Segoe UI", sp(11.5f), FontStyleRegular, UnitPixel);
            SolidBrush timeBrush(Color(static_cast<BYTE>(std::lround(235 * a)), secTone, secTone, secTone));
            const std::wstring elapsedStr = loaded ? formatClock(position) : L"0:00";
            const std::wstring remStr = (loaded && duration > 0) ? formatClock(std::max(0.0, duration - position), true) : L"--:--";
            g.DrawString(elapsedStr.c_str(), -1, &timeFont,
                RectF(static_cast<float>(elapsedRect.left), static_cast<float>(elapsedRect.top),
                    static_cast<float>(elapsedRect.right - elapsedRect.left), static_cast<float>(elapsedRect.bottom - elapsedRect.top)),
                &leftFmt, &timeBrush);
            StringFormat rightFmt;
            rightFmt.SetFormatFlags(StringFormatFlagsNoWrap);
            rightFmt.SetAlignment(StringAlignmentFar);
            rightFmt.SetLineAlignment(StringAlignmentCenter);
            g.DrawString(remStr.c_str(), -1, &timeFont,
                RectF(static_cast<float>(remainingRect.left), static_cast<float>(remainingRect.top),
                    static_cast<float>(remainingRect.right - remainingRect.left), static_cast<float>(remainingRect.bottom - remainingRect.top)),
                &rightFmt, &timeBrush);

            const double seekFrac = (loaded && duration > 0) ? (position / duration) : 0.0;
            drawSlider(g, seekSliderRect, seekFrac, hovered == ControlId::SeekSlider, activeDrag == ControlId::SeekSlider, a);
            paintSeekPreview(g);
        }

        paintPopup(g);
    }

    mutable HDC memDc = nullptr;
    mutable HBITMAP memBmp = nullptr;
    mutable HGDIOBJ memPrev = nullptr;
    mutable void* memBits = nullptr;
    mutable int memW = 0;
    mutable int memH = 0;

    void releaseSurface() const {
        if (memDc && memPrev) SelectObject(memDc, memPrev);
        if (memBmp) DeleteObject(memBmp);
        if (memDc) DeleteDC(memDc);
        memDc = nullptr;
        memBmp = nullptr;
        memPrev = nullptr;
        memBits = nullptr;
        memW = 0;
        memH = 0;
    }

    void repaint() const {
        if (!window || width <= 0 || height <= 0) return;
        const HDC screen = GetDC(nullptr);
        if (!screen) return;
        if (!memDc || !memBmp || memW != width || memH != height) {
            releaseSurface();
            BITMAPINFO info{};
            info.bmiHeader.biSize = sizeof(info.bmiHeader);
            info.bmiHeader.biWidth = width;
            info.bmiHeader.biHeight = -height;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            memDc = CreateCompatibleDC(screen);
            memBmp = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &memBits, nullptr, 0);
            if (memDc && memBmp) {
                memPrev = SelectObject(memDc, memBmp);
                memW = width;
                memH = height;
            } else {
                releaseSurface();
            }
        }
        if (memDc && memBits) {
            paintBitmap(memBits);
            SIZE sz{width, height};
            POINT origin{};
            BLENDFUNCTION blend{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
            UpdateLayeredWindow(window, screen, nullptr, &sz, memDc, &origin, 0, &blend, ULW_ALPHA);
        }
        ReleaseDC(nullptr, screen);
    }

    double sliderFractionAt(const RECT& r, int x) const {
        const float padX = dp(7);
        const float x0 = r.left + padX;
        const float x1 = std::max(x0 + 1.0f, r.right - padX);
        return std::clamp((x - x0) / static_cast<double>(x1 - x0), 0.0, 1.0);
    }

    ControlId hitTestControl(POINT pt, int* outTrackIdx = nullptr) const {
        if (outTrackIdx) *outTrackIdx = -1;
        if (popup != PopupKind::None && PtInRect(&popupRect, pt)) {
            if (popup == PopupKind::Subtitles) {
                if (PtInRect(&subSizeSliderRect, pt)) return ControlId::PopupSubSizeSlider;
                if (PtInRect(&subBrightSliderRect, pt)) return ControlId::PopupSubBrightSlider;
            }
            if ((popup == PopupKind::Audio || popup == PopupKind::Subtitles) && PtInRect(&popupListRect, pt)) {
                const int rowH = ip(32);
                const int idx = (pt.y - popupListRect.top + popupScroll) / std::max(1, rowH);
                const auto list = visibleTracks(popup == PopupKind::Subtitles);
                if (idx >= 0 && idx < static_cast<int>(list.size())) {
                    if (outTrackIdx) *outTrackIdx = idx;
                    return ControlId::PopupTrackBase;
                }
            }
            return ControlId::None;
        }
        if (hudAlpha <= 0.05f) return ControlId::None;
        if (PtInRect(&playRect, pt)) return ControlId::PlayPause;
        if (PtInRect(&backRect, pt)) return ControlId::Back10;
        if (PtInRect(&forwardRect, pt)) return ControlId::Forward10;
        if (PtInRect(&muteRect, pt)) return ControlId::Mute;
        if (PtInRect(&volSliderRect, pt)) return ControlId::VolumeSlider;
        if (PtInRect(&seekSliderRect, pt)) return ControlId::SeekSlider;
        if (PtInRect(&audioBtnRect, pt)) return ControlId::AudioBtn;
        if (PtInRect(&subBtnRect, pt)) return ControlId::SubBtn;
        if (PtInRect(&infoBtnRect, pt)) return ControlId::InfoBtn;
        if (PtInRect(&fsBtnRect, pt)) return ControlId::FullscreenBtn;
        return ControlId::None;
    }

    void applyDrag(int x) {
        if (activeDrag == ControlId::SeekSlider && loaded && duration > 0) {
            const double f = sliderFractionAt(seekSliderRect, x);
            position = f * duration;
            if (callbacks.onSeekAbsolute) callbacks.onSeekAbsolute(position);
            repaint();
        } else if (activeDrag == ControlId::VolumeSlider) {
            const double f = sliderFractionAt(volSliderRect, x);
            volume = f * (2.0 - f) * 100.0;
            muted = false;
            if (callbacks.onVolume) callbacks.onVolume(volume);
            repaint();
        } else if (activeDrag == ControlId::PopupSubSizeSlider) {
            const double f = sliderFractionAt(subSizeSliderRect, x);
            subScale = 0.5 + f * 1.5;
            if (callbacks.onSubScale) callbacks.onSubScale(subScale);
            repaint();
        } else if (activeDrag == ControlId::PopupSubBrightSlider) {
            const double f = sliderFractionAt(subBrightSliderRect, x);
            subBrightness = std::round(80.0 + f * 920.0);
            if (callbacks.onSubBrightness) callbacks.onSubBrightness(subBrightness);
            repaint();
        }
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
            if (hud->hitTestControl(pt) != ControlId::None) return HTCLIENT;
            return HTTRANSPARENT;
        }
        case WM_MOUSEMOVE: {
            TRACKMOUSEEVENT tme{sizeof(tme), TME_LEAVE, hwnd, 0};
            TrackMouseEvent(&tme);
            const POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            if (hud->activeDrag != ControlId::None) {
                hud->previewX = pt.x;
                hud->applyDrag(pt.x);
                return 0;
            }
            int trackIdx = -1;
            const auto hit = hud->hitTestControl(pt, &trackIdx);
            if (hit != hud->hovered || trackIdx != hud->hoveredTrackIdx ||
                (hit == ControlId::SeekSlider && pt.x != hud->previewX)) {
                hud->previewX = pt.x;
                hud->hovered = hit;
                hud->hoveredTrackIdx = trackIdx;
                hud->repaint();
            }
            return 0;
        }
        case WM_MOUSELEAVE:
            if (hud->activeDrag == ControlId::None) {
                hud->hovered = ControlId::None;
                hud->hoveredTrackIdx = -1;
                hud->repaint();
            }
            return 0;
        case WM_MOUSEWHEEL: {
            if (hud->popup == PopupKind::Audio || hud->popup == PopupKind::Subtitles) {
                const int delta = GET_WHEEL_DELTA_WPARAM(wParam);
                hud->popupScroll = std::clamp(hud->popupScroll - delta / 3, 0, hud->popupMaxScroll);
                hud->repaint();
                return 0;
            }
            break;
        }
        case WM_LBUTTONDOWN:
        case WM_LBUTTONDBLCLK: {
            if (hud->callbacks.onActivity) hud->callbacks.onActivity();
            const POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            int trackIdx = -1;
            const auto hit = hud->hitTestControl(pt, &trackIdx);
            if (hud->popup != PopupKind::None && !PtInRect(&hud->popupRect, pt) &&
                hit != ControlId::AudioBtn && hit != ControlId::SubBtn && hit != ControlId::InfoBtn) {
                hud->closePopup();
                return 0;
            }
            if (hit == ControlId::SeekSlider || hit == ControlId::VolumeSlider ||
                hit == ControlId::PopupSubSizeSlider || hit == ControlId::PopupSubBrightSlider) {
                hud->activeDrag = hit;
                SetCapture(hwnd);
                hud->applyDrag(pt.x);
                return 0;
            }
            if (hit != ControlId::None) {
                hud->pressed = hit;
                hud->hoveredTrackIdx = trackIdx;
                SetCapture(hwnd);
                hud->repaint();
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
            if (GetCapture() == hwnd) ReleaseCapture();
            hud->activeDrag = ControlId::None;
            hud->pressed = ControlId::None;
            if (draggedControl != ControlId::None) {
                hud->activeDrag = draggedControl;
                hud->applyDrag(pt.x);
                hud->activeDrag = ControlId::None;
                hud->repaint();
                return 0;
            }
            int trackIdx = -1;
            const auto hit = hud->hitTestControl(pt, &trackIdx);
            if (wasPressed != ControlId::None && wasPressed == hit) {
                switch (hit) {
                case ControlId::PlayPause: if (hud->callbacks.onPlayPause) hud->callbacks.onPlayPause(); break;
                case ControlId::Back10: if (hud->callbacks.onSeekRelative) hud->callbacks.onSeekRelative(-10.0); break;
                case ControlId::Forward10: if (hud->callbacks.onSeekRelative) hud->callbacks.onSeekRelative(10.0); break;
                case ControlId::Mute: if (hud->callbacks.onMuteToggle) hud->callbacks.onMuteToggle(); break;
                case ControlId::FullscreenBtn: if (hud->callbacks.onFullscreenToggle) hud->callbacks.onFullscreenToggle(); break;
                case ControlId::AudioBtn: hud->togglePopup(PopupKind::Audio); break;
                case ControlId::SubBtn: hud->togglePopup(PopupKind::Subtitles); break;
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
                            hud->computeGeometry();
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
            hud->repaint();
            return 0;
        }
        case WM_CAPTURECHANGED:
            hud->activeDrag = ControlId::None;
            hud->pressed = ControlId::None;
            hud->repaint();
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
};
