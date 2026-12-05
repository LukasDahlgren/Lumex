#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <sddl.h>
#include <userenv.h>

#include <cstdio>
#include <cstdlib>
#include <string>

namespace {
bool fileDenied(const wchar_t* path, DWORD access, DWORD disposition) {
    HANDLE file = CreateFileW(path, access, FILE_SHARE_READ, nullptr, disposition,
        FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_ACCESS_DENIED;
    CloseHandle(file);
    return false;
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

bool inAppContainerWithoutCapabilities() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
    DWORD isContainer = 0, size = 0;
    TOKEN_GROUPS capabilities{};
    const bool ok =
        GetTokenInformation(token, TokenIsAppContainer, &isContainer, sizeof(isContainer), &size) &&
        GetTokenInformation(token, TokenCapabilities, &capabilities, sizeof(capabilities), &size);
    CloseHandle(token);
    return ok && isContainer && capabilities.GroupCount == 0;
}

template <typename Policy>
bool mitigation(PROCESS_MITIGATION_POLICY type, Policy& policy) {
    return GetProcessMitigationPolicy(GetCurrentProcess(), type, &policy, sizeof(policy));
}

// Every worker: no child processes, no extension points, no Low-labeled or remote images.
bool mitigationsApplied() {
    PROCESS_MITIGATION_CHILD_PROCESS_POLICY child{};
    PROCESS_MITIGATION_EXTENSION_POINT_DISABLE_POLICY extensions{};
    PROCESS_MITIGATION_IMAGE_LOAD_POLICY images{};
    PROCESS_MITIGATION_ASLR_POLICY aslr{};
    if (!mitigation(ProcessChildProcessPolicy, child) || !mitigation(ProcessExtensionPointDisablePolicy, extensions) ||
        !mitigation(ProcessImageLoadPolicy, images) || !mitigation(ProcessASLRPolicy, aslr)) {
        fprintf(stderr, "Mitigation query: %lu\n", GetLastError());
        return false;
    }
    // Heap termination cannot be queried; a process start with it set is the only signal.
    const bool passed = child.NoChildProcessCreation && extensions.DisableExtensionPoints &&
        images.NoLowMandatoryLabelImages && images.NoRemoteImages && images.PreferSystem32Images &&
        aslr.EnableForceRelocateImages && aslr.EnableBottomUpRandomization && aslr.EnableHighEntropy;
    if (!passed) fprintf(stderr, "Mitigations: child=%u ext=%u lowimg=%u relocate=%u bottomup=%u highentropy=%u\n",
        child.NoChildProcessCreation, extensions.DisableExtensionPoints, images.NoLowMandatoryLabelImages,
        aslr.EnableForceRelocateImages, aslr.EnableBottomUpRandomization, aslr.EnableHighEntropy);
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
    const bool player = argc == 7 && std::wstring(argv[1]).find(L"--input-ipc-client=") == 0;
    const bool gpuEncoder = argc == 6 && std::wstring(argv[1]) == L"read-only-temp-gpu";
    const bool remux = gpuEncoder || (argc == 6 && std::wstring(argv[1]) == L"read-only-temp");
    const int first = player ? 3 : remux ? 2 : 1;
    if (argc != first + 4) return 1;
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
    const struct { const char* name; bool passed; } checks[] = {
        {"AppContainer without capabilities", inAppContainerWithoutCapabilities()},
        {"job", IsProcessInJob(GetCurrentProcess(), nullptr, &inJob) && inJob},
        {"job memory limit", memoryLimited},
        {"job CPU limit", cpuLimited},
        {"crash termination", crashesTerminate},
        {"process mitigations", mitigationsApplied()},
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
    bool passed = true;
    for (const auto& check : checks) {
        fprintf(player ? stderr : stdout, "%s: %s\n", check.name, check.passed ? "PASS" : "FAIL");
        passed = passed && check.passed;
    }
    if (!startupError) WSACleanup();
    return passed ? 0 : 1;
}
