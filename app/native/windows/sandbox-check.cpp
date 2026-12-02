#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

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
        return error == ERROR_ACCESS_DENIED || error == ERROR_NOT_ENOUGH_QUOTA;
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
}

int wmain(int argc, wchar_t** argv) {
    const bool player = argc == 7 && std::wstring(argv[1]).find(L"--input-ipc-client=") == 0;
    const bool remux = argc == 6 && std::wstring(argv[1]) == L"read-only-temp";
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
    const bool memoryLimited = QueryInformationJobObject(nullptr, JobObjectExtendedLimitInformation,
        &limits, sizeof(limits), nullptr) && (limits.BasicLimitInformation.LimitFlags & memoryFlags) == memoryFlags &&
        limits.ProcessMemoryLimit == expectedMemory && limits.JobMemoryLimit == expectedMemory;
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
