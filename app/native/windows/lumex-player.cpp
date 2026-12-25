#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <windowsx.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <shobjidl.h>
#ifdef small
#undef small
#endif
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <atomic>
#include <chrono>
#include <map>
#include <string>
#include <thread>
#include "../../resources-libmpv/include/mpv/client.h"
#include "../skip-join.h"
#include "../remote-connection.h"
#include "player-glass.h"
#include "player-caption.h"
#include "player-hud.h"

namespace {
constexpr UINT mpvReady = WM_APP + 1;
constexpr UINT mpvClosed = WM_APP + 2;
constexpr UINT frameMessage = WM_APP + 3;

// Posts a message to the player window once per display refresh, but only while an animation
// needs frames. Idle playback costs nothing.
class FrameDriver {
public:
    ~FrameDriver() { stop(); }

    void start(HWND target) {
        window = target;
        wake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        worker = std::thread([this] { loop(); });
    }
    void request() {
        if (!wake) return;
        active = true;
        SetEvent(wake);
    }
    void idle() { active = false; }
    bool animating() const { return active; }
    void handled() { pending = false; }
    void stop() {
        if (!worker.joinable()) return;
        running = false;
        active = false;
        SetEvent(wake);
        worker.join();
        CloseHandle(wake);
        wake = nullptr;
    }

private:
    HWND window = nullptr;
    HANDLE wake = nullptr;
    std::thread worker;
    std::atomic<bool> running{true};
    std::atomic<bool> active{false};
    std::atomic<bool> pending{false};

    // The chrome animates at about 120 Hz or more, but no faster than it needs to: on a display of
    // ~230 Hz and up a frame is posted every second (third, ...) refresh; slower displays get every
    // one. Every animation is timed by the measured dt, so durations and curves stay the same; only
    // the sample rate drops, which halves the repaints and DWM presents of a hover or fade on a
    // 240 Hz panel. Frames stay on whole refreshes, so the pacing is even.
    static constexpr double minAnimationHz = 120.0;

    // Refresh period and how many refreshes each frame spans, from DWM's composition clock.
    static std::pair<std::chrono::nanoseconds, int> refreshCadence() {
        DWM_TIMING_INFO timing{};
        timing.cbSize = sizeof(timing);
        if (FAILED(DwmGetCompositionTimingInfo(nullptr, &timing)) || !timing.rateRefresh.uiDenominator
            || !timing.rateRefresh.uiNumerator) return {std::chrono::nanoseconds(0), 1};
        const double hz = static_cast<double>(timing.rateRefresh.uiNumerator) / timing.rateRefresh.uiDenominator;
        // The slack keeps 239.76 Hz panels at two refreshes per frame and 200 Hz ones at one.
        const int every = std::max(1, static_cast<int>((hz + 10.0) / minAnimationHz));
        return {std::chrono::nanoseconds(static_cast<long long>(1e9 / hz)), every};
    }

    void loop() {
        using clock = std::chrono::steady_clock;
        while (running) {
            WaitForSingleObject(wake, INFINITE);
            // Read per burst, so a change of the refresh rate is picked up.
            const auto [period, every] = refreshCadence();
            // Half a refresh of slack either way absorbs DwmFlush jitter.
            const auto minGap = period * every - period / 2;
            auto lastPost = clock::time_point{};
            while (running && active) {
                const auto before = clock::now();
                DwmFlush();
                // If DWM returns at once (composition off), fall back to a ~120 Hz pace. A real
                // refresh wait is never this short: each call starts just after the previous refresh.
                if (clock::now() - before < std::chrono::milliseconds(1)) Sleep(8);
                const auto now = clock::now();
                if (every > 1 && now - lastPost < minGap) continue;
                if (!pending.exchange(true)) {
                    PostMessageW(window, frameMessage, 0, 0);
                    lastPost = now;
                }
            }
        }
    }
};
constexpr uint64_t seekCommand = 1;
// Subtitle slots: reads of sid and secondary-sid after a file loads, and the commands that set them.
constexpr uint64_t subPrimaryReply = 50;
constexpr uint64_t subSecondaryReply = 51;
constexpr uint64_t subSlotCommand = 52;
// The track list is read with the slots: observers only report changes, so replaying the same
// movie may never deliver it.
constexpr uint64_t subTracksReply = 53;
constexpr UINT_PTR inspectorTimer = 1;
constexpr UINT_PTR controlsTimer = 2;
constexpr UINT_PTR skipTimer = 3; // quick skips have stopped: seek to where they lead
// The controls timer polls the pointer and drives the holds and loading spinner. It runs at
// 16 ms only while something on screen depends on it, 250 ms during plain playback with the
// controls hidden, and not at all in a hidden player with no movie (the prewarmed one).
// Pointer movement over the video (WM_SETCURSOR), keys and HUD input bring it back to 16 ms.
constexpr UINT controlsActiveMs = 16;
constexpr UINT controlsCalmMs = 250;
constexpr ULONGLONG controlsIdleMs = 1500;
// A new Skip Intro / Skip Credits prompt keeps the controls up this long before they idle out.
constexpr ULONGLONG skipPromptShowMs = 6000;
constexpr int cursorSize = 32;
constexpr int defaultWindowWidth = 1920;
constexpr int defaultWindowHeight = 1200;
constexpr uint64_t inspectorReply = 100;
// Replies to render-sync reads carry this base plus a generation, so stale replies are ignored.
constexpr uint64_t renderSyncReply = 1000;
// Sequential reads of a video-output property. Each one waits for the output thread, so the last
// reply cannot arrive before a draw (and any shader compile it needs) that was pending is done.
constexpr int renderSyncReads = 3;
// The startup hold wants this much buffered media before playback starts (or the whole file).
constexpr double startupBufferSeconds = 3.0;
// Upper bounds, so a missing signal can delay playback but never block it.
constexpr ULONGLONG settingsWaitMs = 8000;
constexpr ULONGLONG startupHoldMaxMs = 20000;
constexpr ULONGLONG resizeHoldMaxMs = 3000;
// osd-overlay id for the startup subtitle warm-up glyph.
constexpr const char* warmupOverlayId = "4242";

struct Shortcut {
    UINT key;
    const char* mpvKey;
    const char* command;
    bool repeats = false;
    bool shift = false;
    double seekBy = 0;  // relative seek in seconds, so the loading state can anticipate it
};

constexpr Shortcut shortcuts[] = {
    {'F', "f", "script-message lumex-native-fullscreen"},
    {VK_F11, "F11", "script-message lumex-native-fullscreen"},
    {VK_ESCAPE, "ESC", "script-message lumex-native-escape"},
    {VK_SPACE, "SPACE", "no-osd cycle pause"},
    {VK_LEFT, "LEFT", "no-osd seek -5 relative+exact", true, false, -5},
    {VK_RIGHT, "RIGHT", "no-osd seek 5 relative+exact", true, false, 5},
    {VK_DOWN, "DOWN", "no-osd add volume -5", true},
    {VK_UP, "UP", "no-osd add volume 5", true},
    {'I', "I", "script-message lumex-native-inspector", false, true},
    // Presses Skip Intro / Skip Credits / Up Next while one is offered.
    {'S', "s", "script-message lumex-native-skip"},
};

struct InfoRow {
    const wchar_t* label;
    const char* property = nullptr;
    const wchar_t* suffix = nullptr;
    double divisor = 1;
    int decimals = 0;
};

constexpr InfoRow infoRows[] = {
    {L"Video"},
    {L"Codec", "video-format"},
    {L"Width", "video-params/w", L" px"},
    {L"Height", "video-params/h", L" px"},
    {L"Frame rate", "container-fps", L" fps", 1, 2},
    {L"Video bitrate", "video-bitrate", L" Mbps", 1e6, 1},
    {L"Pixel format", "video-params/pixelformat"},
    {L"Hardware decoder", "hwdec-current"},
    {L"HDR & output"},
    {L"Dolby Vision profile", "current-tracks/video/dolby-vision-profile"},
    {L"Source primaries", "video-params/primaries"},
    {L"Source transfer", "video-params/gamma"},
    {L"Output primaries", "video-target-params/primaries"},
    {L"Output transfer", "video-target-params/gamma"},
    {L"Tone mapping", "tone-mapping"},
    {L"Source MaxCLL", "video-params/max-cll", L" nits"},
    {L"Source MaxFALL", "video-params/max-fall", L" nits"},
    {L"Output peak", "video-target-params/max-luma", L" nits"},
    {L"Text subtitle peak (nits)", "sub-hdr-peak"},
    {L"Image subtitle peak (nits)", "image-subs-hdr-peak"},
    {L"Audio"},
    {L"Codec", "audio-codec-name"},
    {L"Channels", "audio-params/hr-channels"},
    {L"Sample rate", "audio-params/samplerate", L" Hz"},
    {L"Audio bitrate", "audio-bitrate", L" kbps", 1000},
    {L"Language", "current-tracks/audio/lang"},
    {L"Output channels", "audio-out-params/hr-channels"},
    {L"Streaming"},
    {L"Player buffer", "demuxer-cache-duration", L" s", 1, 1},
    {L"Player cached data", "demuxer-cache-state/total-bytes", L" MiB", 1048576, 1},
    {L"Player read speed", "demuxer-cache-state/raw-input-rate", L" MiB/s", 1048576, 1},
    {L"Buffering", "paused-for-cache"},
    {L"Playback health"},
    {L"Dropped frames", "frame-drop-count"},
    {L"Decoder drops", "decoder-frame-drop-count"},
    {L"A/V sync", "avsync", L" s", 1, 3},
    {L"Display refresh", "display-fps", L" Hz", 1, 2},
    {L"Video renderer", "current-vo"},
};

std::wstring wideString(const char* text) {
    if (!text || !*text) return {};
    const auto size = MultiByteToWideChar(CP_UTF8, 0, text, -1, nullptr, 0);
    if (!size) return {};
    std::wstring result(size, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, text, -1, result.data(), size);
    result.pop_back();
    return result;
}

bool centerWindowedPlayer(HWND window, double aspect = static_cast<double>(defaultWindowWidth) / defaultWindowHeight) {
    MONITORINFO monitor{sizeof(MONITORINFO), {}, {}, 0};
    if (!GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor)) return false;
    const auto& work = monitor.rcWork;
    const int workWidth = work.right - work.left;
    const int workHeight = work.bottom - work.top;
    const int margin = MulDiv(12, GetDpiForWindow(window), 96);
    const int maxWidth = std::min(defaultWindowWidth, workWidth - 2 * margin);
    const int maxHeight = std::min(defaultWindowHeight, workHeight - 2 * margin);
    if (maxWidth <= 0 || maxHeight <= 0) return false;
    const double fittedWidth = std::min<double>(maxWidth, maxHeight * aspect);
    const int width = std::max(1, static_cast<int>(std::lround(fittedWidth)));
    const int height = std::max(1, static_cast<int>(std::lround(fittedWidth / aspect)));
    return SetWindowPos(window, nullptr, work.left + (workWidth - width) / 2,
        work.top + (workHeight - height) / 2, width, height, SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
}

struct Mpv {
    HMODULE library = nullptr;
    decltype(&mpv_create) create = nullptr;
    decltype(&mpv_initialize) initialize = nullptr;
    decltype(&mpv_set_option_string) setOption = nullptr;
    decltype(&mpv_observe_property) observe = nullptr;
    decltype(&mpv_get_property_async) getAsync = nullptr;
    decltype(&mpv_set_property_async) setAsync = nullptr;
    decltype(&mpv_command_async) command = nullptr;
    decltype(&mpv_wait_event) wait = nullptr;
    decltype(&mpv_set_wakeup_callback) wakeup = nullptr;
    decltype(&mpv_terminate_destroy) destroy = nullptr;

    template <typename Function>
    bool resolve(Function& function, const char* name) {
        const auto address = GetProcAddress(library, name);
        static_assert(sizeof(address) == sizeof(function));
        std::memcpy(&function, &address, sizeof(function));
        return function != nullptr;
    }

