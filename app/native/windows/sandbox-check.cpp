#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <sddl.h>
#include <userenv.h>
#include <dwrite.h>
#include <mmdeviceapi.h>
#include <audioclient.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <string>
#include <vector>

namespace {
bool fileDenied(const wchar_t* path, DWORD access, DWORD disposition) {
    HANDLE file = CreateFileW(path, access, FILE_SHARE_READ, nullptr, disposition,
        FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_ACCESS_DENIED;
    CloseHandle(file);
    return false;
}

bool fileReadable(const wchar_t* path) {
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    CloseHandle(file);
    return true;
}

bool spawnDenied(const wchar_t* path) {
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(path, nullptr, nullptr, nullptr, FALSE, CREATE_SUSPENDED,
            nullptr, nullptr, &startup, &process)) {
        const DWORD error = GetLastError();
        if (error != ERROR_ACCESS_DENIED) fwprintf(stderr, L"Child launch %ls: %lu\n", path, error);
        return error == ERROR_ACCESS_DENIED || error == ERROR_NOT_ENOUGH_QUOTA ||
            error == ERROR_CHILD_PROCESS_BLOCKED;
    }
    TerminateProcess(process.hProcess, 1);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    return false;
}

bool networkDenied(const wchar_t* host, unsigned short port, bool allowFilteredTimeout = false) {
    SOCKET socketHandle = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (socketHandle == INVALID_SOCKET) return WSAGetLastError() == WSAEACCES;
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_port = htons(port);
    InetPtonW(AF_INET, host, &address.sin_addr);
    u_long nonBlocking = 1;
    if (ioctlsocket(socketHandle, FIONBIO, &nonBlocking) != 0) {
        closesocket(socketHandle);
        return false;
    }
    int result = connect(socketHandle, reinterpret_cast<sockaddr*>(&address), sizeof(address));
    int error = WSAGetLastError();
    if (result == SOCKET_ERROR && error == WSAEWOULDBLOCK) {
        fd_set failed, writable;
        FD_ZERO(&failed);
        FD_ZERO(&writable);
        FD_SET(socketHandle, &failed);
        FD_SET(socketHandle, &writable);
        timeval timeout{2, 0};
        if (select(0, nullptr, &writable, &failed, &timeout) > 0) {
            int size = sizeof(error);
            if (getsockopt(socketHandle, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&error), &size))
                error = WSAGetLastError();
        }
    }
    closesocket(socketHandle);
    const bool denied = result == SOCKET_ERROR &&
        (error == WSAEACCES || (allowFilteredTimeout && error == WSAEWOULDBLOCK));
    if (!denied) fprintf(stderr, "TCP result: %d / %d\n", result, error);
    return denied;
}

using DeriveCapabilitySidsFromNameFn = BOOL (WINAPI*)(
    LPCWSTR, PSID**, DWORD*, PSID**, DWORD*);

