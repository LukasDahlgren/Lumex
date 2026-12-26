#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shobjidl.h>

#include <algorithm>
#include <cstdint>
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
using AddStream = int (*)(MpvHandle*, const char*, void*, int (*)(void*, char*, StreamCallbacks*));
using WaitEvent = Event* (*)(MpvHandle*, double);
constexpr int shutdownEvent = 1;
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
    HMODULE pin = nullptr;
    if (!addStream || !wait || !GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
            reinterpret_cast<LPCWSTR>(&pipe), &pin)) return -1;
    pipe = endpoint;
    if (addStream(mpv, "lumex", nullptr, openStream) < 0 || request({0, 0, 0}) != 0) return -1;
    for (;;) {
        const Event* event = wait(mpv, -1.0);
        if (!event || event->id == shutdownEvent) break;
    }
    return 0;
}