    bool load(const wchar_t* path) {
        library = LoadLibraryExW(path, nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
        return library && resolve(create, "mpv_create") && resolve(initialize, "mpv_initialize")
            && resolve(setOption, "mpv_set_option_string") && resolve(observe, "mpv_observe_property")
            && resolve(getAsync, "mpv_get_property_async") && resolve(setAsync, "mpv_set_property_async")
            && resolve(command, "mpv_command_async") && resolve(wait, "mpv_wait_event")
            && resolve(wakeup, "mpv_set_wakeup_callback") && resolve(destroy, "mpv_terminate_destroy");
    }

    ~Mpv() { if (library) FreeLibrary(library); }
};

// Subtitle brightness, in nits of subtitle white on an HDR output.
constexpr double kDefaultSubBrightness = 200.0;
constexpr double kMinSubBrightness = 80.0;
constexpr double kMaxSubBrightness = 1000.0;
// BT.2408 graphics white: the level HDR (PGS) subtitles are assumed to be authored at.
constexpr double kAuthoredImageSubWhite = 203.0;

// SMPTE ST 2084 (PQ) encode and decode, in nits.
double pqFromNits(double nits) {
    constexpr double m1 = 2610.0 / 16384, m2 = 2523.0 / 4096 * 128;
    constexpr double c1 = 3424.0 / 4096, c2 = 2413.0 / 4096 * 32, c3 = 2392.0 / 4096 * 32;
    const double y = std::pow(std::clamp(nits, 0.0, 10000.0) / 10000.0, m1);
    return std::pow((c1 + c2 * y) / (1 + c3 * y), m2);
}

double nitsFromPq(double signal) {
    constexpr double m1 = 2610.0 / 16384, m2 = 2523.0 / 4096 * 128;
    constexpr double c1 = 3424.0 / 4096, c2 = 2413.0 / 4096 * 32, c3 = 2392.0 / 4096 * 32;
    const double p = std::pow(std::clamp(signal, 0.0, 1.0), 1 / m2);
    return 10000.0 * std::pow(std::max(p - c1, 0.0) / (c2 - c3 * p), 1 / m1);
}

// Image subtitles (PGS) on HDR video are coded in PQ, so mpv's image-subs-hdr-peak is a tone-mapping
// ceiling, not a gain: below the display peak it changes nothing. A ceiling S above the display peak P
// stretches PQ signals linearly by P/S, so this picks S to bring an authored 203-nit white to `nits`.
// It can only dim: at or above the authored level the subtitles keep their own brightness.
double imageSubtitlePeak(double nits, double displayPeak) {
    const double peak = displayPeak > 0 ? displayPeak : 1000.0;
    const double neutral = std::max(peak, 1000.0); // mpv's default, or the display peak if higher
    if (nits >= kAuthoredImageSubWhite) return std::min(neutral, 10000.0);
    const double ceiling = nitsFromPq(pqFromNits(kAuthoredImageSubWhite) * pqFromNits(peak) / pqFromNits(nits));
    return std::clamp(ceiling, neutral, 10000.0);
}

struct Player {
    Mpv mpv;
    PlayerCaption caption;
    PlayerHud hud;
    mpv_handle* handle = nullptr;
    HWND window = nullptr;
    HWND video = nullptr;
    HWND inspector = nullptr;
    HWND loadingScreen = nullptr;
    // Lumex can start the player while the movie is still being confirmed; it stays hidden until shown.
    bool startHidden = false;
    HCURSOR hiddenCursor = nullptr;
    std::array<std::wstring, std::size(infoRows)> infoValues;
    std::vector<TrackItem> audioTracks;
    std::vector<TrackItem> subTracks;
    // Names the viewer gave tracks, by "audio:<id>" or "sub:<id>". Lumex stores them and sends them here.
    std::map<std::string, std::wstring> trackNames;
    std::string currentAid = "no";
    // Subtitle chooser. Selecting an embedded subtitle track makes mpv's demuxer drop its whole
    // read-ahead and re-read the movie from 10 s back, a stall of seconds on Drive. So at load the
    // slots stay as mpv picked them and the warm start/resume read-ahead is kept. The first time the
    // viewer picks Swedish it goes into the secondary slot (secondary-sid) while English stays in the
    // primary slot (sid), so English, Swedish and Off only change which slot is visible from then on.
    // Any other track still goes through the primary slot, with an exact seek. Mirrors syncSubtitles
    // in the macOS player.
    struct SubChoice {
        std::string id, language;
        bool external = false, forced = false, commentary = false, hearingImpaired = false, isDefault = false;
    };
    std::vector<SubChoice> subChoices;
    std::string visibleSub = "no";              // what the viewer sees; published as user-data/lumex-sub
    std::string requestedSub;                   // a choice that arrived before the slots were read
    std::string primarySlot = "no";             // sid, as last read or set
    std::string secondarySlot = "no";           // secondary-sid, as last read or set
    int subSlotReads = 0;
    bool subSlotsKnown = false;
    bool subResync = false;                     // re-reading the slots after a rejected change
    double volume = 100.0;
    bool muted = false;
    double subBrightness = kDefaultSubBrightness; // nits; published as user-data/lumex-sub-brightness
    bool subYellow = false;      // published as user-data/lumex-sub-yellow
    bool subBackground = false;  // published as user-data/lumex-sub-background
    bool sourceHdr = false;                       // video-params/gamma is PQ or HLG
    bool targetHdr = false;                       // video-target-params/gamma is PQ or HLG
    double targetPeak = 0;                        // video-target-params/max-luma, 0 when unknown
    ULONGLONG lastTick = 0;
    WINDOWPLACEMENT savedPlacement{sizeof(WINDOWPLACEMENT), 0, 0, {}, {}, {}};
    LONG_PTR savedStyle = 0;
    bool full = false;
    bool dragging = false;
    bool seekPending = false;
    int dragOffset = 0;
    bool loaded = false;
    bool minimized = false;
    bool buffering = false;
    // Seek in flight: from the moment the player (or a seek Lumex sends) asks for one until mpv
    // restarts playback. mpv keeps the old frame up meanwhile and paused-for-cache only turns on
    // later, if at all, so without this the player looks frozen while Drive serves the new spot.
    ULONGLONG seekPendingSince = 0;            // 0 when no seek is pending
    bool seekStarted = false;                  // mpv reported MPV_EVENT_SEEK for it
    bool seekUncached = false;                 // the target is outside what is already buffered
    double seekTarget = NAN;                   // NAN when unknown (seeks Lumex sends over IPC)
    std::vector<std::pair<double, double>> cachedRanges; // demuxer seekable-ranges
    SkipJoin skipJoin{};                       // quick repeated skips (native/skip-join.h)
    bool transportLoading = false;             // the HUD shows the loading spinner
    ULONGLONG loadingSeenAt = 0;
    bool resizing = false;
    bool useDefaultWindowSize = true;
    RECT resizeStart{};
    double videoAspect = 0;
    bool startupLoading = true;
    BOOL animateSpinner = TRUE;
    bool closing = false;
    bool cursorHidden = false;
    bool pointerActivity = false;
    bool pointerDown = false;
    bool pointerInPlayer = false;
    POINT lastPointer{};
    ULONGLONG lastActivity = 0;
    int displayedSecond = -1;
    double position = 0;
    bool positionCurrent = false;               // position has been reported for the file now loaded
    double duration = 0;
    const wchar_t* status = L"Loading…";
    FrameDriver driver;
    LARGE_INTEGER lastFrame{};
    glass::LayerSurface inspectorSurface;
    glass::Anim inspectorAnim;
    std::vector<PlayerHud::InspectorEntry> inspectorRows;
    glass::RemoteInfo remoteInfo;
    bool inspectorWanted = false;
    bool inspectorDirty = false;
    RECT inspectorCard{};
    BYTE inspectorPresented = 0;
    float spinnerAngle = 0.0f;
    float spinnerClock = 0.0f;
    glass::Anim loadingFade;
    bool paused = false;
    // Startup hold: each file loads paused behind the loading screen and starts only once its first
    // frame has been drawn, some media is buffered, and Lumex has restored the remembered tracks.
    // Otherwise audio starts while the video output is still compiling shaders, and the picture
    // freezes and then drops frames to catch up.
    bool startupHold = false;
    bool holdVideoReady = false;
    bool warmupShown = false;
    bool settingsPending = false; // user-data/lumex-settings-pending, set by Lumex before loadfile
    double cacheSeconds = 0;
    bool cacheIdle = false;
    ULONGLONG holdStartedAt = 0;
    ULONGLONG fileLoadedAt = 0;
    ULONGLONG firstFrameAt = 0;
    // Resize hold: the first draw at a new output size can compile new scaling shaders.
    bool resizeHold = false;
    bool resizeSawChange = false;
    ULONGLONG resizeHoldStartedAt = 0;
    ULONGLONG lastOsdResize = 0;
    std::vector<uint64_t> drawnSizes;
    // Render sync: a short chain of reads that each wait for the video output thread.
    uint64_t renderSyncGeneration = 0;
    int renderSyncLeft = 0;
    bool renderSynced = false;
    ULONGLONG renderSyncStartedAt = 0;
    ULONGLONG renderSyncedAt = 0;

    ~Player() {
        driver.stop();
        if (handle) {
            mpv.wakeup(handle, nullptr, nullptr);
            mpv.destroy(handle);
        }
        if (window) DestroyWindow(window);
        if (hiddenCursor) DestroyCursor(hiddenCursor);
    }

    void syncHudInspector() {
        std::vector<PlayerHud::InspectorEntry> rows;
        rows.reserve(std::size(infoRows));
        for (size_t i = 0; i < std::size(infoRows); ++i) {
            rows.push_back({infoRows[i].label, infoRows[i].property == nullptr, infoValues[i]});
        }
        inspectorRows = rows;
        hud.setInspectorRows(std::move(rows));
        inspectorDirty = true;
        driver.request();
    }

    void layout() {
        RECT area{};
        GetClientRect(window, &area);
        MoveWindow(video, 0, 0, area.right, area.bottom, TRUE);
        if (resizing) {
            SetWindowPos(loadingScreen, HWND_TOP, 0, 0, area.right, area.bottom, SWP_NOACTIVATE);
            return;
        }
        hud.layout(full);
        layoutInspector(HWND_TOP, 0);
        SetWindowPos(loadingScreen, HWND_TOP, 0, 0, area.right, area.bottom, SWP_NOACTIVATE);
        caption.layout(full);
    }

    // The Shift+I card sits top-right, below the caption bar when windowed. It is a layered window
    // slightly larger than the card so the soft shadow isn't clipped.
    void layoutInspector(HWND after, UINT flags) {
        RECT area{};
        GetClientRect(window, &area);
        const int dpi = GetDpiForWindow(window);
        const auto px = [dpi](int value) { return MulDiv(value, dpi, 96); };
        const int topOffset = full ? px(16) : px(48);
        const int infoWidth = std::min(static_cast<int>(area.right) - px(32), px(640));
        const int infoHeight = std::min(static_cast<int>(area.bottom) - topOffset - px(140),
            px(glass::infoCardHeightFor(remoteInfo)));
        const int margin = px(28);
        if (infoWidth > 0 && infoHeight > 0) {
            inspectorCard = {margin, margin, margin + infoWidth, margin + infoHeight};
            SetWindowPos(inspector, after, area.right - infoWidth - px(16) - margin, topOffset - margin,
                infoWidth + margin * 2, infoHeight + margin * 2, SWP_NOACTIVATE | flags);
            inspectorSurface.resize(infoWidth + margin * 2, infoHeight + margin * 2);
            inspectorDirty = true;
        }
    }

    // An empty host removes the remote section again.
    void setRemoteInfo(glass::RemoteInfo next) {
        if (next.host == remoteInfo.host && next.connection == remoteInfo.connection) return;
        const bool toggled = next.host.empty() != remoteInfo.host.empty();
        remoteInfo = std::move(next);
        hud.setRemoteInfo(remoteInfo);
        // A resize in progress lays the card out again when it ends.
        if (toggled && !resizing) layoutInspector(nullptr, SWP_NOZORDER);
        inspectorDirty = true;
        driver.request();
    }

    // Values are untrusted: anything malformed or out of range leaves the section as it was.
    void onRemoteConnection(const mpv_event_client_message& message) {
        if (message.num_args == 2 && std::strcmp(message.args[1], "hide") == 0) {
            setRemoteInfo({});
            return;
        }
        if (message.num_args != 6 || std::strcmp(message.args[1], "show") != 0) return;
        const bool reconnecting = std::strcmp(message.args[3], "reconnecting") == 0;
        if (!reconnecting && std::strcmp(message.args[3], "connected") != 0) return;
        const auto number = [](const char* text, double max, double& out) {
            out = NAN; // empty: not known
            if (!*text) return true;
            char* end = nullptr;
            out = std::strtod(text, &end);
            return *end == '\0' && !std::isnan(out) && remoteNumberValid(out, max);
        };
        double bits = NAN;
        double latency = NAN;
        if (!number(message.args[4], REMOTE_MAX_BITS_PER_SECOND, bits) ||
            !number(message.args[5], REMOTE_MAX_LATENCY_MS, latency)) return;
        char host[REMOTE_HOST_TEXT_BYTES];
        if (!remoteHostText(host, message.args[2])) return;
        char connection[REMOTE_CONNECTION_TEXT_BYTES];
        remoteConnectionText(connection, reconnecting, bits, latency);
        setRemoteInfo({wideString(host), wideString(connection)});
    }

    void paintInspector() {
        using namespace Gdiplus;
        inspectorDirty = false;
        if (!inspectorSurface.ready()) return;
        const int w = inspectorSurface.w();
        const int h = inspectorSurface.h();
        const float dpi = std::max<UINT>(96, GetDpiForWindow(window)) / 96.0f;
        Bitmap bitmap(w, h, w * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(inspectorSurface.bits()));
        Graphics g(&bitmap);
        g.SetCompositingMode(CompositingModeSourceCopy);
        const SolidBrush clear(Color(0, 0, 0, 0));
        g.FillRectangle(&clear, 0, 0, w, h);
        g.SetCompositingMode(CompositingModeSourceOver);
        g.SetSmoothingMode(SmoothingModeAntiAlias);
        g.SetPixelOffsetMode(PixelOffsetModeHalf);
        g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
        const RectF card = glass::toRectF(inspectorCard);
        glass::GlassStyle style;
        style.fill = 0.96f;
        glass::paintGlass(g, card, 10.0f * dpi, dpi, style);
        glass::paintInfoRows(g, card, dpi, inspectorRows, remoteInfo, 243, 168, 1.0f);
        inspectorSurface.present(inspector, nullptr, glass::alphaByte(glass::smoothstep(inspectorAnim.v)), true);
        inspectorPresented = glass::alphaByte(glass::smoothstep(inspectorAnim.v));
    }

    // Advances the card's fade. Returns true while it still needs frames.
    bool tickInspector(float dt) {
        if (resizing) return false;
        inspectorAnim.set(inspectorWanted ? 1.0f : 0.0f, !animateSpinner);
        const bool moving = inspectorAnim.step(dt, 16.0f);
        if (inspectorWanted || inspectorAnim.v > 0.0f) {
            if (!IsWindowVisible(inspector)) ShowWindow(inspector, SW_SHOWNOACTIVATE);
            if (inspectorDirty) {
                paintInspector();
            } else if (moving) {
                const BYTE alpha = glass::alphaByte(glass::smoothstep(inspectorAnim.v));
                if (alpha != inspectorPresented) {
                    inspectorSurface.present(inspector, nullptr, alpha, false);
                    inspectorPresented = alpha;
                }
            }
        } else if (IsWindowVisible(inspector)) {
            ShowWindow(inspector, SW_HIDE);
        }
        return inspectorAnim.busy();
    }

    // One animation step for everything that moves in the player chrome.
    void animate() {
        LARGE_INTEGER now{};
        QueryPerformanceCounter(&now);
        static const LONGLONG frequency = [] {
            LARGE_INTEGER f{};
            QueryPerformanceFrequency(&f);
            return f.QuadPart;
        }();
        float dt = lastFrame.QuadPart
            ? std::min(0.1f, static_cast<float>(now.QuadPart - lastFrame.QuadPart) / static_cast<float>(frequency))
            : 1.0f / 60.0f;
        // After a rest nothing was moving, so the time since the last step (up to a calm 250 ms
        // controls tick) is not animation time: start the new fade or hover one frame in instead
        // of jumping ahead by the whole gap.
        if (!chromeAnimating) dt = std::min(dt, 1.0f / 120.0f);
        lastFrame = now;
        const bool timing = watchingStart();
        ULONGLONG mark = GetTickCount64();
        const auto lap = [&](const char* what) {
            const ULONGLONG at = GetTickCount64();
            if (timing && at - mark >= 40) noteSlowStep(what, at - mark);
            mark = at;
        };
        hud.lastRenderMs = hud.lastPresentMs = hud.lastShowMs = 0;
        bool more = hud.tick(dt);
        if (timing && GetTickCount64() - mark >= 40) {
            char what[96]{};
            std::snprintf(what, sizeof(what), "controls (render %llums, present %llums, show %llums)",
                static_cast<unsigned long long>(hud.lastRenderMs), static_cast<unsigned long long>(hud.lastPresentMs),
                static_cast<unsigned long long>(hud.lastShowMs));
            lap(what);
        } else mark = GetTickCount64();
        caption.setFade(hud.fade());
        more |= caption.tick(dt);
        lap("caption");
        more |= tickInspector(dt);
        lap("inspector");
        more |= tickLoading(dt);
        lap("loading screen");
        chromeAnimating = more;
        if (more) driver.request(); else driver.idle();
    }

    bool chromeAnimating = false;     // the last animate() still had frames to produce
    ULONGLONG lastDriverFrame = 0;

    void onFrame() {
        driver.handled();
        const ULONGLONG previousFrame = lastDriverFrame;
        lastDriverFrame = GetTickCount64();
        // The spinner steps on these frames. A gap while the UI thread kept running means the
        // compositor (DwmFlush) held them back; reported once frames resume. A window that was
        // just shown has no previous loading frame to compare with.
        if (previousFrame && loadingFrameSeen) watchLoadingStall("spinner frames", lastDriverFrame - previousFrame);
        // Only while loading: once the movie plays full screen, Windows can hand the screen to the
        // video and stop composing, which pauses these frames without anything being wrong.
        loadingFrameSeen = startupLoading && IsWindowVisible(window);
        watchCompositor();
        if (!closing) animate();
    }

    // Diagnostics for a frozen loading spinner, in Lumex's playback trace as "player hold: ...".
    bool loadingFrameSeen = false;
    DWM_FRAME_COUNT lastComposed = 0;
    ULONGLONG composedAt = 0;

    // DWM's count of composed desktop frames: when it stops while the spinner is still being
    // drawn, Windows is not putting the new spinner frames on screen.
    void watchCompositor() {
        if (!startupLoading || !IsWindowVisible(window)) { lastComposed = 0; return; }
        DWM_TIMING_INFO timing{};
        timing.cbSize = sizeof(timing);
        if (FAILED(DwmGetCompositionTimingInfo(nullptr, &timing))) return;
        const ULONGLONG now = GetTickCount64();
        if (timing.cFrame != lastComposed) {
            if (lastComposed) watchLoadingStall("desktop composition", now - composedAt);
            lastComposed = timing.cFrame;
            composedAt = now;
        }
    }

