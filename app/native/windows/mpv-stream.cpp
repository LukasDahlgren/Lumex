#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shobjidl.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <new>

namespace {
// ABI from mpv's public client.h and stream_cb.h. The optional cancel member
// was added in API 1.106; we leave it at the value initialized by mpv.
struct MpvHandle;
struct StreamCallbacks {
    void* cookie;
    int64_t (*read)(void*, char*, uint64_t);
    int64_t (*seek)(void*, int64_t);
    int64_t (*size)(void*);
    void (*close)(void*);
};
struct Event {
    int id;
    int error;
    uint64_t replyUserdata;
    void* data;
};
struct EventProperty {
    const char* name;
    int format;
    void* data;
};
using AddStream = int (*)(MpvHandle*, const char*, void*, int (*)(void*, char*, StreamCallbacks*));
using WaitEvent = Event* (*)(MpvHandle*, double);
using ObserveProperty = int (*)(MpvHandle*, uint64_t, const char*, int);
using SetProperty = int (*)(MpvHandle*, const char*, int, void*);
constexpr int shutdownEvent = 1;
constexpr int propertyChangeEvent = 22;
constexpr int formatString = 1;
constexpr int formatInt64 = 4;
constexpr int formatDouble = 5;
constexpr uint64_t windowIdReply = 1;
constexpr uint64_t aspectReply = 2;
constexpr int loadingFailed = -13;
constexpr DWORD maxRead = 256 * 1024;
struct Request {
    uint32_t source;
    uint32_t length;
    uint64_t offset;
};
static_assert(sizeof(Request) == 16);
struct Stream {
    uint32_t source;
    int64_t size;
    int64_t position = 0;
};
HANDLE pipe = INVALID_HANDLE_VALUE;
SRWLOCK transportLock = SRWLOCK_INIT;
HWND hookedWindow = nullptr;
WNDPROC originalWndProc = nullptr;
std::atomic<double> videoAspect{0.0};
LONG dragMidX = 0;
LONG dragMidY = 0;
bool inSizeMove = false;

constexpr LONG minClientWidthDip = 480;
constexpr LONG minClientHeightDip = 270;

void getMinClientSize(HWND hwnd, double aspect, LONG& minW, LONG& minH) {
    UINT dpi = 96;
    if (const auto user32 = GetModuleHandleW(L"user32.dll")) {
        using GetDpiForWindowFn = UINT (WINAPI*)(HWND);
        if (const auto address = GetProcAddress(user32, "GetDpiForWindow")) {
            GetDpiForWindowFn fn = nullptr;
            std::memcpy(&fn, &address, sizeof(fn));
            const UINT value = fn(hwnd);
            if (value >= 96) dpi = value;
        }
    }
    minW = MulDiv(minClientWidthDip, static_cast<int>(dpi), 96);
    minH = MulDiv(minClientHeightDip, static_cast<int>(dpi), 96);
    if (aspect > 0.0) {
        minW = std::max<LONG>(minW, static_cast<LONG>(std::lround(minH * aspect)));
        minH = std::max<LONG>(minH, static_cast<LONG>(std::lround(minW / aspect)));
    }
}

LRESULT CALLBACK aspectWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_GETMINMAXINFO) {
        const LRESULT res = CallWindowProcW(originalWndProc, hwnd, msg, wParam, lParam);
        auto* info = reinterpret_cast<MINMAXINFO*>(lParam);
        RECT win{}, client{};
        if (info && GetWindowRect(hwnd, &win) && GetClientRect(hwnd, &client)) {
            const LONG frameW = (win.right - win.left) - (client.right - client.left);
            const LONG frameH = (win.bottom - win.top) - (client.bottom - client.top);
            LONG minW = 0, minH = 0;
            getMinClientSize(hwnd, videoAspect.load(std::memory_order_relaxed), minW, minH);
            info->ptMinTrackSize.x = std::max<LONG>(info->ptMinTrackSize.x, minW + frameW);
            info->ptMinTrackSize.y = std::max<LONG>(info->ptMinTrackSize.y, minH + frameH);
        }
        return res;
    }
    if (msg == WM_ENTERSIZEMOVE) {
        RECT win{};
        if (GetWindowRect(hwnd, &win)) {
            dragMidX = (win.left + win.right) / 2;
            dragMidY = (win.top + win.bottom) / 2;
            inSizeMove = true;
        }
    } else if (msg == WM_EXITSIZEMOVE) {
        inSizeMove = false;
    } else if (msg == WM_SIZING) {
        const double aspect = videoAspect.load(std::memory_order_relaxed);
        if (aspect > 0.0) {
            auto* rc = reinterpret_cast<RECT*>(lParam);
            RECT win{}, client{};
            if (rc && GetWindowRect(hwnd, &win) && GetClientRect(hwnd, &client)) {
                const LONG frameW = (win.right - win.left) - (client.right - client.left);
                const LONG frameH = (win.bottom - win.top) - (client.bottom - client.top);
                LONG minW = 0, minH = 0;
                getMinClientSize(hwnd, aspect, minW, minH);
                const LONG midX = inSizeMove ? dragMidX : (win.left + win.right) / 2;
                const LONG midY = inSizeMove ? dragMidY : (win.top + win.bottom) / 2;
                if (wParam == WMSZ_LEFT || wParam == WMSZ_RIGHT) {
                    const LONG clientW = std::max<LONG>(minW, (rc->right - rc->left) - frameW);
                    const LONG targetW = clientW + frameW;
                    const LONG targetH = static_cast<LONG>(std::lround(clientW / aspect)) + frameH;
                    if (wParam == WMSZ_LEFT) rc->left = rc->right - targetW;
                    else rc->right = rc->left + targetW;
                    rc->top = midY - targetH / 2;
                    rc->bottom = rc->top + targetH;
                    return TRUE;
                }
                if (wParam == WMSZ_TOP || wParam == WMSZ_BOTTOM) {
                    const LONG clientH = std::max<LONG>(minH, (rc->bottom - rc->top) - frameH);
                    const LONG targetH = clientH + frameH;
                    const LONG targetW = static_cast<LONG>(std::lround(clientH * aspect)) + frameW;
                    if (wParam == WMSZ_TOP) rc->top = rc->bottom - targetH;
                    else rc->bottom = rc->top + targetH;
                    rc->left = midX - targetW / 2;
                    rc->right = rc->left + targetW;
                    return TRUE;
                }
                if (wParam == WMSZ_TOPLEFT || wParam == WMSZ_TOPRIGHT ||
                    wParam == WMSZ_BOTTOMLEFT || wParam == WMSZ_BOTTOMRIGHT) {
                    const LONG clientW = std::max<LONG>(minW, (rc->right - rc->left) - frameW);
                    const LONG targetW = clientW + frameW;
                    const LONG targetH = static_cast<LONG>(std::lround(clientW / aspect)) + frameH;
                    if (wParam == WMSZ_TOPLEFT || wParam == WMSZ_BOTTOMLEFT) rc->left = rc->right - targetW;
                    else rc->right = rc->left + targetW;
                    if (wParam == WMSZ_TOPLEFT || wParam == WMSZ_TOPRIGHT) {
                        rc->top = rc->bottom - targetH;
                    } else {
                        rc->bottom = rc->top + targetH;
                    }
                    return TRUE;
                }
            }
        }
    }
    return CallWindowProcW(originalWndProc, hwnd, msg, wParam, lParam);
}