bool inAppContainerWithCapabilities(std::initializer_list<const wchar_t*> expectedNames) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
    DWORD isContainer = 0, size = 0;
    const bool containerOk =
        GetTokenInformation(token, TokenIsAppContainer, &isContainer, sizeof(isContainer), &size) && isContainer;
    if (!containerOk) {
        CloseHandle(token);
        return false;
    }
    DWORD capSize = 0;
    GetTokenInformation(token, TokenCapabilities, nullptr, 0, &capSize);
    std::vector<BYTE> capBuf(capSize);
    const bool capsOk = capSize > 0 &&
        GetTokenInformation(token, TokenCapabilities, capBuf.data(), capSize, &capSize);
    CloseHandle(token);
    if (!capsOk) return false;
    const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(capBuf.data());
    if (expectedNames.size() == 0) return groups->GroupCount == 0;

    const HMODULE kernelbase = GetModuleHandleW(L"kernelbase.dll");
    const auto address = kernelbase ? GetProcAddress(kernelbase, "DeriveCapabilitySidsFromName") : nullptr;
    if (!address) return false;
    DeriveCapabilitySidsFromNameFn derive = nullptr;
    std::memcpy(&derive, &address, sizeof(derive));

    std::vector<PSID> expectedSids;
    bool derivedOk = true;
    for (const wchar_t* name : expectedNames) {
        PSID* groupSids = nullptr;
        DWORD groupCount = 0;
        PSID* capSids = nullptr;
        DWORD capCount = 0;
        if (!derive(name, &groupSids, &groupCount, &capSids, &capCount) || capCount == 0) {
            derivedOk = false;
            break;
        }
        for (DWORD i = 0; i < groupCount; ++i) LocalFree(groupSids[i]);
        LocalFree(groupSids);
        for (DWORD i = 0; i < capCount; ++i) expectedSids.push_back(capSids[i]);
        LocalFree(capSids);
    }
    bool match = derivedOk && groups->GroupCount == expectedSids.size();
    if (match) {
        for (PSID expected : expectedSids) {
            bool found = false;
            for (DWORD i = 0; i < groups->GroupCount; ++i) {
                if (EqualSid(expected, groups->Groups[i].Sid)) {
                    found = true;
                    break;
                }
            }
            if (!found) {
                match = false;
                break;
            }
        }
    }
    for (PSID sid : expectedSids) LocalFree(sid);
    return match;
}

bool regKeyReadable(const wchar_t* subkey) {
    HKEY key = nullptr;
    const LSTATUS status = RegOpenKeyExW(HKEY_LOCAL_MACHINE, subkey, 0, KEY_READ, &key);
    if (status != ERROR_SUCCESS) {
        fwprintf(stderr, L"RegOpen %ls: %ld\n", subkey, status);
        return false;
    }
    RegCloseKey(key);
    return true;
}

bool lpacWasapiReady() {
    static const CLSID kMMDeviceEnumerator = {0xBCDE0395, 0xE52F, 0x467C, {0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}};
    static const IID kIMMDeviceEnumerator = {0xA95664D2, 0x9614, 0x4F35, {0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}};
    static const IID kIAudioClient = {0x1CB9AD4C, 0xDBFA, 0x4c32, {0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2}};
    static const IID kIAudioRenderClient = {0xF294ACFC, 0x3146, 0x4483, {0xA7, 0xBF, 0xAD, 0xDC, 0xA7, 0xC2, 0x60, 0xE2}};
    using CoInitExFn = HRESULT (WINAPI*)(LPVOID, DWORD);
    using CoCreateFn = HRESULT (WINAPI*)(REFCLSID, LPUNKNOWN, DWORD, REFIID, LPVOID*);
    using CoFreeFn = void (WINAPI*)(LPVOID);
    using CoUninitFn = void (WINAPI*)();

    const HMODULE combase = LoadLibraryW(L"combase.dll");
    if (!combase) return false;
    auto resolve = [&](auto& fn, const char* name) {
        const auto addr = GetProcAddress(combase, name);
        if (!addr) return false;
        std::memcpy(&fn, &addr, sizeof(fn));
        return true;
    };
    CoInitExFn coInit = nullptr;
    CoCreateFn coCreate = nullptr;
    CoFreeFn coFree = nullptr;
    CoUninitFn coUninit = nullptr;
    if (!resolve(coInit, "CoInitializeEx") || !resolve(coCreate, "CoCreateInstance") ||
        !resolve(coFree, "CoTaskMemFree") || !resolve(coUninit, "CoUninitialize")) {
        FreeLibrary(combase);
        return false;
    }
    const HRESULT initHr = coInit(nullptr, COINIT_MULTITHREADED);
    if (FAILED(initHr)) {
        fprintf(stderr, "CoInitializeEx: 0x%08lx\n", static_cast<unsigned long>(initHr));
        FreeLibrary(combase);
        return false;
    }
    bool ok = false;
    IMMDeviceEnumerator* enumerator = nullptr;
    HRESULT hr = coCreate(kMMDeviceEnumerator, nullptr, CLSCTX_ALL, kIMMDeviceEnumerator,
        reinterpret_cast<void**>(&enumerator));
    if (SUCCEEDED(hr) && enumerator) {
        IMMDevice* endpoint = nullptr;
        hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &endpoint);
        if (hr == HRESULT_FROM_WIN32(ERROR_NOT_FOUND)) {
            // Headless runners without an audio device still exercised COM + MMDevices.
            ok = true;
        } else if (SUCCEEDED(hr) && endpoint) {
            IAudioClient* client = nullptr;
            hr = endpoint->Activate(kIAudioClient, CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&client));
            if (SUCCEEDED(hr) && client) {
                WAVEFORMATEX* format = nullptr;
                hr = client->GetMixFormat(&format);
                if (SUCCEEDED(hr) && format) {
                    hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1000000, 0, format, nullptr);
                    if (SUCCEEDED(hr)) {
                        IAudioRenderClient* render = nullptr;
                        hr = client->GetService(kIAudioRenderClient, reinterpret_cast<void**>(&render));
                        if (SUCCEEDED(hr) && render) {
                            ok = true;
                            render->Release();
                        }
                    }
                    coFree(format);
                }
                client->Release();
            }
            endpoint->Release();
        }
        enumerator->Release();
    }
    if (!ok) fprintf(stderr, "WASAPI LPAC check failed: 0x%08lx\n", static_cast<unsigned long>(hr));
    coUninit();
    FreeLibrary(combase);
    return ok;
}