    ULONGLONG lastUiTick = 0;
    int loadingStallReports = 0;

    // The start watch also runs for a while after the release: the picture can stall as the
    // loading screen fades and the movie unpauses.
    ULONGLONG watchUntil = 0;
    bool watchingStart() const { return startupLoading || GetTickCount64() < watchUntil; }

    void watchLoadingStall(const char* what, ULONGLONG gap) {
        if (!watchingStart() || gap < 120 || loadingStallReports >= 12 || !IsWindowVisible(window)) return;
        ++loadingStallReports;
        char text[200]{};
        std::snprintf(text, sizeof(text), "loading stall: %s paused %llums (%s, %s)", what,
            static_cast<unsigned long long>(gap), startupHold ? "hold" : startupLoading ? "no hold" : "after release",
            !firstFrameAt ? "before first frame" : renderSynced ? "frame drawn" : "drawing first frame");
        report(text);
    }

    // Called on every controls-timer tick: a gap here means the UI thread itself was blocked.
    void noteUiTick() {
        const ULONGLONG now = GetTickCount64();
        if (lastUiTick && controlsTimerMs == controlsActiveMs) watchLoadingStall("ui thread", now - lastUiTick);
        lastUiTick = now;
    }

    bool tickLoading(float dt) {
        bool more = false;
        if (loadingFade.step(dt, 11.0f)) {
            const ULONGLONG start = GetTickCount64();
            SetLayeredWindowAttributes(loadingScreen, 0, glass::alphaByte(loadingFade.v), LWA_ALPHA);
            if (watchingStart() && GetTickCount64() - start >= 40) noteSlowStep("loading fade alpha", GetTickCount64() - start);
            more = true;
            if (loadingFade.v <= 0.0f) {
                const ULONGLONG hideStart = GetTickCount64();
                ShowWindow(loadingScreen, SW_HIDE);
                if (watchingStart() && GetTickCount64() - hideStart >= 40) noteSlowStep("loading hide", GetTickCount64() - hideStart);
            }
        }
        if (IsWindowVisible(loadingScreen)) {
            spinnerClock += dt;
            if (animateSpinner) spinnerAngle = std::fmod(spinnerAngle + dt * 300.0f, 360.0f);
            RECT area{};
            GetClientRect(loadingScreen, &area);
            const int half = MulDiv(30, GetDpiForWindow(window), 96);
            const RECT spinner{area.right / 2 - half, area.bottom / 2 - half, area.right / 2 + half, area.bottom / 2 + half};
            RedrawWindow(loadingScreen, &spinner, nullptr, RDW_INVALIDATE | RDW_UPDATENOW);
            more = true;
        }
        return more;
    }

    bool isOverVideo(POINT pointer, HWND target) const {
        if (!video || !target) return false;
        if (target == video || IsChild(video, target)) return true;
        // The cursor can resolve to the player frame over the embedded video.
        RECT bounds{};
        return target == window && GetWindowRect(video, &bounds) && PtInRect(&bounds, pointer);
    }

    void setCursorHidden(bool hidden) {
        if (cursorHidden == hidden) return;
        cursorHidden = hidden;
        POINT pointer{};
        if (GetCursorPos(&pointer) && isOverVideo(pointer, WindowFromPoint(pointer))) {
            SetCursor(hidden ? hiddenCursor : reinterpret_cast<HCURSOR>(GetClassLongPtrW(window, GCLP_HCURSOR)));
        }
    }

    void wakeControls() {
        if (resizing) return;
        lastActivity = GetTickCount64();
        setCursorHidden(false);
        if (!startupLoading) {
            hud.setHudTargetVisible(true);
            caption.setHudVisible(true);
        }
        nudgeControls();
    }

    UINT controlsTimerMs = 0;  // 0: stopped

    void setControlsTimer(UINT ms) {
        if (closing || ms == controlsTimerMs) return;
        controlsTimerMs = ms;
        lastUiTick = 0;  // a rate change is not a stall
        if (ms) SetTimer(window, controlsTimer, ms, nullptr);
        else KillTimer(window, controlsTimer);
    }

    // Input or a state change: poll at full rate until the next tick decides again.
    void nudgeControls() { setControlsTimer(controlsActiveMs); }

    void scheduleControls() {
        if (startupHold || resizeHold) { setControlsTimer(controlsActiveMs); return; }
        if (!IsWindowVisible(window) || IsIconic(window)) {
            setControlsTimer(loaded ? controlsCalmMs : 0);
            return;
        }
        const bool busy = startupLoading || GetTickCount64() < watchUntil || transportLoading || buffering || seekPendingSince || resizing
            || hud.isHudTargetVisible() || hud.fade() > 0.0f || hud.isPopupOpen() || hud.isDragging()
            || hud.isUpNextVisible() || pointerDown;
        setControlsTimer(busy ? controlsActiveMs : controlsCalmMs);
    }

    void hideControls() {
        hud.setHudTargetVisible(false);
        caption.setHudVisible(false);
    }