void applyWindowIcon(HWND hwnd) {
    wchar_t iconPath[MAX_PATH]{};
    DWORD length = GetEnvironmentVariableW(L"LUMEX_WINDOW_ICON", iconPath, MAX_PATH);
    if (!length || length >= MAX_PATH) return;
    HICON bigIcon = static_cast<HICON>(LoadImageW(
        nullptr, iconPath, IMAGE_ICON, GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON), LR_LOADFROMFILE));
    HICON smallIcon = static_cast<HICON>(LoadImageW(
        nullptr, iconPath, IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_LOADFROMFILE));
    if (bigIcon) SendMessageW(hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(bigIcon));
    if (smallIcon) SendMessageW(hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(smallIcon));
}

void installWindowHook(HWND hwnd) {
    if (!hwnd || hwnd == hookedWindow || !IsWindow(hwnd)) return;
    applyWindowIcon(hwnd);
    if (hookedWindow && originalWndProc && IsWindow(hookedWindow)) {
        SetWindowLongPtrW(hookedWindow, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(originalWndProc));
    }
    auto* prev = reinterpret_cast<WNDPROC>(
        SetWindowLongPtrW(hwnd, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(&aspectWndProc)));
    if (prev && prev != &aspectWndProc) {
        hookedWindow = hwnd;
        originalWndProc = prev;
    }
}