bool lpacDirectWriteAndFontsReady(const std::wstring& stagedDirectory) {
    using DWriteCreateFn = HRESULT (WINAPI*)(DWRITE_FACTORY_TYPE, REFIID, IUnknown**);
    const HMODULE dwriteLib = LoadLibraryW(L"dwrite.dll");
    if (!dwriteLib) return false;
    const auto addr = GetProcAddress(dwriteLib, "DWriteCreateFactory");
    if (!addr) {
        FreeLibrary(dwriteLib);
        return false;
    }
    DWriteCreateFn createFactory = nullptr;
    std::memcpy(&createFactory, &addr, sizeof(createFactory));
    IDWriteFactory* factory = nullptr;
    HRESULT hr = createFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
        reinterpret_cast<IUnknown**>(&factory));
    bool ok = false;
    if (SUCCEEDED(hr) && factory) {
        IDWriteFontCollection* collection = nullptr;
        hr = factory->GetSystemFontCollection(&collection, FALSE);
        if (SUCCEEDED(hr) && collection && collection->GetFontFamilyCount() > 0) {
            UINT32 index = 0;
            BOOL exists = FALSE;
            if (SUCCEEDED(collection->FindFamilyName(L"Segoe UI", &index, &exists)) && exists) {
                IDWriteFontFamily* family = nullptr;
                if (SUCCEEDED(collection->GetFontFamily(index, &family)) && family) {
                    IDWriteFont* font = nullptr;
                    if (SUCCEEDED(family->GetFirstMatchingFont(DWRITE_FONT_WEIGHT_REGULAR,
                            DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, &font)) && font) {
                        IDWriteFontFace* face = nullptr;
                        if (SUCCEEDED(font->CreateFontFace(&face)) && face) {
                            ok = true;
                            face->Release();
                        }
                        font->Release();
                    }
                    family->Release();
                }
            }
        }
        if (collection) collection->Release();
        factory->Release();
    }
    FreeLibrary(dwriteLib);
    if (!ok) fprintf(stderr, "DirectWrite LPAC check failed: 0x%08lx\n", static_cast<unsigned long>(hr));
    const std::wstring bundledFont = stagedDirectory + L"\\fonts\\Inter.ttf";
    const std::wstring blockedFont = stagedDirectory + L"\\fonts\\blocked.txt";
    return ok && fileReadable(L"C:\\Windows\\Fonts\\segoeui.ttf") &&
        fileReadable(bundledFont.c_str()) &&
        fileDenied(bundledFont.c_str(), GENERIC_WRITE, OPEN_EXISTING) &&
        fileDenied(blockedFont.c_str(), GENERIC_WRITE, CREATE_NEW);
}