    void showLoadingScreen(bool show) {
        startupLoading = show;
        if (show) {
            spinnerClock = 0.0f;
            loadingFade.set(1.0f, true);
            SetLayeredWindowAttributes(loadingScreen, 0, 255, LWA_ALPHA);
            SetWindowPos(loadingScreen, HWND_TOP, 0, 0, 0, 0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            hideControls();
            caption.layout(full || resizing);
        } else {
            // Fade the black canvas out over the first frames instead of cutting to the picture.
            loadingFade.set(0.0f, !animateSpinner);
            if (!animateSpinner) ShowWindow(loadingScreen, SW_HIDE);
        }
        wakeControls();
        driver.request();
    }

    void updateControls() {
        if (closing || resizing) return;
        updateLoading();
        // While the frame driver is animating it already steps the chrome on the display's
        // refresh; a second step from this timer would repaint and present off that cadence.
        // A driver that stopped delivering frames still gets covered here.
        if (!driver.animating() || GetTickCount64() - lastDriverFrame > 100) animate();
        if (startupLoading) return;
        POINT pointer{};
        if (!GetCursorPos(&pointer)) return;
        const bool moved = pointer.x != lastPointer.x || pointer.y != lastPointer.y;
        lastPointer = pointer;
        const bool active = GetForegroundWindow() == window;
        const HWND target = active ? WindowFromPoint(pointer) : nullptr;
        const bool inPlayer = target && (target == window || IsChild(window, target));
        const bool leftPlayer = pointerInPlayer && !inPlayer;
        pointerInPlayer = inPlayer;
        const bool pressed = inPlayer && (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0;
        const bool clicked = pressed && !pointerDown;
        pointerDown = pressed;
        if (inPlayer && (moved || clicked)) {
            pointerActivity = true;
            wakeControls();
        }
        // Keep the loading spinner on screen until the picture moves again.
        if (transportLoading) {
            wakeControls();
            return;
        }
        // Keep the in-player Up Next row and pointer visible until the viewer picks or dismisses it.
        if (hud.isUpNextVisible()) {
            wakeControls();
            setCursorHidden(false);
            return;
        }
        if (leftPlayer && !hud.isDragging() && !hud.isPopupOpen()) {
            hideControls();
            setCursorHidden(false);
            return;
        }
        if (!loaded || buffering || hud.isDragging() || hud.isPopupOpen()) {
            if (inPlayer || hud.isDragging() || hud.isPopupOpen()) wakeControls();
            return;
        }
        const bool hover = pointerActivity && (hud.containsPoint(pointer) || caption.contains(target));
        // wakeControls() above may have stamped lastActivity after `now` was read. An unsigned
        // subtraction would then wrap to a huge value and hide the controls for a tick, which
        // flickers the HUD and caption while the pointer moves over the video.
        const ULONGLONG current = GetTickCount64();
        const bool idle = !hover && current >= lastActivity && current - lastActivity >= controlsIdleMs;
        if (idle) hideControls();
        const HWND cursorTarget = idle && active ? WindowFromPoint(pointer) : nullptr;
        setCursorHidden(isOverVideo(pointer, cursorTarget));
    }

    void sampleInspector() {
        if (!loaded || !handle) return;
        for (size_t i = 0; i < std::size(infoRows); ++i) {
            const auto& row = infoRows[i];
            if (row.property) mpv.getAsync(handle, inspectorReply + i, row.property,
                row.suffix ? MPV_FORMAT_DOUBLE : MPV_FORMAT_STRING);
        }
    }

    void toggleInspector() {
        if (resizing) return;
        if (hud.activePopup() == PlayerHud::PopupKind::Info) {
            hud.closePopup();
            return;
        }
        inspectorWanted = !inspectorWanted;
        if (inspectorWanted) {
            inspectorDirty = true;
            sampleInspector();
            SetTimer(window, inspectorTimer, 500, nullptr);
        } else {
            KillTimer(window, inspectorTimer);
        }
        driver.request();
    }

    void updateInfo(const mpv_event& event) {
        const bool infoVisible = inspectorWanted || hud.activePopup() == PlayerHud::PopupKind::Info;
        if (!infoVisible || !loaded) return;
        const auto i = event.reply_userdata - inspectorReply;
        const auto* property = static_cast<const mpv_event_property*>(event.data);
        const auto& row = infoRows[i];
        std::wstring value;
        if (event.error >= 0 && property && property->data) {
            if (row.suffix) {
                wchar_t text[64]{};
                const double number = *static_cast<const double*>(property->data);
                std::swprintf(text, std::size(text), L"%.*f%ls", row.decimals, number / row.divisor, row.suffix);
                value = text;
            } else {
                value = wideString(*static_cast<char* const*>(property->data));
            }
        }
        if (value == infoValues[i]) return;
        infoValues[i] = std::move(value);
        inspectorDirty = true;
        driver.request();
        syncHudInspector();
    }

    bool keyboardMessage(const MSG& message) {
        // [ and ] mark where the intro ends and the credits start. Matched by character, so layouts
        // that type them with AltGr (Swedish, German) work too. Lumex saves them and confirms.
        if (handle && !hud.isRenaming() && message.message == WM_CHAR && (message.wParam == L'[' || message.wParam == L']')) {
            notifyLumex("lumex-mark", message.wParam == L'[' ? "intro-end" : "credits-start");
            wakeControls();
            return true;
        }
        if (!handle || (message.message != WM_KEYDOWN && message.message != WM_KEYUP)) return false;
        const bool ctrl = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
        const bool alt = (GetKeyState(VK_MENU) & 0x8000) != 0;
        const bool shift = (GetKeyState(VK_SHIFT) & 0x8000) != 0;
        if (ctrl && !alt && !shift && message.wParam == 'W') {
            if (message.message == WM_KEYDOWN && !(message.lParam & (1L << 30))) PostMessageW(window, WM_CLOSE, 0, 0);
            return true;
        }
        if (message.message == WM_KEYDOWN) wakeControls();
        if (hud.isRenaming()) return hud.renameKey(message);
        if (ctrl || alt) return false;
        if (hud.isUpNextVisible() && !shift) {
            const bool isDown = message.message == WM_KEYDOWN;
            const bool repeat = (message.lParam & (1L << 30)) != 0;
            if (message.wParam == VK_LEFT || message.wParam == VK_RIGHT) {
                if (isDown) hud.moveUpNextSelection(message.wParam == VK_LEFT ? -1 : 1);
                return true;
            }
            if (message.wParam == VK_RETURN) {
                if (isDown && !repeat) hud.activateSelectedUpNext();
                return true;
            }
            if (message.wParam == VK_ESCAPE) {
                if (isDown && !repeat) notifyLumex("lumex-up-next-dismiss");
                return true;
            }
            if (message.wParam == VK_SPACE && hud.isUpNextEnded()) return true;
        }
        for (const auto& shortcut : shortcuts) {
            if (shortcut.key != message.wParam || shortcut.shift != shift) continue;
            // The startup hold owns pause until the movie starts.
            if (startupHold && shortcut.key == VK_SPACE) return true;
            if (message.message == WM_KEYDOWN && (shortcut.repeats || !(message.lParam & (1L << 30)))) {
                if (shortcut.seekBy != 0 && loaded && joinSkip(shortcut.seekBy)) return true;
                const char* args[] = {"keypress", shortcut.mpvKey, nullptr};
                mpv.command(handle, 0, args);
            }
            return true;
        }
        return false;
    }

    bool fitDefaultWindow() {
        if (!useDefaultWindowSize || videoAspect <= 0 || !centerWindowedPlayer(window, videoAspect)) return false;
        useDefaultWindowSize = false;
        return true;
    }

    void notifyLumex(const char* name, const char* value = nullptr) {
        if (!handle) return;
        const char* args[] = {"script-message", name, value, nullptr};
        mpv.command(handle, 0, args);
    }

    void toggleFullscreen() {
        const auto style = GetWindowLongPtrW(window, GWL_STYLE);
        const auto visible = style & WS_VISIBLE;
        if (full) {
            SetWindowLongPtrW(window, GWL_STYLE, (savedStyle & ~static_cast<LONG_PTR>(WS_VISIBLE)) | visible);
            if (!fitDefaultWindow()) {
                SetWindowPlacement(window, &savedPlacement);
                SetWindowPos(window, nullptr, 0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);
            }
        } else {
            MONITORINFO monitor{sizeof(MONITORINFO), {}, {}, 0};
            if (!GetWindowPlacement(window, &savedPlacement) ||
                !GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor)) return;
            const auto& bounds = monitor.rcMonitor;
            savedStyle = style;
            if (!visible) savedPlacement.showCmd = SW_SHOWNORMAL;
            SetWindowLongPtrW(window, GWL_STYLE, WS_POPUP | visible | WS_CLIPCHILDREN);
            SetWindowPos(window, HWND_TOP, bounds.left, bounds.top, bounds.right - bounds.left,
                bounds.bottom - bounds.top, SWP_FRAMECHANGED);
        }
        full = !full;
        const auto corners = full ? DWMWCP_DONOTROUND : DWMWCP_ROUND;
        DwmSetWindowAttribute(window, DWMWA_WINDOW_CORNER_PREFERENCE, &corners, sizeof(corners));
        layout();
        beginResizeHold();
    }

    void setPause(bool pause) {
        if (!handle) return;
        const char* args[] = {"set", "pause", pause ? "yes" : "no", nullptr};
        mpv.command(handle, 0, args);
    }

    void noteSlowStep(const char* what, ULONGLONG took) {
        if (loadingStallReports >= 12) return;
        ++loadingStallReports;
        char text[200]{};
        std::snprintf(text, sizeof(text), "loading stall: %s took %llums (%s)", what, static_cast<unsigned long long>(took),
            startupHold ? "hold" : startupLoading ? "no hold" : "after release");
        report(text);
    }

    // A single message that holds the UI thread around the start, by window class and message.
    void noteSlowMessage(const MSG& message, ULONGLONG took) {
        if (took < 50 || !watchingStart() || loadingStallReports >= 12) return;
        ++loadingStallReports;
        wchar_t type[64]{};
        if (message.hwnd) GetClassNameW(message.hwnd, type, 64);
        char name[64]{};
        WideCharToMultiByte(CP_UTF8, 0, type, -1, name, sizeof(name) - 1, nullptr, nullptr);
        char text[200]{};
        std::snprintf(text, sizeof(text), "loading stall: message 0x%04x to %s took %llums (%s)", message.message,
            name[0] ? name : "thread", static_cast<unsigned long long>(took),
            startupHold ? "hold" : startupLoading ? "no hold" : "after release");
        report(text);
    }

    void report(const char* text) {
        if (!handle) return;
        const char* args[] = {"script-message", "lumex-hold", text, nullptr};
        mpv.command(handle, 0, args);
    }

    uint64_t videoSize() const {
        RECT area{};
        GetClientRect(video, &area);
        return (static_cast<uint64_t>(area.right) << 32) | static_cast<uint32_t>(area.bottom);
    }

    bool sizeDrawn(uint64_t size) const {
        return std::find(drawnSizes.begin(), drawnSizes.end(), size) != drawnSizes.end();
    }

    void markSizeDrawn() {
        const auto size = videoSize();
        if (!sizeDrawn(size)) drawnSizes.push_back(size);
    }

    void startRenderSync() {
        if (!handle) return;
        renderSynced = false;
        renderSyncLeft = renderSyncReads;
        renderSyncStartedAt = GetTickCount64();
        mpv.getAsync(handle, renderSyncReply + ++renderSyncGeneration, "vo-passes", MPV_FORMAT_NODE);
    }

    void onRenderSyncReply(uint64_t generation) {
        if (generation != renderSyncGeneration || renderSyncLeft <= 0) return;
        if (--renderSyncLeft > 0) {
            mpv.getAsync(handle, renderSyncReply + renderSyncGeneration, "vo-passes", MPV_FORMAT_NODE);
        } else {
            renderSynced = true;
            renderSyncedAt = GetTickCount64();
            tickHolds();
        }
    }

    void cancelRenderSync() {
        ++renderSyncGeneration;
        renderSyncLeft = 0;
        renderSynced = false;
    }

    void showWarmup(bool show) {
        if (!handle || warmupShown == show) return;
        warmupShown = show;
        // Draws a near-invisible subtitle-style glyph while the hold has the movie paused, so the
        // text-overlay pipeline is built now instead of when the first subtitle appears. Alpha FE,
        // not FF: libass skips fully transparent glyphs.
        const char* draw[] = {"osd-overlay", warmupOverlayId, "ass-events",
            "{\\an5\\fnInter\\fs48\\alpha&HFE&}Lumex", nullptr};
        const char* clear[] = {"osd-overlay", warmupOverlayId, "none", "", nullptr};
        mpv.command(handle, 0, show ? draw : clear);
    }

    void setStarting(bool starting) {
        if (!handle) return;
        const char* args[] = {"set", "user-data/lumex-starting", starting ? "yes" : "no", nullptr};
        mpv.command(handle, 0, args);
    }

    void beginStartupHold() {
        startupHold = true;
        loadingStallReports = 0;
        holdVideoReady = false;
        cacheSeconds = 0;
        cacheIdle = false;
        holdStartedAt = GetTickCount64();
        fileLoadedAt = 0;
        firstFrameAt = 0;
        renderSyncedAt = 0;
        resizeHold = false;
        cancelRenderSync();
        setPause(true);
        setStarting(true);
    }

    void endStartupHold(const char* reason) {
        if (!startupHold) return;
        startupHold = false;
        cancelRenderSync();
        showWarmup(false);
        const ULONGLONG now = GetTickCount64();
        char text[200]{};
        std::snprintf(text, sizeof(text),
            "startup released (%s) after %llums; frame drawn %llums after first playback-restart; buffer %.1fs%s%s",
            reason, now - holdStartedAt, firstFrameAt && renderSyncedAt >= firstFrameAt
                ? static_cast<unsigned long long>(renderSyncedAt - firstFrameAt) : 0ULL,
            cacheSeconds, cacheIdle ? " (idle)" : "", settingsPending ? "; settings still pending" : "");
        // Unpause before reporting, so the trace line follows the change it describes.
        if (loaded) {
            markSizeDrawn();
            setPause(false);
        }
        setStarting(false);
        report(text);
        watchUntil = GetTickCount64() + 2500;
        if (startupLoading && loaded) showLoadingScreen(false);
    }

    void beginResizeHold() {
        if (!handle || !loaded || paused || startupHold || resizeHold || videoAspect <= 0) return;
        if (sizeDrawn(videoSize())) return;
        resizeHold = true;
        resizeSawChange = false;
        resizeHoldStartedAt = GetTickCount64();
        cancelRenderSync();
        setPause(true);
    }

    void endResizeHold(const char* reason) {
        if (!resizeHold) return;
        resizeHold = false;
        cancelRenderSync();
        markSizeDrawn();
        // The viewer may have paused during the hold; only undo the hold's own pause.
        if (paused) setPause(false);
        RECT area{};
        GetClientRect(video, &area);
        char text[160]{};
        std::snprintf(text, sizeof(text), "resize to %ldx%ld released (%s) after %llums", area.right, area.bottom,
            reason, GetTickCount64() - resizeHoldStartedAt);
        report(text);
    }

    void tickHolds() {
        if (!handle) return;
        const ULONGLONG now = GetTickCount64();
        if (startupHold) {
            if (!loaded || !holdVideoReady) {
                // A file that never shows a frame still plays rather than waiting forever.
                if (loaded && now - holdStartedAt >= startupHoldMaxMs) endStartupHold("timeout");
                return;
            }
            if (!renderSynced && renderSyncLeft == 0) {
                showWarmup(true);
                startRenderSync();
                return;
            }
            const bool buffered = cacheIdle || cacheSeconds >= startupBufferSeconds;
            const bool settled = !settingsPending || now - fileLoadedAt >= settingsWaitMs;
            if (renderSynced && buffered && settled) endStartupHold("ready");
            else if (now - holdStartedAt >= startupHoldMaxMs) endStartupHold("timeout");
            return;
        }
        if (resizeHold) {
            if (now - resizeHoldStartedAt >= resizeHoldMaxMs) {
                endResizeHold("timeout");
                return;
            }
            // Wait for the video output to take the new size and settle, then for it to draw.
            const bool settledResize = resizeSawChange ? now - lastOsdResize >= 150 : now - resizeHoldStartedAt >= 500;
            if (!renderSynced && renderSyncLeft == 0 && settledResize) startRenderSync();
            else if (renderSynced) endResizeHold("drawn");
        }
    }

    void refresh() {
        hud.setLoaded(loaded);
        if (!loaded || !handle || hud.isDragging() || duration <= 0) return;
        // While a seek is pending, show where it is going rather than the frozen old position.
        if (seekPendingSince && std::isfinite(seekTarget)) hud.setTime(std::clamp(seekTarget, 0.0, duration), duration);
        else if (!seekPending) hud.setTime(std::clamp(position, 0.0, duration), duration);
    }

    bool isBuffered(double target) const {
        for (const auto& range : cachedRanges)
            if (target >= range.first && target <= range.second - 0.5) return true;
        return false;
    }

    // Called as the player issues a seek, so the loading state can show before mpv even starts it.
    // A target outside the buffered ranges, or a buffer drop, will need Drive: show it at once.
    void anticipateSeek(double target, bool uncached) {
        seekPendingSince = GetTickCount64();
        seekStarted = false;
        seekTarget = target;
        seekUncached = uncached || (std::isfinite(target) && !isBuffered(target));
        refresh();
        updateLoading();
        nudgeControls();
    }

    // mpv stacks relative seeks on the one still in flight, so start from its target.
    double relativeSeekBase() const {
        if (seekPendingSince) return seekTarget;
        return positionCurrent ? position : NAN;
    }

    void clearPendingSeek() {
        seekPendingSince = 0;
        seekStarted = false;
        seekUncached = false;
        seekTarget = NAN;
    }

    void dropWaitingSkip() {
        KillTimer(window, skipTimer);
        skipJoin.waiting = false;
    }

    // Joins quick skips. False means the caller sends this one itself, as a relative seek.
    bool joinSkip(double delta) {
        const double base = relativeSeekBase();
        if (startupHold) {
            anticipateSeek(base + delta, false);
            return false;
        }
        const double target = skipJoinTarget(&skipJoin, base, delta, duration);
        const bool loading = seekPendingSince && seekUncached;
        const auto action = skipJoinPress(&skipJoin, GetTickCount64() / 1000.0, target, isBuffered(target), loading);
        // The clock and spinner show the new spot at once, also while the skip waits.
        anticipateSeek(target, false);
        if (action == SkipWait) SetTimer(window, skipTimer, static_cast<UINT>(SKIP_JOIN_SECONDS * 1000), nullptr);
        else if (action == SkipSendTarget) sendJoinedSkip();
        return action != SkipSendRelative;
    }

    void sendJoinedSkip() {
        dropWaitingSkip();
        if (!handle || !loaded) return;
        char val[32]{};
        std::snprintf(val, sizeof(val), "%.3f", skipJoin.target);
        anticipateSeek(skipJoin.target, false);
        const char* args[] = {"seek", val, "absolute+exact", nullptr};
        if (mpv.command(handle, seekCommand, args) < 0) clearPendingSeek();
    }

    // mpv shows a frame again. While a newer seek is still to come, the clock stays on its target.
    void seekFinished() {
        if (skipJoin.waiting || (seekPendingSince && std::isfinite(seekTarget) && !seekStarted)) return;
        // time-pos follows a moment later; a quick skip must not count from the old position.
        if (seekPendingSince && std::isfinite(seekTarget)) position = seekTarget;
        clearPendingSeek();
    }

    bool seekLoading() {
        if (!seekPendingSince) return false;
        const ULONGLONG age = GetTickCount64() - seekPendingSince;
        // A command mpv rejected or never started must not leave the spinner turning.
        if (!seekStarted && age > 1500) {
            clearPendingSeek();
            return false;
        }
        // Seeks within the buffer usually land in well under 0.2 s; don't flash the spinner for those.
        return seekUncached || age > 200;
    }

    // The startup hold has its own loading screen; this covers seeks and refills once playing.
    void updateLoading() {
        const ULONGLONG now = GetTickCount64();
        const bool loading = loaded && !startupLoading && (buffering || seekLoading());
        if (loading) loadingSeenAt = now;
        // Short gaps (a seek landing just before paused-for-cache turns on) keep the spinner
        // instead of flicking the buttons back and straight out again.
        const bool show = loading || (transportLoading && now - loadingSeenAt < 150);
        if (show == transportLoading) return;
        transportLoading = show;
        hud.setLoading(show);
        if (show) wakeControls();
        driver.request();
    }

    // demuxer-cache-state/seekable-ranges: what a seek can reach without going back to Drive.
    void readCachedRanges(const mpv_node& node) {
        if (node.format != MPV_FORMAT_NODE_MAP || !node.u.list) return;
        for (int i = 0; i < node.u.list->num; ++i) {
            const mpv_node& value = node.u.list->values[i];
            if (std::strcmp(node.u.list->keys[i], "seekable-ranges") != 0) continue;
            cachedRanges.clear();
            if (value.format != MPV_FORMAT_NODE_ARRAY || !value.u.list) return;
            for (int r = 0; r < value.u.list->num; ++r) {
                const mpv_node& range = value.u.list->values[r];
                if (range.format != MPV_FORMAT_NODE_MAP || !range.u.list) continue;
                double start = NAN, end = NAN;
                for (int k = 0; k < range.u.list->num; ++k) {
                    const mpv_node& v = range.u.list->values[k];
                    if (v.format != MPV_FORMAT_DOUBLE) continue;
                    if (std::strcmp(range.u.list->keys[k], "start") == 0) start = v.u.double_;
                    if (std::strcmp(range.u.list->keys[k], "end") == 0) end = v.u.double_;
                }
                if (std::isfinite(start) && std::isfinite(end)) cachedRanges.emplace_back(start, end);
            }
            return;
        }
    }

    void parseTrackList(const mpv_node& node) {
        audioTracks.clear();
        subTracks.clear();
        subChoices.clear();
        audioTracks.push_back({"no", "audio", L"Off", L"Off", false, ""});
        subTracks.push_back({"no", "sub", L"Off", L"Off", false, ""});
        std::vector<TrackItem> defaultSubs, otherSubs;
        if (node.format == MPV_FORMAT_NODE_ARRAY && node.u.list) {
            for (int i = 0; i < node.u.list->num; ++i) {
                const auto& item = node.u.list->values[i];
                if (item.format != MPV_FORMAT_NODE_MAP || !item.u.list) continue;
                std::string type, id, lang, codec, profile, channels, titleStr;
                bool isDef = false, forced = false, sdh = false, visImp = false, commentary = false, external = false;
                for (int k = 0; k < item.u.list->num; ++k) {
                    const char* key = item.u.list->keys[k];
                    const auto& val = item.u.list->values[k];
                    if (!key) continue;
                    if (std::strcmp(key, "type") == 0 && val.format == MPV_FORMAT_STRING) type = val.u.string;
                    else if (std::strcmp(key, "id") == 0 && val.format == MPV_FORMAT_INT64) id = std::to_string(val.u.int64);
                    else if (std::strcmp(key, "lang") == 0 && val.format == MPV_FORMAT_STRING) lang = val.u.string;
                    else if (std::strcmp(key, "codec") == 0 && val.format == MPV_FORMAT_STRING) codec = val.u.string;
                    else if (std::strcmp(key, "codec-profile") == 0 && val.format == MPV_FORMAT_STRING) profile = val.u.string;
                    else if (std::strcmp(key, "demux-channels") == 0 && val.format == MPV_FORMAT_STRING) channels = val.u.string;
                    else if (std::strcmp(key, "title") == 0 && val.format == MPV_FORMAT_STRING) titleStr = val.u.string;
                    else if (std::strcmp(key, "default") == 0 && val.format == MPV_FORMAT_FLAG) isDef = val.u.flag != 0;
                    else if (std::strcmp(key, "forced") == 0 && val.format == MPV_FORMAT_FLAG) forced = val.u.flag != 0;
                    else if (std::strcmp(key, "hearing-impaired") == 0 && val.format == MPV_FORMAT_FLAG) sdh = val.u.flag != 0;
                    else if (std::strcmp(key, "visual-impaired") == 0 && val.format == MPV_FORMAT_FLAG) visImp = val.u.flag != 0;
                    else if (std::strcmp(key, "commentary") == 0 && val.format == MPV_FORMAT_FLAG) commentary = val.u.flag != 0;
                    else if (std::strcmp(key, "external") == 0 && val.format == MPV_FORMAT_FLAG) external = val.u.flag != 0;
                }
                if (id.empty() || (type != "audio" && type != "sub")) continue;
                const bool isSub = type == "sub";
                if (isSub) subChoices.push_back({id, subtitleLanguage(lang), external, forced, commentary, sdh, isDef});
                const auto label = buildTrackLabel(id, isSub, lang, codec, profile, channels, forced, sdh, visImp, commentary);
                TrackItem t{id, type, label, wideString(titleStr.c_str()), isDef, lang, label};
                if (!isSub) audioTracks.push_back(std::move(t));
                else if (isDef) defaultSubs.push_back(std::move(t));
                else otherSubs.push_back(std::move(t));
            }
        }
        for (auto& t : defaultSubs) subTracks.push_back(std::move(t));
        for (auto& t : otherSubs) subTracks.push_back(std::move(t));
        showTracks();
        if (loaded && subSlotsKnown) syncSubtitles();
    }

    void showTracks() {
        for (auto* tracks : {&audioTracks, &subTracks}) {
            for (auto& track : *tracks) {
                if (track.id == "no") continue;
                const auto name = trackNames.find(track.type + ":" + track.id);
                track.label = name == trackNames.end() ? track.parsedLabel : name->second;
            }
        }
        hud.setTracks(audioTracks, subTracks, currentAid, visibleSub);
    }

    // Shows the new name at once; Lumex saves it and answers with lumex-track-names.
    void renameTrack(bool subtitle, const std::string& id, const std::wstring& name) {
        if (!handle) return;
        const char* type = subtitle ? "sub" : "audio";
        if (name.empty()) trackNames.erase(std::string(type) + ":" + id);
        else trackNames[std::string(type) + ":" + id] = name;
        showTracks();
        std::string text(static_cast<size_t>(WideCharToMultiByte(CP_UTF8, 0, name.c_str(), -1, nullptr, 0, nullptr, nullptr)), '\0');
        WideCharToMultiByte(CP_UTF8, 0, name.c_str(), -1, text.data(), static_cast<int>(text.size()), nullptr, nullptr);
        const char* args[] = {"script-message", "lumex-rename-track", type, id.c_str(), text.c_str(), nullptr};
        mpv.command(handle, 0, args);
    }

    // "en" or "sv" for the two languages kept ready, from mpv's track language ("eng", "sv-SE", ...).
    static std::string subtitleLanguage(const std::string& lang) {
        std::string code;
        for (const char c : lang) {
            if (c >= 'A' && c <= 'Z') code += static_cast<char>(c - 'A' + 'a');
            else if (c >= 'a' && c <= 'z') code += c;
            else break;
        }
        if (code == "en" || code == "eng") return "en";
        if (code == "sv" || code == "swe") return "sv";
        return {};
    }

    // The embedded English and Swedish tracks to keep ready ("no" when there is none): the full
    // track, ahead of forced, commentary and hearing-impaired ones.
    std::pair<std::string, std::string> hotSubtitles() const {
        std::string best[2] = {"no", "no"};
        int bestScore[2] = {-1, -1};
        for (const auto& track : subChoices) {
            if (track.external || track.language.empty()) continue;
            const int slot = track.language == "en" ? 0 : 1;
            const int score = (track.forced ? 0 : 8) + (track.commentary ? 0 : 4) + (track.hearingImpaired ? 0 : 2) + (track.isDefault ? 1 : 0);
            if (score > bestScore[slot]) { bestScore[slot] = score; best[slot] = track.id; }
        }
        return {best[0], best[1]};
    }

    bool isExternalSub(const std::string& id) const {
        for (const auto& track : subChoices) if (track.id == id) return track.external;
        return false;
    }

    void setSubtitleSlot(const char* property, const std::string& id, std::string& slot) {
        const char* args[] = {"set", property, id.c_str(), nullptr};
        mpv.command(handle, subSlotCommand, args);
        slot = id;
    }

    void setSubtitleFlag(const char* property, bool on) {
        const char* args[] = {"set", property, on ? "yes" : "no", nullptr};
        mpv.command(handle, 0, args);
    }

    // Text subtitles are drawn at sub-hdr-peak nits. mpv applies both values only to HDR video, and they
    // only show on an HDR output; elsewhere mpv's SDR handling keeps subtitles at reference white.
    void applySubBrightness() {
        char text[32]{};
        std::snprintf(text, sizeof(text), "%.0f", std::round(subBrightness));
        char image[32]{};
        std::snprintf(image, sizeof(image), "%.0f",
            std::round(targetHdr ? imageSubtitlePeak(subBrightness, targetPeak) : 1000.0));
        const char* textArgs[] = {"set", "sub-hdr-peak", text, nullptr};
        const char* imageArgs[] = {"set", "image-subs-hdr-peak", image, nullptr};
        mpv.command(handle, 0, textArgs);
        mpv.command(handle, 0, imageArgs);
        hud.setSubtitleBrightness(subBrightness);
    }

    // White or yellow text, with or without the dark box. sub-back-color is also sub-shadow-color: the
    // soft shadow without the box, the box itself with it. Same values as main.m's setSubtitleAppearance.
    void applySubtitleStyle() {
        const char* colorArgs[] = {"set", "sub-color", subYellow ? "#FFE680" : "#FFFFFF", nullptr};
        const char* styleArgs[] = {"set", "sub-border-style", subBackground ? "background-box" : "outline-and-shadow", nullptr};
        const char* backArgs[] = {"set", "sub-back-color", subBackground ? "#8C000000" : "#E6000000", nullptr};
        // The box's padding on every side; without the box, a hairline that keeps the blur off the letters.
        const char* outlineArgs[] = {"set", "sub-outline-size", subBackground ? "5" : "0.05", nullptr};
        mpv.command(handle, 0, outlineArgs);
        mpv.command(handle, 0, colorArgs);
        mpv.command(handle, 0, styleArgs);
        mpv.command(handle, 0, backArgs);
        hud.setSubtitleStyle(subYellow, subBackground);
    }

    // Lumex saves these for every movie (like its Settings page) and sets them back on the next play.
    void publishSubStyle(bool yellow, bool background) {
        int yellowFlag = yellow ? 1 : 0;
        int backgroundFlag = background ? 1 : 0;
        mpv.setAsync(handle, 0, "user-data/lumex-sub-yellow", MPV_FORMAT_FLAG, &yellowFlag);
        mpv.setAsync(handle, 0, "user-data/lumex-sub-background", MPV_FORMAT_FLAG, &backgroundFlag);
    }

    // Lumex remembers this value per movie and sets it back on the next play.
    void publishSubBrightness(double nits) {
        double value = std::clamp(std::round(nits), kMinSubBrightness, kMaxSubBrightness);
        mpv.setAsync(handle, 0, "user-data/lumex-sub-brightness", MPV_FORMAT_DOUBLE, &value);
    }

    void syncSubtitleHdr() {
        hud.setSubtitleHdr(sourceHdr && targetHdr);
        applySubBrightness();
    }

    void publishSubtitle() {
        const char* args[] = {"set", "user-data/lumex-sub", visibleSub.c_str(), nullptr};
        mpv.command(handle, 0, args);
        hud.setTracks(audioTracks, subTracks, currentAid, visibleSub);
    }

    // Puts the slots and their visibility in line with visibleSub. When a slot takes an embedded track
    // that was in neither slot, mpv re-reads the movie from 10 s back (on a resumed movie too, if this
    // happens at load). On Dolby Vision profile 7 / TrueHD MKVs it cannot (mpv#18869, "can't issue
    // refresh seek"), and the new track only gets packets past the read-ahead; a plain seek is then
    // served from the cache without them, so the subtitles stay blank for up to 50 s. Dropping the
    // buffers and seeking to the current position works for both: one read from the keyframe before
    // it plus the 4 s subtitle preroll, and the current line still shows. So nothing is loaded into a
    // slot until the viewer (or Lumex) picks a track that is in neither: a slot filled at load would
    // throw away the start/resume read-ahead on every play.
    void syncSubtitles() {
        if (!handle || !subSlotsKnown) return;
        const auto [english, swedish] = hotSubtitles();
        std::string wantPrimary = primarySlot;
        std::string wantSecondary = secondarySlot;
        if (visibleSub == "no") {
            // Off keeps the loaded slots untouched: changing them would re-read the movie.
        } else if (visibleSub == primarySlot || visibleSub == secondarySlot) {
            // Already loaded in one of the two slots: switching visibility is instant.
        } else if (visibleSub == swedish) {
            // Keep English hot in sid and place Swedish in secondary-sid so toggling between
            // English, Swedish and Off stays instant afterwards.
            if (wantPrimary == "no" || wantPrimary == swedish) wantPrimary = english;
            wantSecondary = swedish != wantPrimary ? swedish : "no";
        } else {
            wantPrimary = visibleSub;
            if (wantSecondary == wantPrimary) wantSecondary = "no";
        }
        const auto newlySelected = [&](const std::string& id) {
            return id != "no" && id != primarySlot && id != secondarySlot && !isExternalSub(id);
        };
        const bool refresh = newlySelected(wantPrimary) || newlySelected(wantSecondary);
        // A track can be in only one slot, so free it before moving it to the other.
        if (wantPrimary != "no" && secondarySlot == wantPrimary) setSubtitleSlot("secondary-sid", "no", secondarySlot);
        if (primarySlot != wantPrimary) setSubtitleSlot("sid", wantPrimary, primarySlot);
        if (secondarySlot != wantSecondary) setSubtitleSlot("secondary-sid", wantSecondary, secondarySlot);
        setSubtitleFlag("sub-visibility", visibleSub != "no" && visibleSub == primarySlot);
        setSubtitleFlag("secondary-sub-visibility", visibleSub != "no" && visibleSub == secondarySlot);
        publishSubtitle();
        if (refresh && loaded) {
            // During the startup hold, wait for the frame after this seek, not one from before it.
            if (startupHold) {
                holdVideoReady = false;
                cancelRenderSync();
            }
            const char* dropArgs[] = {"drop-buffers", nullptr};
            mpv.command(handle, 0, dropArgs);
            // After drop-buffers a relative seek lands on 0 once playback has run, so seek to the
            // position; before this file has reported one (at load), a relative seek keeps --start.
            char target[32]{};
            const bool known = positionCurrent && std::isfinite(position) && position >= 0;
            if (known) std::snprintf(target, sizeof(target), "%.3f", position);
            anticipateSeek(known ? position : NAN, true);
            const char* seekArgs[] = {"seek", known ? target : "0", known ? "absolute+exact" : "relative+exact", nullptr};
            seekPending = mpv.command(handle, seekCommand, seekArgs) >= 0;
        }
    }

    // The one way subtitles change: the HUD menu and Lumex ("script-message lumex-select-sub <id>").
    // "auto" keeps what mpv picked when the file loaded.
    void selectSubtitle(const std::string& id) {
        if (!handle) return;
        if (!subSlotsKnown) {
            requestedSub = id;
            return;
        }
        if (id == "auto" || id == visibleSub) return;
        visibleSub = id;
        syncSubtitles();
    }

    void readSubtitleSlots() {
        subSlotsKnown = false;
        subSlotReads = 3;
        mpv.getAsync(handle, subPrimaryReply, "sid", MPV_FORMAT_STRING);
        mpv.getAsync(handle, subSecondaryReply, "secondary-sid", MPV_FORMAT_STRING);
        mpv.getAsync(handle, subTracksReply, "track-list", MPV_FORMAT_NODE);
    }

    void onSubtitleSlotRead(const mpv_event& event) {
        const auto* property = static_cast<const mpv_event_property*>(event.data);
        if (event.reply_userdata == subTracksReply) {
            if (event.error >= 0 && property && property->format == MPV_FORMAT_NODE && property->data)
                parseTrackList(*static_cast<const mpv_node*>(property->data));
        }
        std::string value = "no";
        if (event.error >= 0 && property && property->format == MPV_FORMAT_STRING && property->data) {
            const char* text = *static_cast<char* const*>(property->data);
            if (text && *text) value = text;
        }
        if (event.reply_userdata == subPrimaryReply) primarySlot = value;
        else if (event.reply_userdata == subSecondaryReply) secondarySlot = value;
        if (subSlotReads <= 0 || --subSlotReads > 0 || !loaded) return;
        subSlotsKnown = true;
        if (subResync) {
            // A slot change was rejected: show what the primary slot holds rather than retry.
            subResync = false;
            visibleSub = primarySlot;
            setSubtitleFlag("sub-visibility", visibleSub != "no");
            setSubtitleFlag("secondary-sub-visibility", false);
            publishSubtitle();
            return;
        }
        // mpv's own pick at load, unless Lumex or the viewer chose before the slots were read.
        visibleSub = !requestedSub.empty() && requestedSub != "auto" ? requestedSub : primarySlot;
        requestedSub.clear();
        syncSubtitles();
    }

    void events() {
        for (auto event = mpv.wait(handle, 0); event->event_id != MPV_EVENT_NONE; event = mpv.wait(handle, 0)) {
            if (event->event_id == MPV_EVENT_START_FILE) {
                if (!startupLoading) showLoadingScreen(true);
                dropWaitingSkip();
                clearPendingSeek();
                cachedRanges.clear();
                beginStartupHold();
                subSlotsKnown = false;
                subSlotReads = 0;
                subResync = false;
                positionCurrent = false;
                requestedSub.clear();
                visibleSub = "no";
                // Track names belong to the previous movie.
                hud.finishRename(false);
                trackNames.clear();
                hud.hideUpNext();
            } else if (event->event_id == MPV_EVENT_FILE_LOADED) {
                loaded = true;
                fileLoadedAt = GetTickCount64();
                readSubtitleSlots();
                pointerActivity = false;
                GetCursorPos(&lastPointer);
                wakeControls();
                hud.setLoaded(true);
                if (inspectorWanted || hud.activePopup() == PlayerHud::PopupKind::Info) sampleInspector();
            } else if (event->event_id == MPV_EVENT_CLIENT_MESSAGE) {
                const auto* message = static_cast<const mpv_event_client_message*>(event->data);
                if (message && message->num_args == 2 && std::strcmp(message->args[0], "lumex-select-sub") == 0) {
                    selectSubtitle(message->args[1]);
                    continue;
                }
                // Lumex: "lumex-remote-connection hide" or
                // "lumex-remote-connection show <host> <connected|reconnecting> <bits per second or empty> <latency ms or empty>".
                if (message && message->num_args >= 2 && std::strcmp(message->args[0], "lumex-remote-connection") == 0) {
                    onRemoteConnection(*message);
                    continue;
                }
                // Lumex: "lumex-track-names <audio|sub> <id> <name>...", every name this movie has.
                if (message && message->num_args >= 1 && std::strcmp(message->args[0], "lumex-track-names") == 0) {
                    trackNames.clear();
                    for (int i = 1; i + 2 < message->num_args; i += 3) {
                        std::wstring name = wideString(message->args[i + 2]);
                        if (name.size() > 80) name.resize(80);
                        if (!name.empty()) trackNames[std::string(message->args[i]) + ":" + message->args[i + 1]] = name;
                    }
                    showTracks();
                    continue;
                }
                // Lumex: "lumex-skip-prompt <intro|credits|up-next|notice|none> <label>".
                if (message && message->num_args == 3 && std::strcmp(message->args[0], "lumex-skip-prompt") == 0) {
                    const std::string kind = message->args[1];
                    if (kind == "intro" || kind == "credits" || kind == "up-next" || kind == "notice" || kind == "none") {
                        std::wstring label = wideString(message->args[2]);
                        if (label.size() > 80) label.resize(80);
                        hud.setSkipPrompt(kind, label);
                        if (kind != "none") {
                            wakeControls();
                            // Keep the controls, and with them the pill, up for a few seconds.
                            lastActivity = GetTickCount64() + skipPromptShowMs - controlsIdleMs;
                        }
                    }
                    continue;
                }
                // Lumex: "lumex-up-next hide" or "lumex-up-next show <ended:0|1> <autoplaySec> <count> <id kind title subtitle>..."
                if (message && message->num_args >= 2 && std::strcmp(message->args[0], "lumex-up-next") == 0) {
                    if (std::strcmp(message->args[1], "hide") == 0) {
                        hud.hideUpNext();
                    } else if (std::strcmp(message->args[1], "show") == 0 && message->num_args >= 5) {
                        const bool endedFlag = std::strcmp(message->args[2], "1") == 0;
                        const int autoplaySec = std::clamp(std::atoi(message->args[3]), 0, 30);
                        const int count = std::clamp(std::atoi(message->args[4]), 0, 6);
                        if (count > 0 && message->num_args == 5 + count * 4) {
                            std::vector<PlayerHud::UpNextCard> cards;
                            cards.reserve(static_cast<size_t>(count));
                            for (int i = 0; i < count; ++i) {
                                const int base = 5 + i * 4;
                                PlayerHud::UpNextCard card;
                                card.id = message->args[base];
                                if (card.id.size() > 16) card.id.resize(16);
                                card.isEpisode = std::strcmp(message->args[base + 1], "episode") == 0;
                                card.title = wideString(message->args[base + 2]);
                                if (card.title.size() > 100) card.title.resize(100);
                                card.subtitle = wideString(message->args[base + 3]);
                                if (card.subtitle.size() > 80) card.subtitle.resize(80);
                                cards.push_back(std::move(card));
                            }
                            hud.setUpNext(std::move(cards), endedFlag, autoplaySec);
                            wakeControls();
                        }
                    }
                    continue;
                }
                // Lumex: "lumex-up-next-poster <id> <base64>" delivers bounded poster bytes in memory.
                if (message && message->num_args == 3 && std::strcmp(message->args[0], "lumex-up-next-poster") == 0) {
                    const char* id = message->args[1];
                    const char* b64 = message->args[2];
                    if (id && *id && std::strlen(id) <= 16 && b64 && std::strlen(b64) <= 48 * 1024) {
                        hud.setUpNextPoster(id, b64);
                    }
                    continue;
                }
                if (!message || message->num_args != 1) continue;
                const char* action = message->args[0];
                if (std::strcmp(action, "lumex-native-show") == 0) {
                    if (!IsWindowVisible(window)) {
                        ShowWindow(window, SW_SHOW);
                        // A player started in the background may not take the foreground, so raise it above
                        // the library first; Lumex also hands it focus once the window is visible.
                        SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
                        SetWindowPos(window, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
                        SetForegroundWindow(window);
                    }
                    wakeControls();
                    continue;
                }
                if (std::strcmp(action, "lumex-native-restore") == 0) {
                    if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
                    if (!SetForegroundWindow(window)) {
                        SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
                        SetWindowPos(window, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
                        SetForegroundWindow(window);
                    }
                    wakeControls();
                    continue;
                }
                if (std::strcmp(action, "lumex-native-skip") == 0) {
                    if (hud.skipActionable()) notifyLumex("lumex-skip", hud.skipPromptKind().c_str());
                    continue;
                }
                wakeControls();
                if (std::strcmp(action, "lumex-native-inspector") == 0) toggleInspector();
                if (std::strcmp(action, "lumex-native-fullscreen") == 0) toggleFullscreen();
                if (std::strcmp(action, "lumex-native-escape") == 0) {
                    if (hud.isUpNextVisible()) notifyLumex("lumex-up-next-dismiss");
                    else if (hud.isPopupOpen()) hud.closePopup();
                    else if (inspectorWanted) toggleInspector();
                    else if (full) toggleFullscreen();
                }
            } else if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY && event->reply_userdata > renderSyncReply) {
                onRenderSyncReply(event->reply_userdata - renderSyncReply);
            } else if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY &&
                event->reply_userdata >= inspectorReply && event->reply_userdata < inspectorReply + infoValues.size()) {
                updateInfo(*event);
            } else if (event->event_id == MPV_EVENT_PROPERTY_CHANGE) {
                const auto* change = static_cast<const mpv_event_property*>(event->data);
                if (!change->data) continue;
                switch (event->reply_userdata) {
                case 1:
                    paused = *static_cast<const int*>(change->data) != 0;
                    // Something else resumed playback during a resize hold; the hold is over.
                    if (resizeHold && !paused) {
                        resizeHold = false;
                        cancelRenderSync();
                    }
                    hud.setPaused(paused);
                    if (loaded) wakeControls();
                    break;
                case 2:
                    duration = *static_cast<const double*>(change->data);
                    displayedSecond = -1;
                    break;
                case 3: position = *static_cast<const double*>(change->data); positionCurrent = true; break;
                case 4: {
                    const auto title = wideString(*static_cast<char* const*>(change->data));
                    if (!title.empty()) {
                        SetWindowTextW(window, title.c_str());
                        caption.setTitle(title);
                        hud.setTitle(title);
                    }
                    break;
                }
                case 5:
                    buffering = *static_cast<const int*>(change->data) != 0;
                    break;
                case 6: {
                    const double aspect = *static_cast<const double*>(change->data);
                    if (std::isfinite(aspect) && aspect > 0) {
                        videoAspect = aspect;
                        if (!full) fitDefaultWindow();
                    }
                    break;
                }
                case 7:
                    volume = *static_cast<const double*>(change->data);
                    hud.setVolume(volume, muted);
                    break;
                case 8:
                    muted = *static_cast<const int*>(change->data) != 0;
                    hud.setVolume(volume, muted);
                    break;
                case 9:
                    parseTrackList(*static_cast<const mpv_node*>(change->data));
                    break;
                case 10:
                    currentAid = *static_cast<char* const*>(change->data);
                    hud.setTracks(audioTracks, subTracks, currentAid, visibleSub);
                    break;
                case 12: {
                    const double subScale = *static_cast<const double*>(change->data);
                    // Swedish is drawn from the secondary slot, which has its own size.
                    char scale[32]{};
                    std::snprintf(scale, sizeof(scale), "%.4f", subScale);
                    const char* args[] = {"set", "secondary-sub-scale", scale, nullptr};
                    mpv.command(handle, 0, args);
                    hud.setSubtitleScale(subScale);
                    break;
                }
                case 29:
                case 30: {
                    // Lumex restores the saved style here; the Subtitles menu's Settings view sets it too.
                    const bool on = *static_cast<const int*>(change->data) != 0;
                    if (event->reply_userdata == 29) subYellow = on;
                    else subBackground = on;
                    applySubtitleStyle();
                    break;
                }
                case 28: {
                    // Swedish is drawn from the secondary slot, which has its own position.
                    const double subPos = *static_cast<const double*>(change->data);
                    char pos[32]{};
                    std::snprintf(pos, sizeof(pos), "%.0f", subPos);
                    const char* args[] = {"set", "secondary-sub-pos", pos, nullptr};
                    mpv.command(handle, 0, args);
                    hud.setSubtitlePosition(subPos);
                    break;
                }
                case 13: {
                    // Lumex may send the restored value as a number or as text.
                    const auto* node = static_cast<const mpv_node*>(change->data);
                    double nits = 0;
                    if (node->format == MPV_FORMAT_DOUBLE) nits = node->u.double_;
                    else if (node->format == MPV_FORMAT_INT64) nits = static_cast<double>(node->u.int64);
                    else if (node->format == MPV_FORMAT_STRING && node->u.string) nits = std::atof(node->u.string);
                    if (std::isfinite(nits) && nits > 0) {
                        subBrightness = std::clamp(nits, kMinSubBrightness, kMaxSubBrightness);
                        applySubBrightness();
                    }
                    break;
                }
                case 14: {
                    const std::string gamma = hudLower(*static_cast<char* const*>(change->data));
                    targetHdr = gamma == "pq" || gamma == "hlg";
                    hud.setHdrActive(targetHdr);
                    syncSubtitleHdr();
                    break;
                }
                case 25: {
                    const double peak = *static_cast<const double*>(change->data);
                    if (std::isfinite(peak) && peak > 0 && std::abs(peak - targetPeak) >= 1) {
                        targetPeak = peak;
                        applySubBrightness();
                    }
                    break;
                }
                case 26: {
                    const std::string gamma = hudLower(*static_cast<char* const*>(change->data));
                    sourceHdr = gamma == "pq" || gamma == "hlg";
                    syncSubtitleHdr();
                    break;
                }
                case 15:
                    hud.setOriginalLanguage(hudLower(*static_cast<char* const*>(change->data)));
                    break;
                case 16: case 17: case 18: case 19:
                    if (change->format == MPV_FORMAT_INT64) {
                        hud.setPicture(static_cast<int>(event->reply_userdata - 16),
                            static_cast<int>(*static_cast<const int64_t*>(change->data)));
                    }
                    break;
                case 20:
                    settingsPending = *static_cast<const int*>(change->data) != 0;
                    break;
                case 21:
                    cacheSeconds = *static_cast<const double*>(change->data);
                    break;
                case 22:
                    cacheIdle = *static_cast<const int*>(change->data) != 0;
                    break;
                case 23: case 24:
                    resizeSawChange = true;
                    lastOsdResize = GetTickCount64();
                    break;
                case 27:
                    readCachedRanges(*static_cast<const mpv_node*>(change->data));
                    break;
                }
                if (startupHold || resizeHold) tickHolds();
            } else if (event->event_id == MPV_EVENT_SEEK && loaded) {
                // Seeks the player didn't announce (sent by Lumex) start the pending state here.
                if (!seekPendingSince) anticipateSeek(NAN, false);
                seekStarted = true;
                wakeControls();
                // A seek during the hold (Lumex restoring an audio track) brings a new first frame.
                if (startupHold) {
                    holdVideoReady = false;
                    cancelRenderSync();
                }
            } else if (event->event_id == MPV_EVENT_VIDEO_RECONFIG && startupHold && holdVideoReady) {
                // A changed video filter or format can need new shaders; draw again before starting.
                cancelRenderSync();
                tickHolds();
            } else if (event->event_id == MPV_EVENT_PLAYBACK_RESTART) {
                seekPending = false;
                seekFinished();
                if (startupHold && loaded) {
                    if (!firstFrameAt) firstFrameAt = GetTickCount64();
                    holdVideoReady = true;
                    tickHolds();
                } else if (startupLoading && loaded) {
                    showLoadingScreen(false);
                }
            } else if (event->event_id == MPV_EVENT_COMMAND_REPLY && event->reply_userdata == seekCommand && event->error < 0) {
                seekPending = false;
                clearPendingSeek();
            } else if (event->event_id == MPV_EVENT_COMMAND_REPLY && event->reply_userdata == subSlotCommand && event->error < 0) {
                if (loaded && subSlotReads == 0) {
                    subResync = true;
                    readSubtitleSlots();
                }
            } else if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY &&
                (event->reply_userdata == subPrimaryReply || event->reply_userdata == subSecondaryReply ||
                 event->reply_userdata == subTracksReply)) {
                onSubtitleSlotRead(*event);
            } else if (event->event_id == MPV_EVENT_END_FILE) {
                const auto* end = static_cast<const mpv_event_end_file*>(event->data);
                loaded = false;
                subSlotsKnown = false;
                subSlotReads = 0;
                // Not loaded any more, so this leaves the player paused; the next file holds again.
                if (startupHold) endStartupHold("file ended");
                resizeHold = false;
                cancelRenderSync();
                videoAspect = 0;
                hud.setLoaded(false);
                hud.finishRename(false);
                hud.closePopup();
                seekPending = false;
                clearPendingSeek();
                updateLoading();
                infoValues.fill({});
                inspectorDirty = true;
                syncHudInspector();
                status = end->reason == MPV_END_FILE_REASON_ERROR ? L"Playback failed"
                    : end->reason == MPV_END_FILE_REASON_STOP ? L"Loading…" : L"Ended";
                showLoadingScreen(end->reason == MPV_END_FILE_REASON_STOP);
            } else if (event->event_id == MPV_EVENT_SHUTDOWN) {
                close();
                return;
            }
        }
        refresh();
    }