bool readExact(void* data, DWORD size) {
    auto* out = static_cast<char*>(data);
    while (size) {
        DWORD received = 0;
        if (!ReadFile(pipe, out, size, &received, nullptr) || !received) return false;
        out += received;
        size -= received;
    }
    return true;
}

int64_t request(const Request& message, char* output = nullptr) {
    AcquireSRWLockExclusive(&transportLock);
    int64_t result = -1;
    DWORD written = 0;
    if (pipe != INVALID_HANDLE_VALUE) {
        const bool valid = WriteFile(pipe, &message, sizeof(message), &written, nullptr) &&
            written == sizeof(message) && readExact(&result, sizeof(result)) &&
            (!output || (result <= message.length &&
                (result <= 0 || readExact(output, static_cast<DWORD>(result)))));
        if (!valid) {
            CloseHandle(pipe);
            pipe = INVALID_HANDLE_VALUE;
            result = -1;
        }
    }
    ReleaseSRWLockExclusive(&transportLock);
    return result;
}

int64_t readStream(void* cookie, char* buffer, uint64_t size) {
    auto& stream = *static_cast<Stream*>(cookie);
    if (!size) return 0;
    int64_t result = request({stream.source, static_cast<DWORD>(std::min<uint64_t>(size, maxRead)),
        static_cast<uint64_t>(stream.position)}, buffer);
    if (result > 0) stream.position += result;
    return result;
}

int64_t seekStream(void* cookie, int64_t offset) {
    auto& stream = *static_cast<Stream*>(cookie);
    if (offset < 0 || offset > stream.size) return -1;
    stream.position = offset;
    return offset;
}

int64_t sizeStream(void* cookie) { return static_cast<Stream*>(cookie)->size; }
void closeStream(void* cookie) { delete static_cast<Stream*>(cookie); }

int openStream(void*, char* uri, StreamCallbacks* callbacks) {
    constexpr char prefix[] = "lumex://";
    if (std::strncmp(uri, prefix, sizeof(prefix) - 1) != 0) return loadingFailed;
    const char* number = uri + sizeof(prefix) - 1;
    if (*number < '1' || *number > '9') return loadingFailed;
    char* end = nullptr;
    const uint64_t id = std::strtoull(number, &end, 10);
    if (*end || id > UINT32_MAX) return loadingFailed;
    const auto source = static_cast<uint32_t>(id);
    const int64_t size = request({source, 0, 0});
    if (size <= 0) return loadingFailed;
    auto* stream = new (std::nothrow) Stream{source, size};
    if (!stream) return loadingFailed;
    *callbacks = {stream, readStream, seekStream, sizeStream, closeStream};
    return 0;
}

template<typename Function>
Function findApi(const char* name) {
    auto address = GetProcAddress(GetModuleHandleW(nullptr), name);
    if (!address) {
        if (const auto libmpv = GetModuleHandleW(L"libmpv-2.dll"))
            address = GetProcAddress(libmpv, name);
    }
    static_assert(sizeof(address) == sizeof(Function));
    Function function;
    std::memcpy(&function, &address, sizeof(function));
    return function;
}
}

