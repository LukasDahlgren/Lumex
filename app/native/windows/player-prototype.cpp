#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <windowsx.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <shobjidl.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include "../../resources-libmpv/include/mpv/client.h"
#include "player-caption.h"

namespace {
constexpr UINT mpvReady = WM_APP + 1;
constexpr UINT mpvClosed = WM_APP + 2;
constexpr int seekScale = 65535;
constexpr uint64_t seekCommand = 1;
constexpr int playButton = 101;
constexpr int fullscreenButton = 102;
constexpr UINT_PTR inspectorTimer = 1;
constexpr UINT_PTR controlsTimer = 2;
constexpr UINT_PTR spinnerTimer = 3;
constexpr ULONGLONG controlsIdleMs = 1500;
constexpr int cursorSize = 32;
constexpr int defaultWindowWidth = 1920;
constexpr int defaultWindowHeight = 1200;
constexpr uint64_t inspectorReply = 100;

struct Shortcut {
    UINT key;
    const char* mpvKey;
    const char* command;
    bool repeats = false;
    bool shift = false;
};

constexpr Shortcut shortcuts[] = {
    {'F', "f", "script-message lumex-native-fullscreen"},
    {VK_F11, "F11", "script-message lumex-native-fullscreen"},
    {VK_ESCAPE, "ESC", "script-message lumex-native-escape"},
    {VK_SPACE, "SPACE", "no-osd cycle pause"},
    {VK_LEFT, "LEFT", "no-osd seek -5 relative+exact", true},
    {VK_RIGHT, "RIGHT", "no-osd seek 5 relative+exact", true},
    {VK_DOWN, "DOWN", "no-osd seek -60 relative+exact", true},
    {VK_UP, "UP", "no-osd seek 60 relative+exact", true},
    {'I', "I", "script-message lumex-native-inspector", false, true},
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
constexpr size_t inspectorColumnRows = std::size(infoRows) / 2;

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
            && resolve(getAsync, "mpv_get_property_async")
            && resolve(command, "mpv_command_async") && resolve(wait, "mpv_wait_event")
            && resolve(wakeup, "mpv_set_wakeup_callback") && resolve(destroy, "mpv_terminate_destroy");
    }

    ~Mpv() { if (library) FreeLibrary(library); }
};

struct Player {
    Mpv mpv;
    PlayerCaption caption;
    mpv_handle* handle = nullptr;
    HWND window = nullptr;
    HWND video = nullptr;
    HWND panel = nullptr;
    HWND play = nullptr;
    HWND seek = nullptr;
    HWND time = nullptr;
    HWND fullscreen = nullptr;
    HWND inspector = nullptr;
    HWND loadingScreen = nullptr;
    HCURSOR hiddenCursor = nullptr;
    std::array<std::wstring, std::size(infoRows)> infoValues;
    HBRUSH panelBrush = CreateSolidBrush(RGB(20, 20, 20));
    WINDOWPLACEMENT savedPlacement{sizeof(WINDOWPLACEMENT), 0, 0, {}, {}, {}};
    LONG_PTR savedStyle = 0;
    bool full = false;
    bool dragging = false;
    bool seekPending = false;
    int dragOffset = 0;
    bool loaded = false;
    bool minimized = false;
    bool buffering = false;
    bool resizing = false;
    bool useDefaultWindowSize = true;
    bool restoreInspector = false;
    RECT resizeStart{};
    double videoAspect = 0;
    bool startupLoading = true;
    BOOL animateSpinner = TRUE;
    unsigned spinnerStep = 0;
    bool closing = false;
    bool cursorHidden = false;
    bool pointerActivity = false;
    bool pointerDown = false;
    bool pointerInPlayer = false;
    POINT lastPointer{};
    ULONGLONG lastActivity = 0;
    int displayedSecond = -1;
    double position = 0;
    double duration = 0;
    const wchar_t* status = L"Loading…";

    ~Player() {
        if (handle) {
            mpv.wakeup(handle, nullptr, nullptr);
            mpv.destroy(handle);
        }
        if (window) DestroyWindow(window);
        if (hiddenCursor) DestroyCursor(hiddenCursor);
        DeleteObject(panelBrush);
    }