    SIZE minimumWindowSize(HWND hwnd) const {
        const auto dpi = std::max<UINT>(96, GetDpiForWindow(hwnd));
        const bool portrait = videoAspect > 0 && videoAspect < 1;
        const LONG width = MulDiv(portrait ? 270 : 480, dpi, 96);
        const LONG height = MulDiv(portrait ? 480 : 270, dpi, 96);
        if (videoAspect <= 0) return {width, height};
        const auto minHeight = std::max(height, static_cast<LONG>(std::ceil(width / videoAspect)));
        return {static_cast<LONG>(std::lround(minHeight * videoAspect)), minHeight};
    }

    void constrainResize(WPARAM edge, RECT& bounds) {
        if (!resizing) {
            resizing = true;
            hideControls();
            hud.suspendForResize();
            ShowWindow(inspector, SW_HIDE);
            caption.layout(true);
        }
        if (videoAspect <= 0) return;
        const auto minimum = minimumWindowSize(window);
        const bool left = edge == WMSZ_LEFT || edge == WMSZ_TOPLEFT || edge == WMSZ_BOTTOMLEFT;
        const bool top = edge == WMSZ_TOP || edge == WMSZ_TOPLEFT || edge == WMSZ_TOPRIGHT;
        const bool horizontal = edge == WMSZ_LEFT || edge == WMSZ_RIGHT;
        const bool vertical = edge == WMSZ_TOP || edge == WMSZ_BOTTOM;
        const double requestedWidth = bounds.right - bounds.left;
        const double requestedHeight = bounds.bottom - bounds.top;
        // Project a corner drag onto the aspect line so both axes drive the size.
        const double projectedWidth = (requestedWidth + requestedHeight / videoAspect)
            / (1 + 1 / (videoAspect * videoAspect));
        const LONG width = std::max(minimum.cx, static_cast<LONG>(std::lround(
            horizontal ? requestedWidth : vertical ? requestedHeight * videoAspect : projectedWidth)));
        const LONG height = std::max(minimum.cy, static_cast<LONG>(std::lround(width / videoAspect)));
        bounds.left = vertical ? (resizeStart.left + resizeStart.right - width) / 2
            : left ? resizeStart.right - width : resizeStart.left;
        bounds.top = horizontal ? (resizeStart.top + resizeStart.bottom - height) / 2
            : top ? resizeStart.bottom - height : resizeStart.top;
        bounds.right = bounds.left + width;
        bounds.bottom = bounds.top + height;
    }