extern "C" __declspec(dllexport) int mpv_open_cplugin(MpvHandle* mpv) {
    // Group mpv's playback window under Lumex's Windows taskbar button.
    SetCurrentProcessExplicitAppUserModelID(L"com.lukasdahlgren.lumex");
    wchar_t handleText[24]{};
    DWORD length = GetEnvironmentVariableW(L"LUMEX_MEDIA_PIPE_HANDLE", handleText, 24);
    if (!length || length >= 24) return -1;
    HANDLE endpoint = reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(std::wcstoull(handleText, nullptr, 10)));
    if (GetFileType(endpoint) != FILE_TYPE_PIPE) return -1;
    const auto addStream = findApi<AddStream>("mpv_stream_cb_add_ro");
    const auto wait = findApi<WaitEvent>("mpv_wait_event");
    // The native helper owns its window and does not use the external mpv hook.
    const bool nativePlayer = GetModuleHandleW(L"libmpv-2.dll") != nullptr;
    const auto observe = nativePlayer ? nullptr : findApi<ObserveProperty>("mpv_observe_property");
    const auto setProperty = GetEnvironmentVariableW(L"LUMEX_GPU_OVERLAY", nullptr, 0)
        ? findApi<SetProperty>("mpv_set_property") : nullptr;
    HMODULE pin = nullptr;
    if (!addStream || !wait || !GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
            reinterpret_cast<LPCWSTR>(&pipe), &pin)) return -1;
    pipe = endpoint;
    if (addStream(mpv, "lumex", nullptr, openStream) < 0 || request({0, 0, 0}) != 0) return -1;
    if (observe) {
        observe(mpv, windowIdReply, "window-id", formatInt64);
        observe(mpv, aspectReply, "video-params/aspect", formatDouble);
    }
    HWND playerWindow = nullptr;
    ULONGLONG nextBoundsSample = 0;
    char publishedBounds[64]{};
    for (;;) {
        const Event* event = wait(mpv, setProperty && playerWindow ? 0.033 : -1.0);
        if (!event || event->id == shutdownEvent) break;
        if (event->id == propertyChangeEvent && event->data) {
            const auto* prop = static_cast<const EventProperty*>(event->data);
            if (event->replyUserdata == windowIdReply && prop->format == formatInt64 && prop->data) {
                const auto wid = *static_cast<const int64_t*>(prop->data);
                playerWindow = wid > 0 ? reinterpret_cast<HWND>(static_cast<INT_PTR>(wid)) : nullptr;
                if (playerWindow) installWindowHook(playerWindow);
            } else if (event->replyUserdata == windowIdReply) {
                playerWindow = nullptr;
            } else if (event->replyUserdata == aspectReply && prop->format == formatDouble && prop->data) {
                videoAspect.store(*static_cast<const double*>(prop->data), std::memory_order_relaxed);
            }
        }
        const auto now = GetTickCount64();
        if (setProperty && (!playerWindow || now >= nextBoundsSample)) {
            nextBoundsSample = now + 33;
            // Sample physical client bounds and foreground state together, including while paused.
            char bounds[64]{};
            RECT client{};
            POINT origin{};
            if (playerWindow && IsWindowVisible(playerWindow) && !IsIconic(playerWindow)
                    && GetClientRect(playerWindow, &client) && ClientToScreen(playerWindow, &origin)) {
                std::snprintf(bounds, sizeof(bounds), "%ld,%ld,%ld,%ld,%d",
                    origin.x, origin.y, client.right, client.bottom, GetForegroundWindow() == playerWindow);
            }
            if (std::strcmp(bounds, publishedBounds) != 0) {
                char* value = bounds;
                if (setProperty(mpv, "user-data/lumex-client-window", formatString, &value) >= 0) {
                    std::memcpy(publishedBounds, bounds, sizeof(bounds));
                }
            }
        }
    }
    return 0;
}