bool playerPipesInherited(const wchar_t* ipcArg) {
    const std::wstring prefix = L"--input-ipc-client=handle://";
    const std::wstring arg(ipcArg);
    if (arg.compare(0, prefix.size(), prefix) != 0) return false;
    const HANDLE ipcHandle = reinterpret_cast<HANDLE>(static_cast<uintptr_t>(wcstoull(arg.c_str() + prefix.size(), nullptr, 10)));
    wchar_t mediaEnv[64]{};
    if (!GetEnvironmentVariableW(L"LUMEX_MEDIA_PIPE_HANDLE", mediaEnv, 64)) return false;
    const HANDLE mediaHandle = reinterpret_cast<HANDLE>(static_cast<uintptr_t>(wcstoull(mediaEnv, nullptr, 10)));
    return GetFileType(ipcHandle) == FILE_TYPE_PIPE && GetFileType(mediaHandle) == FILE_TYPE_PIPE;
}

template <typename Policy>
bool mitigation(PROCESS_MITIGATION_POLICY type, Policy& policy) {
    return GetProcessMitigationPolicy(GetCurrentProcess(), type, &policy, sizeof(policy));
}

bool userCetAvailable() {
    using IsUserCetAvailableFn = BOOL (WINAPI*)(DWORD);
    const HMODULE kernel32 = GetModuleHandleW(L"kernel32.dll");
    const auto addr = kernel32 ? GetProcAddress(kernel32, "IsUserCetAvailableInEnvironment") : nullptr;
    if (!addr) return false;
    IsUserCetAvailableFn fn = nullptr;
    std::memcpy(&fn, &addr, sizeof(fn));
    return fn(USER_CET_ENVIRONMENT_WIN32_PROCESS) != FALSE;
}

// Every worker: no child processes, no extension points, no Low-labeled or remote images,
// full ASLR, Control Flow Guard, and CET shadow stacks (when supported by hardware).
// Strict non-GUI workers (probe/remux/decoder/muxer) also enforce ACG, win32k syscall
// lockdown, strict CFG, and strict CET shadow stacks (blocking non-CET binaries).
// Mitigation sets the launcher applies: compatibility (player, raw GPU encoder), the NVDEC worker
// (ACG and strict CET mode, but non-strict CFG, no non-CET blocking and no win32k lockdown for the
// NVIDIA driver), and strict.
enum class Mitigations { compatible, nvdec, strict };