    void finishResize() {
        if (!resizing) return;
        resizing = false;
        GetCursorPos(&lastPointer);
        pointerInPlayer = false;
        layout();
        wakeControls();
        driver.request();
    }

    void close() {
        if (closing) return;
        closing = true;
        driver.idle();
        loaded = false;
        KillTimer(window, inspectorTimer);
        KillTimer(window, controlsTimer);
        dropWaitingSkip();
        setCursorHidden(false);
        mpv.wakeup(handle, nullptr, nullptr);
        auto* closingHandle = handle;
        handle = nullptr;
        // The embedded video window can send messages to its parent during teardown.
        // Keep pumping the parent message loop until mpv has destroyed that window.
        std::thread([destroy = mpv.destroy, closingHandle, window = window] {
            destroy(closingHandle);
            PostMessageW(window, mpvClosed, 0, 0);
        }).detach();
    }
};

LRESULT CALLBACK inspectorProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_NCHITTEST) return HTTRANSPARENT;
    if (msg == WM_ERASEBKGND) return TRUE;
    return DefWindowProcW(window, msg, wParam, lParam);
}

// Black canvas with a smooth Fluent-style progress ring: a sweeping arc over a faint track.
LRESULT CALLBACK loadingProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_ERASEBKGND) return TRUE;
    if (msg != WM_PAINT) return DefWindowProcW(window, msg, wParam, lParam);
    const auto& player = *reinterpret_cast<Player*>(GetWindowLongPtrW(GetParent(window), GWLP_USERDATA));
    PAINTSTRUCT paint{};
    const HDC dc = BeginPaint(window, &paint);
    FillRect(dc, &paint.rcPaint, static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));
    RECT area{};
    GetClientRect(window, &area);
    const float scale = GetDpiForWindow(window) / 96.0f;
    // Same ring as the HUD's seek/buffer spinner, so loading looks the same everywhere.
    const float radius = player.hud.spinnerRadius();
    const float stroke = player.hud.spinnerStroke();
    const float cx = area.right * 0.5f;
    const float cy = area.bottom * 0.5f;
    // Paint into a small buffer so the ring never flickers against the black fill.
    const int half = static_cast<int>(std::ceil(radius + 6.0f * scale));
    Gdiplus::Bitmap buffer(half * 2, half * 2, PixelFormat32bppPARGB);
    {
        Gdiplus::Graphics g(&buffer);
        g.Clear(Gdiplus::Color(255, 0, 0, 0));
        g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
        const float local = static_cast<float>(half);
        Gdiplus::Pen track(Gdiplus::Color(41, 255, 255, 255), stroke);
        g.DrawEllipse(&track, local - radius, local - radius, radius * 2, radius * 2);
        Gdiplus::Pen arc(Gdiplus::Color(242, 245, 245, 245), stroke);
        arc.SetStartCap(Gdiplus::LineCapRound);
        arc.SetEndCap(Gdiplus::LineCapRound);
        // The arc breathes between short and long while it turns.
        const float sweep = 110.0f + 70.0f * std::sin(player.spinnerClock * 3.2f);
        g.DrawArc(&arc, local - radius, local - radius, radius * 2, radius * 2, player.spinnerAngle - 90.0f, sweep);
    }
    Gdiplus::Graphics screen(dc);
    screen.DrawImage(&buffer, static_cast<int>(std::lround(cx)) - half, static_cast<int>(std::lround(cy)) - half);
    EndPaint(window, &paint);
    return 0;
}