    void layout() {
        RECT area{};
        GetClientRect(window, &area);
        const int dpi = GetDpiForWindow(window);
        const auto px = [dpi](int value) { return MulDiv(value, dpi, 96); };
        const int panelWidth = std::min(static_cast<int>(area.right) - px(24), px(860));
        const int panelHeight = px(42);
        MoveWindow(video, 0, 0, area.right, area.bottom, TRUE);
        SetWindowPos(panel, HWND_TOP, (area.right - panelWidth) / 2,
            area.bottom - panelHeight - px(12), panelWidth, panelHeight, SWP_NOACTIVATE);
        MoveWindow(play, px(8), px(7), px(60), px(28), TRUE);
        MoveWindow(seek, px(76), px(9), std::max(0, panelWidth - px(268)), px(26), TRUE);
        MoveWindow(time, panelWidth - px(185), px(13), px(96), px(20), TRUE);
        MoveWindow(fullscreen, panelWidth - px(86), px(7), px(78), px(28), TRUE);
        const int infoWidth = std::min(static_cast<int>(area.right) - px(24), px(680));
        const int infoHeight = std::min(static_cast<int>(area.bottom) - panelHeight - px(34), px(405));
        SetWindowPos(inspector, HWND_TOP, area.right - infoWidth - px(12), px(12), infoWidth,
            std::max(0, infoHeight), SWP_NOACTIVATE);
        SetWindowPos(loadingScreen, HWND_TOP, 0, 0, area.right, area.bottom, SWP_NOACTIVATE);
        caption.layout(full || resizing);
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
            if (!IsWindowVisible(panel)) ShowWindow(panel, SW_SHOWNOACTIVATE);
            caption.setHudVisible(true);
        }
    }

    void hideControls() {
        if (IsWindowVisible(panel)) {
            const HWND focused = GetFocus();
            if (focused && IsChild(panel, focused)) SetFocus(window);
            ShowWindow(panel, SW_HIDE);
        }
        caption.setHudVisible(false);
    }

    void showLoadingScreen(bool show) {
        startupLoading = show;
        if (show) {
            spinnerStep = 0;
            SetWindowPos(loadingScreen, HWND_TOP, 0, 0, 0, 0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            hideControls();
            caption.layout(full);
            if (animateSpinner) SetTimer(window, spinnerTimer, 75, nullptr);
        } else {
            KillTimer(window, spinnerTimer);
            ShowWindow(loadingScreen, SW_HIDE);
        }
        wakeControls();
    }

    void animateLoadingScreen() {
        spinnerStep = (spinnerStep + 1) % 12;
        RECT area{};
        GetClientRect(loadingScreen, &area);
        const int half = MulDiv(20, GetDpiForWindow(window), 96);
        const RECT spinner{area.right / 2 - half, area.bottom / 2 - half,
            area.right / 2 + half, area.bottom / 2 + half};
        InvalidateRect(loadingScreen, &spinner, FALSE);
    }

    void updateControls() {
        if (closing || resizing) return;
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
        if (leftPlayer && !dragging) {
            hideControls();
            setCursorHidden(false);
            return;
        }
        if (!loaded || buffering || dragging) {
            if (inPlayer || dragging) wakeControls();
            return;
        }
        const bool hover = pointerActivity && IsWindowVisible(panel) &&
            (target == panel || (target && IsChild(panel, target)) || caption.contains(target));
        const bool idle = !hover && GetTickCount64() - lastActivity >= controlsIdleMs;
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
        if (IsWindowVisible(inspector)) {
            ShowWindow(inspector, SW_HIDE);
            KillTimer(window, inspectorTimer);
        } else {
            ShowWindow(inspector, SW_SHOWNOACTIVATE);
            sampleInspector();
            SetTimer(window, inspectorTimer, 500, nullptr);
        }
    }

    void updateInfo(const mpv_event& event) {
        if (!IsWindowVisible(inspector) || !loaded) return;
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
        InvalidateRect(inspector, nullptr, FALSE);
    }

    bool keyboardMessage(const MSG& message) {
        if (!handle || (message.message != WM_KEYDOWN && message.message != WM_KEYUP)) return false;
        if (message.message == WM_KEYDOWN) wakeControls();
        if ((GetKeyState(VK_CONTROL) | GetKeyState(VK_MENU)) & 0x8000) return false;
        const bool shift = (GetKeyState(VK_SHIFT) & 0x8000) != 0;
        for (const auto& shortcut : shortcuts) {
            if (shortcut.key != message.wParam || shortcut.shift != shift) continue;
            // The focused slider keeps its finer horizontal arrow increments.
            if (message.hwnd == seek && (message.wParam == VK_LEFT || message.wParam == VK_RIGHT)) return false;
            if (message.message == WM_KEYDOWN && (shortcut.repeats || !(message.lParam & (1L << 30)))) {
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
        caption.layout(full);
        SetWindowTextW(fullscreen, full ? L"Windowed" : L"Fullscreen");
    }

    void showTime(double seconds) {
        const auto elapsed = static_cast<int>(seconds);
        if (displayedSecond == elapsed) return;
        displayedSecond = elapsed;
        const auto total = static_cast<int>(duration);
        wchar_t label[64]{};
        std::swprintf(label, std::size(label), L"%d:%02d / %d:%02d",
            elapsed / 60, elapsed % 60, total / 60, total % 60);
        SetWindowTextW(time, label);
    }

    void refresh() {
        if (!loaded || !handle) {
            SetWindowTextW(time, status);
            return;
        }
        if (dragging || seekPending || duration <= 0) return;
        const double current = std::clamp(position, 0.0, duration);
        SendMessageW(seek, TBM_SETPOS, TRUE, static_cast<int>(current / duration * seekScale));
        showTime(current);
    }

    double sliderTime() const {
        return duration * SendMessageW(seek, TBM_GETPOS, 0, 0) / seekScale;
    }

    void commitSeek() {
        if (!loaded || duration <= 0) return;
        const double targetTime = sliderTime();
        char target[32]{};
        std::snprintf(target, sizeof(target), "%.3f", targetTime);
        const char* args[] = {"seek", target, "absolute+exact", nullptr};
        seekPending = mpv.command(handle, seekCommand, args) >= 0;
        showTime(targetTime);
    }

    void moveSeekThumb(int x) {
        RECT channel{}, thumb{};
        SendMessageW(seek, TBM_GETCHANNELRECT, 0, reinterpret_cast<LPARAM>(&channel));
        SendMessageW(seek, TBM_GETTHUMBRECT, 0, reinterpret_cast<LPARAM>(&thumb));
        const int halfThumbWidth = (thumb.right - thumb.left) / 2;
        const int start = channel.left + halfThumbWidth;
        const int end = channel.right - halfThumbWidth;
        if (end <= start) return;
        const int offset = std::clamp(x - dragOffset, start, end) - start;
        SendMessageW(seek, TBM_SETPOS, TRUE, MulDiv(offset, seekScale, end - start));
        showTime(sliderTime());
    }

    void events() {
        for (auto event = mpv.wait(handle, 0); event->event_id != MPV_EVENT_NONE; event = mpv.wait(handle, 0)) {
            if (event->event_id == MPV_EVENT_START_FILE) {
                if (!startupLoading) showLoadingScreen(true);
            } else if (event->event_id == MPV_EVENT_FILE_LOADED) {
                loaded = true;
                pointerActivity = false;
                GetCursorPos(&lastPointer);
                wakeControls();
                EnableWindow(play, TRUE);
                EnableWindow(seek, duration > 0);
                if (IsWindowVisible(inspector)) sampleInspector();
            } else if (event->event_id == MPV_EVENT_CLIENT_MESSAGE) {
                const auto* message = static_cast<const mpv_event_client_message*>(event->data);
                if (!message || message->num_args != 1) continue;
                const char* action = message->args[0];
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
                wakeControls();
                if (std::strcmp(action, "lumex-native-inspector") == 0) toggleInspector();
                if (std::strcmp(action, "lumex-native-fullscreen") == 0) toggleFullscreen();
                if (std::strcmp(action, "lumex-native-escape") == 0) {
                    if (IsWindowVisible(inspector)) toggleInspector();
                    else if (full) toggleFullscreen();
                }
            } else if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY &&
                event->reply_userdata >= inspectorReply && event->reply_userdata < inspectorReply + infoValues.size()) {
                updateInfo(*event);
            } else if (event->event_id == MPV_EVENT_PROPERTY_CHANGE) {
                const auto* change = static_cast<const mpv_event_property*>(event->data);
                if (!change->data) continue;
                switch (event->reply_userdata) {
                case 1:
                    SetWindowTextW(play, *static_cast<const int*>(change->data) ? L"Play" : L"Pause");
                    if (loaded) wakeControls();
                    break;
                case 2:
                    duration = *static_cast<const double*>(change->data);
                    displayedSecond = -1;
                    if (duration > 0) {
                        const auto sliderStep = [this](double seconds) {
                            return std::max(1L, std::lround(std::min(seconds / duration, 1.0) * seekScale));
                        };
                        SendMessageW(seek, TBM_SETLINESIZE, 0, sliderStep(0.5));
                        SendMessageW(seek, TBM_SETPAGESIZE, 0, sliderStep(5));
                    }
                    EnableWindow(seek, loaded && duration > 0);
                    break;
                case 3: position = *static_cast<const double*>(change->data); break;
                case 4: {
                    const auto title = wideString(*static_cast<char* const*>(change->data));
                    if (!title.empty()) {
                        SetWindowTextW(window, title.c_str());
                        caption.setTitle(title);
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
                }
            } else if (event->event_id == MPV_EVENT_SEEK && loaded) {
                wakeControls();
            } else if (event->event_id == MPV_EVENT_PLAYBACK_RESTART) {
                seekPending = false;
                if (startupLoading && loaded) showLoadingScreen(false);
            } else if (event->event_id == MPV_EVENT_COMMAND_REPLY && event->reply_userdata == seekCommand && event->error < 0) {
                seekPending = false;
            } else if (event->event_id == MPV_EVENT_END_FILE) {
                const auto* end = static_cast<const mpv_event_end_file*>(event->data);
                loaded = false;
                videoAspect = 0;
                EnableWindow(play, FALSE);
                EnableWindow(seek, FALSE);
                seekPending = false;
                infoValues.fill({});
                InvalidateRect(inspector, nullptr, FALSE);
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
            restoreInspector = IsWindowVisible(inspector);
            hideControls();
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
        if (restoreInspector) ShowWindow(inspector, SW_SHOWNOACTIVATE);
        caption.layout(full);
        wakeControls();
    }

    void close() {
        if (closing) return;
        closing = true;
        loaded = false;
        KillTimer(window, inspectorTimer);
        KillTimer(window, controlsTimer);
        KillTimer(window, spinnerTimer);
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

LRESULT CALLBACK seekProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam, UINT_PTR, DWORD_PTR data) {
    auto& player = *reinterpret_cast<Player*>(data);
    switch (msg) {
    case WM_LBUTTONDOWN:
    case WM_LBUTTONDBLCLK: {
        if (!player.loaded || player.duration <= 0) break;
        const POINT point{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
        RECT thumb{};
        SendMessageW(window, TBM_GETTHUMBRECT, 0, reinterpret_cast<LPARAM>(&thumb));
        player.dragOffset = PtInRect(&thumb, point) ? point.x - (thumb.left + thumb.right) / 2 : 0;
        SetFocus(window);
        SetCapture(window);
        player.dragging = true;
        if (!PtInRect(&thumb, point)) player.moveSeekThumb(point.x);
        return 0;
    }
    case WM_MOUSEMOVE:
        if (!player.dragging) break;
        player.moveSeekThumb(GET_X_LPARAM(lParam));
        return 0;
    case WM_LBUTTONUP:
        if (!player.dragging) break;
        player.moveSeekThumb(GET_X_LPARAM(lParam));
        player.dragging = false;
        ReleaseCapture();
        player.commitSeek();
        return 0;
    case WM_CAPTURECHANGED:
        if (player.dragging) {
            player.dragging = false;
            player.refresh();
        }
        break;
    }
    return DefSubclassProc(window, msg, wParam, lParam);
}

LRESULT CALLBACK panelProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_COMMAND || msg == WM_HSCROLL)
        return SendMessageW(GetParent(window), msg, wParam, lParam);
    auto* player = reinterpret_cast<Player*>(GetWindowLongPtrW(GetParent(window), GWLP_USERDATA));
    if (msg == WM_DRAWITEM) {
        const auto& item = *reinterpret_cast<const DRAWITEMSTRUCT*>(lParam);
        const bool pressed = (item.itemState & ODS_SELECTED) != 0;
        const bool disabled = (item.itemState & ODS_DISABLED) != 0;
        const HDC dc = item.hDC;
        const int saved = SaveDC(dc);
        SetDCBrushColor(dc, pressed ? RGB(64, 64, 64) : RGB(32, 32, 32));
        SetDCPenColor(dc, RGB(54, 54, 54));
        SelectObject(dc, GetStockObject(DC_BRUSH));
        SelectObject(dc, GetStockObject(DC_PEN));
        SelectObject(dc, GetStockObject(DEFAULT_GUI_FONT));
        const auto& area = item.rcItem;
        const int radius = MulDiv(14, GetDpiForWindow(window), 96);
        RoundRect(dc, area.left, area.top, area.right, area.bottom, radius, radius);
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, disabled ? RGB(128, 128, 128) : RGB(243, 243, 243));
        wchar_t label[32]{};
        GetWindowTextW(item.hwndItem, label, std::size(label));
        RECT textBounds = area;
        DrawTextW(dc, label, -1, &textBounds, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        if ((item.itemState & ODS_FOCUS) && !(item.itemState & ODS_NOFOCUSRECT)) {
            InflateRect(&textBounds, -3, -3);
            DrawFocusRect(dc, &textBounds);
        }
        RestoreDC(dc, saved);
        return TRUE;
    }
    if (msg == WM_CTLCOLORSTATIC) {
        const auto dc = reinterpret_cast<HDC>(wParam);
        SetTextColor(dc, RGB(243, 243, 243));
        SetBkMode(dc, TRANSPARENT);
        return reinterpret_cast<LRESULT>(player->panelBrush);
    }
    if (msg == WM_ERASEBKGND) {
        RECT area{};
        GetClientRect(window, &area);
        FillRect(reinterpret_cast<HDC>(wParam), &area, player->panelBrush);
        return 1;
    }
    return DefWindowProcW(window, msg, wParam, lParam);
}

LRESULT CALLBACK inspectorProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_NCHITTEST) return HTTRANSPARENT;
    if (msg == WM_ERASEBKGND) return TRUE;
    if (msg != WM_PAINT) return DefWindowProcW(window, msg, wParam, lParam);

    const auto& player = *reinterpret_cast<Player*>(GetWindowLongPtrW(GetParent(window), GWLP_USERDATA));
    PAINTSTRUCT paint{};
    const HDC screen = BeginPaint(window, &paint);
    RECT area{};
    GetClientRect(window, &area);
    const auto buffer = CreateCompatibleDC(screen);
    const auto bitmap = CreateCompatibleBitmap(screen, area.right, area.bottom);
    const auto previousBitmap = buffer && bitmap ? SelectObject(buffer, bitmap) : nullptr;
    const HDC dc = previousBitmap ? buffer : screen;
    const int dpi = GetDpiForWindow(window);
    const int inset = MulDiv(14, dpi, 96);
    const int rowHeight = std::max(1L, (area.bottom - inset * 2) / static_cast<LONG>(inspectorColumnRows + 2));
    const int textSize = std::min(rowHeight - 1, MulDiv(13, dpi, 96));
    const auto normal = CreateFontW(-std::max(1, textSize), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
        DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, L"Segoe UI");
    const auto strong = CreateFontW(-std::max(1, textSize), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE,
        DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, L"Segoe UI");
    const auto originalFont = SelectObject(dc, normal);
    SetDCBrushColor(dc, RGB(14, 14, 14));
    FillRect(dc, &area, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
    SetDCBrushColor(dc, RGB(41, 41, 41));
    FrameRect(dc, &area, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
    SetBkMode(dc, TRANSPARENT);
    const auto draw = [dc](const wchar_t* text, RECT bounds, COLORREF color, UINT alignment = DT_LEFT) {
        SetTextColor(dc, color);
        DrawTextW(dc, text, -1, &bounds, alignment | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX);
    };
    const auto foreground = RGB(243, 243, 243);
    const auto secondary = RGB(168, 168, 168);
    SelectObject(dc, strong);
    draw(L"Playback info", RECT{inset, inset, area.right - inset, inset + rowHeight}, foreground);
    const int columnWidth = (area.right - 3 * inset) / 2;
    for (size_t i = 0; i < std::size(infoRows); ++i) {
        const auto& row = infoRows[i];
        const int x = i < inspectorColumnRows ? inset : 2 * inset + columnWidth;
        const int y = inset + (2 + static_cast<int>(i % inspectorColumnRows)) * rowHeight;
        const int valueStart = x + columnWidth * 52 / 100;
        SelectObject(dc, row.property ? normal : strong);
        draw(row.label, RECT{x, y, row.property ? valueStart - 4 : x + columnWidth, y + rowHeight},
            row.property ? secondary : foreground);
        if (row.property) draw(player.infoValues[i].empty() ? L"—" : player.infoValues[i].c_str(),
            RECT{valueStart, y, x + columnWidth, y + rowHeight}, foreground, DT_RIGHT);
    }
    SelectObject(dc, originalFont);
    DeleteObject(normal);
    DeleteObject(strong);
    if (previousBitmap) {
        BitBlt(screen, 0, 0, area.right, area.bottom, buffer, 0, 0, SRCCOPY);
        SelectObject(buffer, previousBitmap);
    }
    if (bitmap) DeleteObject(bitmap);
    if (buffer) DeleteDC(buffer);
    EndPaint(window, &paint);
    return 0;
}

LRESULT CALLBACK loadingProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_ERASEBKGND) return TRUE;
    if (msg != WM_PAINT) return DefWindowProcW(window, msg, wParam, lParam);
    const auto& player = *reinterpret_cast<Player*>(GetWindowLongPtrW(GetParent(window), GWLP_USERDATA));
    PAINTSTRUCT paint{};
    const HDC dc = BeginPaint(window, &paint);
    FillRect(dc, &paint.rcPaint, static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));
    RECT area{};
    GetClientRect(window, &area);
    const int dpi = GetDpiForWindow(window);
    const int radius = MulDiv(12, dpi, 96);
    const int dotRadius = MulDiv(2, dpi, 96);
    SelectObject(dc, GetStockObject(DC_BRUSH));
    SelectObject(dc, GetStockObject(NULL_PEN));
    for (unsigned i = 0; i < 12; ++i) {
        const double angle = i * (6.283185307 / 12);
        const int x = area.right / 2 + static_cast<int>(std::lround(radius * std::cos(angle)));
        const int y = area.bottom / 2 + static_cast<int>(std::lround(radius * std::sin(angle)));
        const unsigned trail = (player.spinnerStep + 12 - i) % 12;
        const auto shade = 243 - trail * 17;
        SetDCBrushColor(dc, RGB(shade, shade, shade));
        Ellipse(dc, x - dotRadius, y - dotRadius, x + dotRadius + 1, y + dotRadius + 1);
    }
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
        if (player->panel) player->layout();
        return 0;
    case WM_DPICHANGED: {
        const auto& area = *reinterpret_cast<const RECT*>(lParam);
        if (!player->full) SetWindowPos(window, nullptr, area.left, area.top, area.right - area.left,
            area.bottom - area.top, SWP_NOZORDER | SWP_NOACTIVATE);
        if (player->panel) player->layout();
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
    case WM_COMMAND:
        if (LOWORD(wParam) == fullscreenButton) player->toggleFullscreen();
        if (LOWORD(wParam) == playButton && player->loaded) {
            const char* args[] = {"cycle", "pause", nullptr};
            player->mpv.command(player->handle, 0, args);
        }
        return 0;
    case WM_HSCROLL:
        if (reinterpret_cast<HWND>(lParam) == player->seek && LOWORD(wParam) != TB_ENDTRACK)
            player->commitSeek();
        return 0;
    case WM_TIMER:
        if (wParam == inspectorTimer) player->sampleInspector();
        if (wParam == controlsTimer) player->updateControls();
        if (wParam == spinnerTimer) player->animateLoadingScreen();
        return 0;
    case WM_ACTIVATE:
        if (LOWORD(wParam) == WA_INACTIVE) player->setCursorHidden(false);
        else if (player->handle) player->wakeControls();
        break;
    case WM_SETCURSOR: {
        POINT pointer{};
        if (player->cursorHidden && LOWORD(lParam) == HTCLIENT && GetCursorPos(&pointer) &&
            player->isOverVideo(pointer, reinterpret_cast<HWND>(wParam))) {
            SetCursor(player->hiddenCursor);
            return TRUE;
        }
        break;
    }
    case mpvReady: if (player->handle) player->events(); return 0;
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
    mainClass.lpszClassName = L"LumexPlayerPrototype";
    WNDCLASSW panelClass = mainClass;
    panelClass.lpfnWndProc = panelProc;
    panelClass.lpszClassName = L"LumexPlayerPrototypeControls";
    WNDCLASSW inspectorClass = mainClass;
    inspectorClass.lpfnWndProc = inspectorProc;
    inspectorClass.lpszClassName = L"LumexPlayerInspector";
    WNDCLASSW videoClass = mainClass;
    videoClass.lpfnWndProc = videoProc;
    videoClass.lpszClassName = L"LumexPlayerVideo";
    WNDCLASSW loadingClass = mainClass;
    loadingClass.lpfnWndProc = loadingProc;
    loadingClass.lpszClassName = L"LumexPlayerLoading";
    if (!RegisterClassW(&mainClass) || !RegisterClassW(&panelClass) || !RegisterClassW(&inspectorClass) ||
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
    player.panel = child(player.window, panelClass.lpszClassName, L"", WS_CLIPSIBLINGS | WS_CLIPCHILDREN, 0, WS_EX_CONTROLPARENT);
    if (!player.video || !player.panel) return fail("Could not create the video or controls surface.");
    player.play = child(player.panel, L"Button", L"Pause", BS_OWNERDRAW | WS_TABSTOP | WS_DISABLED, playButton);
    player.seek = child(player.panel, TRACKBAR_CLASSW, L"Seek", TBS_NOTICKS | WS_TABSTOP | WS_DISABLED);
    player.time = child(player.panel, L"Static", player.status, SS_CENTER);
    player.fullscreen = child(player.panel, L"Button", L"Fullscreen", BS_OWNERDRAW | WS_TABSTOP, fullscreenButton);
    player.inspector = CreateWindowExW(0, inspectorClass.lpszClassName, L"Playback info", WS_CHILD | WS_CLIPSIBLINGS,
        0, 0, 0, 0, player.window, nullptr, instance, nullptr);
    player.loadingScreen = child(player.window, loadingClass.lpszClassName, L"Loading movie", WS_CLIPSIBLINGS);
    if (!player.play || !player.seek || !player.time || !player.fullscreen || !player.inspector || !player.loadingScreen)
        return fail("Could not create playback controls.");
    if (!player.caption.create(player.window, player.panel, instance)) return fail("Could not create the window caption.");
    SendMessageW(player.seek, TBM_SETRANGEMAX, TRUE, seekScale);
    if (!SetWindowSubclass(player.seek, seekProc, 1, reinterpret_cast<DWORD_PTR>(&player)))
        return fail("Could not configure the seek control.");
    player.layout();

    player.handle = player.mpv.create();
    if (!player.handle) return fail("Could not create libmpv.");
    const auto wid = std::to_string(static_cast<uint32_t>(reinterpret_cast<UINT_PTR>(player.video)));
    const char* options[][2] = {{"wid", wid.c_str()}, {"config", "no"}, {"load-scripts", "no"},
        {"osc", "no"}, {"input-default-bindings", "no"}, {"input-vo-keyboard", "yes"}, {"vo", "gpu-next"}, {"gpu-api", "d3d11"},
        {"gpu-context", "d3d11"}, {"hwdec", "auto-safe"}, {"cursor-autohide", "no"}};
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
    player.toggleFullscreen();
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &player.animateSpinner, 0);
    player.showLoadingScreen(true);
    ShowWindow(player.window, SW_SHOW);
    GetCursorPos(&player.lastPointer);
    player.wakeControls();
    SetTimer(player.window, controlsTimer, 40, nullptr);

    MSG message{};
    BOOL result;
    while ((result = GetMessageW(&message, nullptr, 0, 0)) > 0) {
        if (player.keyboardMessage(message)) continue;
        if (message.message >= WM_KEYFIRST && message.message <= WM_KEYLAST
            && IsDialogMessageW(player.window, &message)) continue;
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    return result < 0 ? 1 : 0;
}