// Whether this process can load the NVIDIA CUDA driver. Only the --nvdec worker may.
bool cudaDriverLoads() {
    const HMODULE cuda = LoadLibraryExW(L"nvcuda.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (cuda) FreeLibrary(cuda);
    return cuda != nullptr;
}

bool cudaDriverInstalled() {
    wchar_t systemDir[MAX_PATH]{};
    if (!GetSystemDirectoryW(systemDir, MAX_PATH)) return false;
    return GetFileAttributesW((std::wstring(systemDir) + L"\\nvcuda.dll").c_str()) != INVALID_FILE_ATTRIBUTES;
}

// GPU workers need win32k, so they must not share the user's desktop. user32 and gdi32 are loaded
// at run time: strict workers run this program too and cannot load them.
bool userDesktopIsolated() {
    const HMODULE user32 = LoadLibraryExW(L"user32.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    const DWORD userError = user32 ? ERROR_SUCCESS : GetLastError();
    const HMODULE gdi32 = LoadLibraryExW(L"gdi32.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!user32 || !gdi32) {
        fprintf(stderr, "Desktop isolation: cannot load user32 (%lu) or gdi32 (%lu)\n", userError, gdi32 ? ERROR_SUCCESS : GetLastError());
        return false;
    }
    const auto resolve = [](HMODULE library, auto& fn, const char* name) {
        const auto address = GetProcAddress(library, name);
        if (address) std::memcpy(&fn, &address, sizeof(fn));
        return address != nullptr;
    };
    decltype(&GetProcessWindowStation) getStation = nullptr;
    decltype(&GetUserObjectInformationW) getInformation = nullptr;
    decltype(&OpenWindowStationW) openStation = nullptr;
    decltype(&OpenDesktopW) openDesktop = nullptr;
    decltype(&OpenInputDesktop) openInput = nullptr;
    decltype(&GetDC) getDc = nullptr;
    decltype(&CreateCompatibleDC) createDc = nullptr;
    decltype(&CreateCompatibleBitmap) createBitmap = nullptr;
    decltype(&SelectObject) selectObject = nullptr;
    decltype(&BitBlt) bitBlt = nullptr;
    if (!resolve(user32, getStation, "GetProcessWindowStation") ||
        !resolve(user32, getInformation, "GetUserObjectInformationW") ||
        !resolve(user32, openStation, "OpenWindowStationW") || !resolve(user32, openDesktop, "OpenDesktopW") ||
        !resolve(user32, openInput, "OpenInputDesktop") || !resolve(user32, getDc, "GetDC") ||
        !resolve(gdi32, createDc, "CreateCompatibleDC") || !resolve(gdi32, createBitmap, "CreateCompatibleBitmap") ||
        !resolve(gdi32, selectObject, "SelectObject") || !resolve(gdi32, bitBlt, "BitBlt")) return false;
    USEROBJECTFLAGS flags{};
    DWORD needed = 0;
    const bool hidden = getInformation(getStation(), UOI_FLAGS, &flags, sizeof(flags), &needed) &&
        !(flags.dwFlags & WSF_VISIBLE);
    // No way back to the user's desktop.
    const bool trapped = !openStation(L"WinSta0", FALSE, WINSTA_READATTRIBUTES) &&
        !openDesktop(L"Default", 0, FALSE, DESKTOP_READOBJECTS) && !openInput(0, FALSE, DESKTOP_READOBJECTS);
    // Copying one screen pixel must fail; the pixel itself is never looked at.
    const HDC screen = getDc(nullptr);
    const HDC memory = screen ? createDc(screen) : nullptr;
    const HBITMAP pixel = screen ? createBitmap(screen, 1, 1) : nullptr;
    if (memory && pixel) selectObject(memory, pixel);
    const bool unreadable = !(memory && pixel && bitBlt(memory, 0, 0, 1, 1, screen, 0, 0, SRCCOPY));
    if (!hidden || !trapped || !unreadable)
        fprintf(stderr, "Desktop isolation: hidden=%u trapped=%u unreadable=%u\n", hidden, trapped, unreadable);
    return hidden && trapped && unreadable;
}

bool mitigationsApplied(Mitigations level) {
    const bool strictNoGui = level == Mitigations::strict;
    PROCESS_MITIGATION_CHILD_PROCESS_POLICY child{};
    PROCESS_MITIGATION_EXTENSION_POINT_DISABLE_POLICY extensions{};
    PROCESS_MITIGATION_IMAGE_LOAD_POLICY images{};
    PROCESS_MITIGATION_ASLR_POLICY aslr{};
    PROCESS_MITIGATION_CONTROL_FLOW_GUARD_POLICY cfg{};
    PROCESS_MITIGATION_USER_SHADOW_STACK_POLICY cet{};
    if (!mitigation(ProcessChildProcessPolicy, child) || !mitigation(ProcessExtensionPointDisablePolicy, extensions) ||
        !mitigation(ProcessImageLoadPolicy, images) || !mitigation(ProcessASLRPolicy, aslr) ||
        !mitigation(ProcessControlFlowGuardPolicy, cfg) || !mitigation(ProcessUserShadowStackPolicy, cet)) {
        fprintf(stderr, "Mitigation query: %lu\n", GetLastError());
        return false;
    }
    const bool cetHardware = userCetAvailable();
    // Heap termination cannot be queried; a process start with it set is the only signal.
    bool passed = child.NoChildProcessCreation && extensions.DisableExtensionPoints &&
        images.NoLowMandatoryLabelImages && images.NoRemoteImages && images.PreferSystem32Images &&
        aslr.EnableForceRelocateImages && aslr.EnableBottomUpRandomization && aslr.EnableHighEntropy &&
        cfg.EnableControlFlowGuard && (!cetHardware || cet.EnableUserShadowStack);
    if (strictNoGui) {
        PROCESS_MITIGATION_DYNAMIC_CODE_POLICY dynamicCode{};
        PROCESS_MITIGATION_SYSTEM_CALL_DISABLE_POLICY syscalls{};
        if (!mitigation(ProcessDynamicCodePolicy, dynamicCode) ||
            !mitigation(ProcessSystemCallDisablePolicy, syscalls)) {
            fprintf(stderr, "Strict mitigation query: %lu\n", GetLastError());
            return false;
        }
        // Confirm ACG actually blocks RWX allocation in addition to reporting the policy bit.
        void* rwx = VirtualAlloc(nullptr, 4096, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE);
        const bool rwxBlocked = !rwx && GetLastError() == ERROR_DYNAMIC_CODE_BLOCKED;
        if (rwx) VirtualFree(rwx, 0, MEM_RELEASE);
        const bool cetStrictOk = !cetHardware ||
            (cet.EnableUserShadowStackStrictMode && cet.BlockNonCetBinaries);
        passed = passed && dynamicCode.ProhibitDynamicCode && syscalls.DisallowWin32kSystemCalls &&
            rwxBlocked && cfg.StrictMode && cetStrictOk;
        if (!passed) {
            fprintf(stderr, "Strict mitigations: acg=%u win32k=%u rwxBlocked=%u cfgStrict=%u cetHw=%u cetEn=%u cetStrict=%u cetBlock=%u\n",
                dynamicCode.ProhibitDynamicCode, syscalls.DisallowWin32kSystemCalls, rwxBlocked,
                cfg.StrictMode, cetHardware, cet.EnableUserShadowStack, cet.EnableUserShadowStackStrictMode,
                cet.BlockNonCetBinaries);
        }
    }
    if (level == Mitigations::nvdec) {
        PROCESS_MITIGATION_DYNAMIC_CODE_POLICY dynamicCode{};
        if (!mitigation(ProcessDynamicCodePolicy, dynamicCode)) return false;
        void* rwx = VirtualAlloc(nullptr, 4096, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE);
        const bool rwxBlocked = !rwx && GetLastError() == ERROR_DYNAMIC_CODE_BLOCKED;
        if (rwx) VirtualFree(rwx, 0, MEM_RELEASE);
        passed = passed && dynamicCode.ProhibitDynamicCode && rwxBlocked &&
            (!cetHardware || cet.EnableUserShadowStackStrictMode);
        if (!passed) fprintf(stderr, "NVDEC mitigations: acg=%u rwxBlocked=%u cetHw=%u cetStrict=%u\n",
            dynamicCode.ProhibitDynamicCode, rwxBlocked, cetHardware, cet.EnableUserShadowStackStrictMode);
    }
    if (!passed) fprintf(stderr, "Mitigations: child=%u ext=%u lowimg=%u relocate=%u bottomup=%u highentropy=%u cfg=%u cetHw=%u cetEn=%u\n",
        child.NoChildProcessCreation, extensions.DisableExtensionPoints, images.NoLowMandatoryLabelImages,
        aslr.EnableForceRelocateImages, aslr.EnableBottomUpRandomization, aslr.EnableHighEntropy,
        cfg.EnableControlFlowGuard, cetHardware, cet.EnableUserShadowStack);
    return passed;
}

bool profileIsPerLaunch() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
    DWORD size = 0;
    GetTokenInformation(token, TokenAppContainerSid, nullptr, 0, &size);
    std::string buffer(size, '\0');
    wchar_t* sid = nullptr;
    const bool ok = size && GetTokenInformation(token, TokenAppContainerSid, buffer.data(), size, &size) &&
        ConvertSidToStringSidW(reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(buffer.data())->TokenAppContainer, &sid);
    CloseHandle(token);
    if (!ok) return false;
    // The SID is derived from the profile name; the fixed v1 names must no longer be used.
    bool fresh = true;
    for (const wchar_t* legacy : {L"Lumex.MediaProbe.v1", L"Lumex.MediaPlayer.v1", L"Lumex.MediaRemux.v1",
                                  L"Lumex.RawVideoEncoder.v1"}) {
        PSID legacySid = nullptr;
        if (SUCCEEDED(DeriveAppContainerSidFromAppContainerName(legacy, &legacySid))) {
            wchar_t* legacyText = nullptr;
            if (ConvertSidToStringSidW(legacySid, &legacyText)) {
                fresh = fresh && wcscmp(sid, legacyText) != 0;
                LocalFree(legacyText);
            }
            FreeSid(legacySid);
        }
    }
    // Print the SID so the test can confirm each launch differs and is removed afterwards.
    fwprintf(stderr, L"container: %ls\n", sid);
    LocalFree(sid);
    return fresh;
}
}