LRESULT CALLBACK videoProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_NCHITTEST && SendMessageW(GetParent(window), msg, wParam, lParam) != HTCLIENT)
        return HTTRANSPARENT;
    return DefWindowProcW(window, msg, wParam, lParam);
}

LRESULT CALLBACK windowProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_NCCREATE) {
        const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lParam);
        SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
    }
    auto* player = reinterpret_cast<Player*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (!player) return DefWindowProcW(window, msg, wParam, lParam);
    switch (msg) {
    case WM_NCCALCSIZE:
        if (wParam && IsZoomed(window) && !(GetWindowLongPtrW(window, GWL_STYLE) & WS_POPUP)) {
            MONITORINFO monitor{sizeof(MONITORINFO), {}, {}, 0};
            if (GetMonitorInfoW(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), &monitor))
                reinterpret_cast<NCCALCSIZE_PARAMS*>(lParam)->rgrc[0] = monitor.rcWork;
        }
        return 0;
    case WM_NCHITTEST:
        if (!player->full && !IsZoomed(window)) {
            RECT area{};
            GetWindowRect(window, &area);
            const auto dpi = GetDpiForWindow(window);
            const int edge = GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
            const int x = GET_X_LPARAM(lParam);
            const int y = GET_Y_LPARAM(lParam);
            const bool left = x < area.left + edge;
            const bool right = x >= area.right - edge;
            if (y < area.top + edge) return left ? HTTOPLEFT : right ? HTTOPRIGHT : HTTOP;
            if (y >= area.bottom - edge) return left ? HTBOTTOMLEFT : right ? HTBOTTOMRIGHT : HTBOTTOM;
            if (left) return HTLEFT;
            if (right) return HTRIGHT;
        }
        return HTCLIENT;
    case WM_SIZE:
        if (wParam == SIZE_MINIMIZED) {
            player->minimized = true;
        } else if (player->minimized && (wParam == SIZE_RESTORED || wParam == SIZE_MAXIMIZED)) {
            player->minimized = false;
            if (player->handle) {
                const char* args[] = {"script-message", "lumex-player-restored", nullptr};
                player->mpv.command(player->handle, 0, args);
            }
        }
        if (player->hud.hwnd()) player->layout();
        player->nudgeControls();
        return 0;
    case WM_DPICHANGED: {
        const auto& area = *reinterpret_cast<const RECT*>(lParam);
        if (!player->full) SetWindowPos(window, nullptr, area.left, area.top, area.right - area.left,
            area.bottom - area.top, SWP_NOZORDER | SWP_NOACTIVATE);
        if (player->hud.hwnd()) player->layout();
        return 0;
    }
    case WM_GETMINMAXINFO: {
        auto* info = reinterpret_cast<MINMAXINFO*>(lParam);
        const auto minimum = player->minimumWindowSize(window);
        info->ptMinTrackSize = {minimum.cx, minimum.cy};
        return 0;
    }
    case WM_ENTERSIZEMOVE:
        player->useDefaultWindowSize = false;
        GetWindowRect(window, &player->resizeStart);
        return 0;
    case WM_SIZING:
        player->constrainResize(wParam, *reinterpret_cast<RECT*>(lParam));
        return TRUE;
    case WM_EXITSIZEMOVE:
        player->finishResize();
        return 0;
    case WM_SYSCOMMAND:
        if ((wParam & 0xFFF0) == SC_MAXIMIZE) {
            if (!player->full) player->toggleFullscreen();
            return 0;
        }
        break;
    case WM_TIMER:
        if (wParam == inspectorTimer) player->sampleInspector();
        if (wParam == skipTimer) player->sendJoinedSkip();
        if (wParam == controlsTimer) {
            player->noteUiTick();
            if (player->startupHold || player->resizeHold) player->tickHolds();
            player->updateControls();
            if (player->hud.activePopup() == PlayerHud::PopupKind::Info && player->loaded) {
                static ULONGLONG lastInfoSample = 0;
                const ULONGLONG now = GetTickCount64();
                if (now - lastInfoSample >= 500) {
                    lastInfoSample = now;
                    player->sampleInspector();
                }
            }
            player->scheduleControls();
        }
        return 0;
    case WM_CTLCOLOREDIT:
        if (const auto brush = player->hud.renameColors(reinterpret_cast<HDC>(wParam), reinterpret_cast<HWND>(lParam)))
            return reinterpret_cast<LRESULT>(brush);
        break;
    case WM_ACTIVATE:
        if (LOWORD(wParam) == WA_INACTIVE) player->setCursorHidden(false);
        else if (player->handle) player->wakeControls();
        break;
    case WM_SETCURSOR: {
        // Sent for every pointer move over the player, the video child included.
        player->nudgeControls();
        POINT pointer{};
        if (player->cursorHidden && LOWORD(lParam) == HTCLIENT && GetCursorPos(&pointer) &&
            player->isOverVideo(pointer, reinterpret_cast<HWND>(wParam))) {
            SetCursor(player->hiddenCursor);
            return TRUE;
        }
        break;
    }
    case WM_SETTINGCHANGE:
    case WM_DWMCOLORIZATIONCOLORCHANGED:
        // Broadcast messages only reach top-level windows; pass them on so the HUD refreshes its accent.
        if (player->hud.hwnd()) SendMessageW(player->hud.hwnd(), msg, wParam, lParam);
        break;
    case frameMessage: player->onFrame(); return 0;
    case mpvReady:
        if (player->handle) {
            player->events();
            if (player->handle) player->scheduleControls();
        }
        return 0;
    case WM_CLOSE: player->close(); return 0;
    case mpvClosed: PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(window, msg, wParam, lParam);
}

int fail(const char* message) {
    std::fprintf(stderr, "%s\n", message);
    return 1;
}

std::string utf8(const wchar_t* value) {
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value, -1, nullptr, 0, nullptr, nullptr);
    if (!size) return {};
    std::string result(size, '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value, -1, result.data(), size, nullptr, nullptr);
    result.pop_back();
    return result;
}

bool applySandboxOptions(Player& player, int argc, wchar_t** argv) {
    for (int i = 2; i < argc; ++i) {
        std::string option = utf8(argv[i]);
        if (option == "--lumex-start-hidden=yes") {
            player.startHidden = true;
            continue;
        }
        const auto separator = option.find('=');
        if (option.compare(0, 2, "--") != 0 || separator == std::string::npos) return false;
        option[separator] = '\0';
        const char* name = option.c_str() + 2;
        if (player.mpv.setOption(player.handle, name, option.c_str() + separator + 1) < 0) {
            std::fprintf(stderr, "Could not set libmpv option: %s\n", name);
            return false;
        }
    }
    return true;
}

// `--lumex-shader-warmup=<folder>`: play Lumex's own clips in a window that is never shown, so mpv fills
// --gpu-shader-cache-dir, then exit. None of the player's windows, controls or IPC are created.
int warmShaders(Mpv& mpv, const std::wstring& folder, int argc, wchar_t** argv) {
    const HINSTANCE instance = GetModuleHandleW(nullptr);
    WNDCLASSW hiddenClass{};
    hiddenClass.hInstance = instance;
    hiddenClass.lpfnWndProc = DefWindowProcW;
    hiddenClass.lpszClassName = L"LumexShaderWarmup";
    if (!RegisterClassW(&hiddenClass)) return fail("Could not register the warm-up window class.");
    // Each clip starts at full-screen size and then shrinks to the player's default window, because the
    // scaling shaders depend on the size. No WS_VISIBLE and no ShowWindow, so mpv's child window stays
    // hidden with it.
    const int screenWidth = GetSystemMetrics(SM_CXSCREEN);
    const int screenHeight = GetSystemMetrics(SM_CYSCREEN);
    const HWND window = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, hiddenClass.lpszClassName, L"", WS_POPUP,
        0, 0, screenWidth, screenHeight, nullptr, nullptr, instance, nullptr);
    if (!window) return fail("Could not create the warm-up window.");
    mpv_handle* handle = mpv.create();
    if (!handle) return fail("Could not create libmpv.");
    const auto wid = std::to_string(static_cast<uint32_t>(reinterpret_cast<UINT_PTR>(window)));
    const char* options[][2] = {{"wid", wid.c_str()}, {"config", "no"}, {"load-scripts", "no"}, {"osc", "no"},
        {"input-default-bindings", "no"}, {"vo", "gpu-next"}, {"gpu-api", "d3d11"}, {"gpu-context", "d3d11"},
        {"hwdec", "auto-safe"}, {"ao", "null"}, {"idle", "yes"}, {"access-references", "no"}, {"length", "0.7"}};
    for (const auto& option : options) {
        if (mpv.setOption(handle, option[0], option[1]) < 0) return fail(option[0]);
    }
    for (int i = 2; i < argc; ++i) {
        std::string option = utf8(argv[i]);
        // The sandbox launcher always adds the control channel and stream plugin; neither is used here.
        if (option.rfind("--input-ipc-client=", 0) == 0 || option.rfind("--scripts=", 0) == 0 ||
            option.rfind("--lumex-", 0) == 0) continue;
        const auto separator = option.find('=');
        if (option.compare(0, 2, "--") != 0 || separator == std::string::npos) return fail("Invalid warm-up options.");
        option[separator] = '\0';
        // An unknown rendering option only makes the cache less complete.
        mpv.setOption(handle, option.c_str() + 2, option.c_str() + separator + 1);
    }
    if (mpv.initialize(handle) < 0) return fail("Could not initialize libmpv.");

    constexpr uint64_t aspectChange = 1;
    // Long enough for the full-screen frames that follow the first one, which use other shaders.
    constexpr ULONGLONG fullScreenMs = 250;
    mpv.observe(handle, aspectChange, "video-params/aspect", MPV_FORMAT_DOUBLE);

    std::vector<std::string> clips;
    WIN32_FIND_DATAW entry{};
    const HANDLE search = FindFirstFileW((folder + L"\\*.mkv").c_str(), &entry);
    if (search != INVALID_HANDLE_VALUE) {
        do clips.push_back(utf8((folder + L"\\" + entry.cFileName).c_str()));
        while (FindNextFileW(search, &entry));
        FindClose(search);
    }
    int drawn = 0;
    for (const auto& clip : clips) {
        // A new video output per clip: every movie gets a fresh player, and the shaders of its first frames
        // differ from those drawn once the renderer has measured a previous clip's brightness.
        if (&clip != clips.data()) {
            const char* close[] = {"set", "vo", "null", nullptr};
            const char* open[] = {"set", "vo", "gpu-next", nullptr};
            mpv.command(handle, 0, close);
            SetWindowPos(window, nullptr, 0, 0, screenWidth, screenHeight, SWP_NOZORDER | SWP_NOACTIVATE);
            mpv.command(handle, 0, open);
        }
        const char* load[] = {"loadfile", clip.c_str(), "replace", nullptr};
        if (mpv.command(handle, 0, load) < 0) continue;
        const ULONGLONG deadline = GetTickCount64() + 10000;
        bool started = false, ended = false, drew = false, windowed = false;
        ULONGLONG drewAt = 0;
        double aspect = 0;
        while (!ended && GetTickCount64() < deadline) {
            // mpv's window is a child of ours, so its thread waits for this one to answer messages.
            MSG message{};
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) DispatchMessageW(&message);
            const auto* event = mpv.wait(handle, 0.01);
            if (event->event_id == MPV_EVENT_START_FILE) started = true;
            else if (event->event_id == MPV_EVENT_PLAYBACK_RESTART && started && !drew) {
                drew = true;
                drewAt = GetTickCount64();
            } else if (event->event_id == MPV_EVENT_END_FILE && started) ended = true;
            else if (event->event_id == MPV_EVENT_PROPERTY_CHANGE && event->reply_userdata == aspectChange) {
                const auto* change = static_cast<const mpv_event_property*>(event->data);
                if (change->format == MPV_FORMAT_DOUBLE && change->data) aspect = *static_cast<const double*>(change->data);
            }
            if (drew && !windowed && aspect > 0 && GetTickCount64() - drewAt >= fullScreenMs)
                windowed = centerWindowedPlayer(window, aspect);
        }
        if (drew) ++drawn;
    }
    std::fprintf(stderr, "Drew %d of %d warm-up clips.\n", drawn, static_cast<int>(clips.size()));
    std::fflush(stderr);
    // Shaders are written as they are compiled, so there is nothing to wait for in mpv's shutdown.
    ExitProcess(!clips.empty() && drawn == static_cast<int>(clips.size()) ? 0 : 1);
}