int wmain(int argc, wchar_t** argv) {
    const bool player = argc == 8 && std::wstring(argv[1]).find(L"--input-ipc-client=") == 0;
    const bool gpuEncoder = argc == 7 && std::wstring(argv[1]) == L"read-only-temp-gpu";
    const bool nvdec = argc == 7 && std::wstring(argv[1]) == L"read-only-temp-nvdec";
    const bool remux = gpuEncoder || nvdec || (argc == 7 && std::wstring(argv[1]) == L"read-only-temp");
    const int first = player ? 3 : remux ? 2 : 1;
    if (argc != first + 5) return 1;
    wchar_t systemDir[MAX_PATH]{};
    if (!GetSystemDirectoryW(systemDir, MAX_PATH)) return 1;
    const std::wstring system = systemDir;
    wchar_t temporary[32768]{};
    wchar_t executable[32768]{};
    const bool paths = GetEnvironmentVariableW(L"TEMP", temporary, 32768) &&
        GetModuleFileNameW(nullptr, executable, 32768);
    const std::wstring scratch = std::wstring(temporary) + L"\\write-test.txt";
    HANDLE scratchFile = paths ? CreateFileW(scratch.c_str(), GENERIC_WRITE, 0, nullptr,
        CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr) : INVALID_HANDLE_VALUE;
    const bool temporaryWritable = scratchFile != INVALID_HANDLE_VALUE;
    const DWORD scratchError = temporaryWritable ? ERROR_SUCCESS : GetLastError();
    const bool temporaryPolicy = paths && (remux ? scratchError == ERROR_ACCESS_DENIED : temporaryWritable);
    if (!temporaryPolicy) fwprintf(stderr, L"Temporary write %ls: %lu\n", scratch.c_str(), scratchError);
    if (temporaryWritable) CloseHandle(scratchFile);
    const std::wstring stagedDirectory = std::wstring(executable).substr(0,
        std::wstring(executable).find_last_of(L'\\'));
    BOOL inJob = FALSE;
    constexpr SIZE_T MiB = 1024 * 1024;
    const SIZE_T expectedMemory = (player ? 4096 : remux ? 2048 : 768) * MiB;
    const DWORD expectedCpu = player ? 7500 : remux ? 5000 : 2500;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    const DWORD memoryFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY;
    const bool limitsRead = QueryInformationJobObject(nullptr, JobObjectExtendedLimitInformation,
        &limits, sizeof(limits), nullptr);
    const bool memoryLimited = limitsRead && (limits.BasicLimitInformation.LimitFlags & memoryFlags) == memoryFlags &&
        limits.ProcessMemoryLimit == expectedMemory && limits.JobMemoryLimit == expectedMemory;
    const bool crashesTerminate = limitsRead &&
        (limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION);
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu{};
    const DWORD cpuFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
    const bool cpuLimited = QueryInformationJobObject(nullptr, JobObjectCpuRateControlInformation,
        &cpu, sizeof(cpu), nullptr) && (cpu.ControlFlags & cpuFlags) == cpuFlags && cpu.CpuRate == expectedCpu;
    WSADATA winsock{};
    const int startupError = WSAStartup(MAKEWORD(2, 2), &winsock);
    // LPAC can deny access to the Winsock provider before a socket can be opened.
    const bool networkUnavailable = startupError == WSASYSCALLFAILURE || startupError == WSAEACCES;
    const bool appPackagesPolicy = fileDenied(argv[first + 4], GENERIC_READ, OPEN_EXISTING);
    struct Check { const char* name; bool passed; };
    std::vector<Check> checks = {
        {player ? "AppContainer LPAC player capabilities"
                : gpuEncoder ? "AppContainer LPAC GPU encoder capability"
                : nvdec ? "AppContainer LPAC NVDEC capability"
                        : "AppContainer without capabilities",
            player ? inAppContainerWithCapabilities({L"lpacCom", L"lpacMedia", L"registryRead"})
                   : gpuEncoder || nvdec ? inAppContainerWithCapabilities({L"registryRead"})
                                         : inAppContainerWithCapabilities({})},
        {"ALL APPLICATION PACKAGES policy", appPackagesPolicy},
        {"job", IsProcessInJob(GetCurrentProcess(), nullptr, &inJob) && inJob},
        {"job memory limit", memoryLimited},
        {"job CPU limit", cpuLimited},
        {"crash termination", crashesTerminate},
        {"process mitigations", mitigationsApplied(player || gpuEncoder ? Mitigations::compatible
            : nvdec ? Mitigations::nvdec : Mitigations::strict)},
        {"per-launch AppContainer", profileIsPerLaunch()},
        {"temporary write policy", temporaryPolicy},
        {"staged executable write", paths && fileDenied(executable, GENERIC_WRITE, OPEN_EXISTING)},
        {"workspace write", paths && fileDenied((stagedDirectory + L"\\blocked.txt").c_str(), GENERIC_WRITE, CREATE_NEW)},
        {"user profile read", fileDenied(argv[first], GENERIC_READ, OPEN_EXISTING)},
        {"rclone config read", fileDenied(argv[first + 1], GENERIC_READ, OPEN_EXISTING)},
        {"outside write", fileDenied(argv[first + 2], GENERIC_WRITE, CREATE_NEW)},
        {"cmd child", spawnDenied((system + L"\\cmd.exe").c_str())},
        {"PowerShell child", spawnDenied((system + L"\\WindowsPowerShell\\v1.0\\powershell.exe").c_str())},
        {"loopback TCP", networkUnavailable || (!startupError &&
            networkDenied(L"127.0.0.1", static_cast<unsigned short>(wcstoul(argv[first + 3], nullptr, 10)), true))},
        {"outbound TCP", networkUnavailable || (!startupError && networkDenied(L"1.1.1.1", 443))},
    };
    // Strict workers must not load the CUDA driver at all; the NVDEC worker must, when it is installed.
    if (!player && !gpuEncoder) {
        checks.push_back(nvdec ? Check{"CUDA driver load", !cudaDriverInstalled() || cudaDriverLoads()}
                               : Check{"CUDA driver blocked", !cudaDriverLoads()});
    }
    if (gpuEncoder || nvdec) checks.push_back({"user desktop isolation", userDesktopIsolated()});
    if (player) {
        checks.push_back({"LPAC media/display registry",
            regKeyReadable(L"SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}") &&
            regKeyReadable(L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts") &&
            regKeyReadable(L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices")});
        checks.push_back({"LPAC WASAPI audio", lpacWasapiReady()});
        checks.push_back({"LPAC DirectWrite and fonts", paths && lpacDirectWriteAndFontsReady(stagedDirectory)});
        checks.push_back({"LPAC inherited player pipes", playerPipesInherited(argv[1])});
    }
    bool passed = true;
    for (const auto& check : checks) {
        fprintf(player ? stderr : stdout, "%s: %s\n", check.name, check.passed ? "PASS" : "FAIL");
        passed = passed && check.passed;
    }
    if (!startupError) WSACleanup();
    return passed ? 0 : 1;
}