void applyWindowIcon(HWND hwnd) {
    wchar_t iconPath[MAX_PATH]{};
    const DWORD length = GetEnvironmentVariableW(L"LUMEX_WINDOW_ICON", iconPath, MAX_PATH);
    if (!length || length >= MAX_PATH) return;
    const HICON bigIcon = static_cast<HICON>(LoadImageW(
        nullptr, iconPath, IMAGE_ICON, GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON), LR_LOADFROMFILE));
    const HICON smallIcon = static_cast<HICON>(LoadImageW(
        nullptr, iconPath, IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_LOADFROMFILE));
    if (bigIcon) SendMessageW(hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(bigIcon));
    if (smallIcon) SendMessageW(hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(smallIcon));
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc < 2 || std::wcscmp(argv[1], L"--sandbox") != 0)
        return fail("Use npm run dev:win-player to launch from Lumex.");
    // Remove CWD and PATH from the DLL search order before loading system DLLs or libmpv-2.dll.
    SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    SetCurrentProcessExplicitAppUserModelID(L"com.lukasdahlgren.lumex");
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    INITCOMMONCONTROLSEX common{sizeof(common), ICC_BAR_CLASSES};
    if (!InitCommonControlsEx(&common)) return fail("Could not initialize Windows controls.");

    Player player;
    std::wstring library(32768, L'\0');
    const auto size = GetModuleFileNameW(nullptr, library.data(), static_cast<DWORD>(library.size()));
    if (!size || size >= library.size()) return fail("Could not locate staged libmpv.");
    library.resize(size);
    library.erase(library.find_last_of(L'\\') + 1);
    library += L"libmpv-2.dll";
    if (!player.mpv.load(library.c_str())) return fail("Could not load the x64 libmpv runtime.");
    constexpr wchar_t warmupOption[] = L"--lumex-shader-warmup=";
    for (int i = 2; i < argc; ++i) {
        if (std::wcsncmp(argv[i], warmupOption, std::size(warmupOption) - 1) == 0)
            return warmShaders(player.mpv, argv[i] + std::size(warmupOption) - 1, argc, argv);
    }
    const HINSTANCE instance = GetModuleHandleW(nullptr);
    std::array<BYTE, cursorSize * cursorSize / 8> andMask;
    andMask.fill(0xff);
    const std::array<BYTE, cursorSize * cursorSize / 8> xorMask{};
    player.hiddenCursor = CreateCursor(instance, 0, 0, cursorSize, cursorSize, andMask.data(), xorMask.data());
    if (!player.hiddenCursor) return fail("Could not create the hidden playback cursor.");
    WNDCLASSW mainClass{};
    mainClass.hInstance = instance;
    mainClass.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
    mainClass.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
    mainClass.lpfnWndProc = windowProc;
    mainClass.lpszClassName = L"LumexPlayer";
    WNDCLASSW inspectorClass = mainClass;
    inspectorClass.lpfnWndProc = inspectorProc;
    inspectorClass.lpszClassName = L"LumexPlayerInspector";
    WNDCLASSW videoClass = mainClass;
    videoClass.lpfnWndProc = videoProc;
    videoClass.lpszClassName = L"LumexPlayerVideo";
    WNDCLASSW loadingClass = mainClass;
    loadingClass.lpfnWndProc = loadingProc;
    loadingClass.lpszClassName = L"LumexPlayerLoading";
    if (!RegisterClassW(&mainClass) || !RegisterClassW(&inspectorClass) ||
        !RegisterClassW(&videoClass) || !RegisterClassW(&loadingClass))
        return fail("Could not register player window classes.");

    player.window = CreateWindowExW(0, mainClass.lpszClassName, L"Lumex",
        (WS_OVERLAPPEDWINDOW & ~WS_CAPTION) | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT, defaultWindowWidth,
        defaultWindowHeight, nullptr, nullptr, instance, &player);
    if (!player.window) return fail("Could not create the player window.");
    applyWindowIcon(player.window);
    centerWindowedPlayer(player.window);
    const BOOL dark = TRUE;
    DwmSetWindowAttribute(player.window, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
    const auto child = [&](HWND parent, const wchar_t* type, const wchar_t* text, DWORD style, int id = 0, DWORD exStyle = 0) {
        const auto control = CreateWindowExW(exStyle, type, text, WS_CHILD | WS_VISIBLE | style, 0, 0, 0, 0,
            parent, reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)), instance, nullptr);
        if (control) SendMessageW(control, WM_SETFONT, reinterpret_cast<WPARAM>(GetStockObject(DEFAULT_GUI_FONT)), TRUE);
        return control;
    };
    player.video = child(player.window, videoClass.lpszClassName, L"", WS_CLIPCHILDREN | WS_CLIPSIBLINGS);
    if (!player.video) return fail("Could not create the video surface.");
    if (!player.hud.create(player.window, instance)) return fail("Could not create the playback HUD.");
    player.inspector = CreateWindowExW(WS_EX_LAYERED, inspectorClass.lpszClassName, L"Playback info", WS_CHILD | WS_CLIPSIBLINGS,
        0, 0, 0, 0, player.window, nullptr, instance, nullptr);
    player.loadingScreen = child(player.window, loadingClass.lpszClassName, L"Loading movie", WS_CLIPSIBLINGS, 0, WS_EX_LAYERED);
    if (player.loadingScreen) SetLayeredWindowAttributes(player.loadingScreen, 0, 255, LWA_ALPHA);
    if (!player.inspector || !player.loadingScreen)
        return fail("Could not create playback controls.");
    if (!player.caption.create(player.window, player.hud.hwnd(), instance)) return fail("Could not create the window caption.");

    player.hud.callbacks.onPlayPause = [&] {
        if (!player.handle || !player.loaded || player.startupHold) return;
        const char* args[] = {"cycle", "pause", nullptr};
        player.mpv.command(player.handle, 0, args);
    };
    player.hud.callbacks.onSeekRelative = [&](double delta) {
        if (!player.handle || !player.loaded) return;
        if (player.joinSkip(delta)) return;
        char val[32]{};
        std::snprintf(val, sizeof(val), "%.3f", delta);
        const char* args[] = {"seek", val, "relative+exact", nullptr};
        if (player.mpv.command(player.handle, seekCommand, args) < 0) player.clearPendingSeek();
    };
    player.hud.callbacks.onSeekAbsolute = [&](double target) {
        if (!player.handle || !player.loaded) return;
        char val[32]{};
        std::snprintf(val, sizeof(val), "%.3f", target);
        player.dropWaitingSkip();
        player.anticipateSeek(target, false);
        // Timeline clicks land on the nearest keyframe to avoid decoding a full GOP over Drive;
        // relative arrow/button skips stay exact.
        const char* args[] = {"seek", val, "absolute+keyframes", nullptr};
        player.seekPending = player.mpv.command(player.handle, seekCommand, args) >= 0;
        if (!player.seekPending) player.clearPendingSeek();
    };
    player.hud.callbacks.onVolume = [&](double vol) {
        if (!player.handle) return;
        char val[32]{};
        std::snprintf(val, sizeof(val), "%.2f", vol);
        const char* args[] = {"set", "volume", val, nullptr};
        player.mpv.command(player.handle, 0, args);
        const char* unmute[] = {"set", "mute", "no", nullptr};
        player.mpv.command(player.handle, 0, unmute);
    };
    player.hud.callbacks.onMuteToggle = [&] {
        if (!player.handle) return;
        const char* args[] = {"cycle", "mute", nullptr};
        player.mpv.command(player.handle, 0, args);
    };
    player.hud.callbacks.onFullscreenToggle = [&] { player.toggleFullscreen(); };
    player.hud.callbacks.onSelectAudio = [&](const std::string& id) {
        if (!player.handle) return;
        const char* args[] = {"set", "aid", id.c_str(), nullptr};
        player.mpv.command(player.handle, 0, args);
        if (player.loaded && id != "no" && std::isfinite(player.position) && player.position >= 0) {
            // Work around mpv#18869 / mpv#18365: on DV Profile 7 / TrueHD MKVs with a large
            // demuxer read-ahead, mpv's internal refresh seek fails and leaves audio silent until
            // the read-ahead drains. Dropping buffers and seeking to the current position forces
            // the demuxer to immediately deliver packets for the newly selected audio track.
            const char* dropArgs[] = {"drop-buffers", nullptr};
            player.mpv.command(player.handle, 0, dropArgs);
            char pos[32]{};
            std::snprintf(pos, sizeof(pos), "%.3f", player.position);
            player.anticipateSeek(player.position, true);
            const char* seekArgs[] = {"seek", pos, "absolute+exact", nullptr};
            player.seekPending = player.mpv.command(player.handle, seekCommand, seekArgs) >= 0;
        }
    };
    player.hud.callbacks.onSelectSubtitle = [&](const std::string& id) {
        // Re-picking the visible track changes nothing, so it must not seek either.
        if (!player.handle || (player.subSlotsKnown && id == player.visibleSub)) return;
        player.selectSubtitle(id);
    };
    player.hud.callbacks.onRenameTrack = [&](bool subtitle, const std::string& id, const std::wstring& name) {
        player.renameTrack(subtitle, id, name);
    };
    player.hud.callbacks.onSubBrightness = [&](double nits) {
        if (!player.handle) return;
        player.publishSubBrightness(nits);
    };
    // Lumex remembers the placement for every movie (it observes sub-pos).
    player.hud.callbacks.onSubPosition = [&](double pos) {
        if (!player.handle) return;
        char val[16]{};
        std::snprintf(val, sizeof(val), "%.0f", std::clamp(pos, 0.0, 100.0));
        const char* args[] = {"set", "sub-pos", val, nullptr};
        player.mpv.command(player.handle, 0, args);
    };
    player.hud.callbacks.onSubScale = [&](double scale) {
        if (!player.handle) return;
        char val[16]{};
        std::snprintf(val, sizeof(val), "%.2f", std::clamp(scale, 0.5, 2.0));
        const char* args[] = {"set", "sub-scale", val, nullptr};
        player.mpv.command(player.handle, 0, args);
    };
    player.hud.callbacks.onSubStyle = [&](bool yellow, bool background) {
        if (!player.handle) return;
        player.publishSubStyle(yellow, background);
    };
    player.hud.callbacks.onPicture = [&](const char* property, int value) {
        if (!player.handle) return;
        char val[16]{};
        std::snprintf(val, sizeof(val), "%d", std::clamp(value, -100, 100));
        const char* args[] = {"set", property, val, nullptr};
        player.mpv.command(player.handle, 0, args);
    };
    player.hud.callbacks.onActivity = [&] { player.wakeControls(); };
    player.hud.callbacks.onSkip = [&] {
        if (player.hud.skipActionable()) player.notifyLumex("lumex-skip", player.hud.skipPromptKind().c_str());
    };
    player.hud.callbacks.onUpNextSelect = [&](const std::string& id) {
        player.notifyLumex("lumex-up-next-select", id.c_str());
    };
    player.hud.callbacks.onUpNextDismiss = [&] { player.notifyLumex("lumex-up-next-dismiss"); };
    player.hud.callbacks.onUpNextClose = [&] { player.notifyLumex("lumex-up-next-close"); };
    player.hud.callbacks.onNeedFrame = [&] { player.driver.request(); };
    player.caption.onNeedFrame = [&] { player.driver.request(); };
    player.driver.start(player.window);
    player.syncHudInspector();
    player.layout();

    player.handle = player.mpv.create();
    if (!player.handle) return fail("Could not create libmpv.");
    const auto wid = std::to_string(static_cast<uint32_t>(reinterpret_cast<UINT_PTR>(player.video)));
    const char* options[][2] = {{"wid", wid.c_str()}, {"config", "no"}, {"load-scripts", "no"},
        {"osc", "no"}, {"input-default-bindings", "no"}, {"input-vo-keyboard", "yes"}, {"vo", "gpu-next"}, {"gpu-api", "d3d11"},
        {"gpu-context", "d3d11"}, {"hwdec", "auto-safe"}, {"cursor-autohide", "no"}, {"volume-max", "100"}};
    for (const auto& option : options) {
        if (player.mpv.setOption(player.handle, option[0], option[1]) < 0) return fail(option[0]);
    }
    if (!applySandboxOptions(player, argc, argv)) return fail("Invalid Windows player launch options.");
    if (player.mpv.initialize(player.handle) < 0) return fail("Could not initialize libmpv.");
    for (const auto& shortcut : shortcuts) {
        const char* args[] = {"keybind", shortcut.mpvKey, shortcut.command, nullptr};
        if (player.mpv.command(player.handle, 0, args) < 0) return fail("Could not queue a playback shortcut.");
    }
    player.mpv.wakeup(player.handle, [](void* window) { PostMessageW(static_cast<HWND>(window), mpvReady, 0, 0); }, player.window);
    player.mpv.observe(player.handle, 1, "pause", MPV_FORMAT_FLAG);
    player.mpv.observe(player.handle, 2, "duration", MPV_FORMAT_DOUBLE);
    player.mpv.observe(player.handle, 3, "time-pos", MPV_FORMAT_DOUBLE);
    player.mpv.observe(player.handle, 4, "media-title", MPV_FORMAT_STRING);
    player.mpv.observe(player.handle, 5, "paused-for-cache", MPV_FORMAT_FLAG);
    player.mpv.observe(player.handle, 6, "video-params/aspect", MPV_FORMAT_DOUBLE);
    player.mpv.observe(player.handle, 7, "volume", MPV_FORMAT_DOUBLE);
    player.mpv.observe(player.handle, 8, "mute", MPV_FORMAT_FLAG);
    player.mpv.observe(player.handle, 9, "track-list", MPV_FORMAT_NODE);
    player.mpv.observe(player.handle, 10, "aid", MPV_FORMAT_STRING);
    player.mpv.observe(player.handle, 12, "sub-scale", MPV_FORMAT_DOUBLE);
    player.mpv.observe(player.handle, 13, "user-data/lumex-sub-brightness", MPV_FORMAT_NODE);
    player.mpv.observe(player.handle, 14, "video-target-params/gamma", MPV_FORMAT_STRING);
    // Subtitle brightness needs an HDR video on an HDR output, and the output's peak (ids 25-26).
    player.mpv.observe(player.handle, 25, "video-target-params/max-luma", MPV_FORMAT_DOUBLE);
    player.mpv.observe(player.handle, 26, "video-params/gamma", MPV_FORMAT_STRING);
    // Lumex sets alang to the title's original language; the track menus also show that language.
    player.mpv.observe(player.handle, 15, "alang", MPV_FORMAT_STRING);
    // Picture adjustments, in PlayerHud::kPictureProps order (ids 16-19).
    for (int i = 0; i < PlayerHud::kPictureCount; ++i)
        player.mpv.observe(player.handle, 16 + i, PlayerHud::kPictureProps[i], MPV_FORMAT_INT64);
    // Startup and resize holds (ids 20-24).
    player.mpv.observe(player.handle, 20, "user-data/lumex-settings-pending", MPV_FORMAT_FLAG);
    player.mpv.observe(player.handle, 21, "demuxer-cache-duration", MPV_FORMAT_DOUBLE);
    player.mpv.observe(player.handle, 22, "demuxer-cache-idle", MPV_FORMAT_FLAG);
    player.mpv.observe(player.handle, 23, "osd-width", MPV_FORMAT_INT64);
    player.mpv.observe(player.handle, 24, "osd-height", MPV_FORMAT_INT64);
    // Buffered ranges, so a seek that needs Drive shows the loading spinner at once (id 27).
    player.mpv.observe(player.handle, 27, "demuxer-cache-state", MPV_FORMAT_NODE);
    // Subtitle placement from the Subtitles menu or Lumex's restore (id 28).
    player.mpv.observe(player.handle, 28, "sub-pos", MPV_FORMAT_DOUBLE);
    // Subtitle text color and dark background, restored by Lumex or set from the menu (ids 29-30).
    player.mpv.observe(player.handle, 29, "user-data/lumex-sub-yellow", MPV_FORMAT_FLAG);
    player.mpv.observe(player.handle, 30, "user-data/lumex-sub-background", MPV_FORMAT_FLAG);
    player.publishSubBrightness(kDefaultSubBrightness);
    player.toggleFullscreen();
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &player.animateSpinner, 0);
    player.hud.setReduceMotion(!player.animateSpinner);
    player.caption.setReduceMotion(!player.animateSpinner);
    // The controls' first paint at full-screen size takes most of a second (GDI+ sets up its fonts).
    // Done on the UI thread when it ran after Play, it froze the loading spinner and then the first
    // second of the movie. Pay it now, before the window shows and normally long before Play.
    if (const ULONGLONG warm = player.hud.warmPaint(); warm >= 20) {
        char text[96]{};
        std::snprintf(text, sizeof(text), "controls first paint done at startup in %llums", static_cast<unsigned long long>(warm));
        player.report(text);
    }
    player.showLoadingScreen(true);
    if (!player.startHidden) ShowWindow(player.window, SW_SHOW);
    GetCursorPos(&player.lastPointer);
    player.wakeControls();
    player.scheduleControls();

    MSG message{};
    BOOL result;
    while ((result = GetMessageW(&message, nullptr, 0, 0)) > 0) {
        if (player.keyboardMessage(message)) continue;
        if (message.message >= WM_KEYFIRST && message.message <= WM_KEYLAST && !player.hud.isRenaming()
            && IsDialogMessageW(player.window, &message)) continue;
        TranslateMessage(&message);
        const ULONGLONG dispatchStart = GetTickCount64();
        DispatchMessageW(&message);
        player.noteSlowMessage(message, GetTickCount64() - dispatchStart);
    }
    return result < 0 ? 1 : 0;
}
