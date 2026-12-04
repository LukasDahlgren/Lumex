#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <userenv.h>
#include <sddl.h>
#include <aclapi.h>
#include <io.h>

#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace {
constexpr wchar_t probeProfile[] = L"Lumex.MediaProbe.v1";
constexpr wchar_t playerProfile[] = L"Lumex.MediaPlayer.v1";
constexpr wchar_t remuxProfile[] = L"Lumex.MediaRemux.v1";
constexpr wchar_t rawEncoderProfile[] = L"Lumex.RawVideoEncoder.v1";

int failure(const wchar_t* operation, DWORD error = GetLastError()) {
    fwprintf(stderr, L"Lumex media sandbox: %ls failed (0x%08lx)\n", operation, error);
    return 125;
}

// Quote arguments using the Windows CRT command-line rules.
std::wstring quote(const std::wstring& argument) {
    std::wstring result = L"\"";
    size_t slashes = 0;
    for (wchar_t ch : argument) {
        if (ch == L'\\') {
            ++slashes;
            continue;
        }
        result.append(ch == L'"' ? 2 * slashes + 1 : slashes, L'\\');
        slashes = 0;
        result += ch;
    }
    return result + std::wstring(2 * slashes, L'\\') + L'"';
}

std::wstring sidString(PSID sid) {
    wchar_t* value = nullptr;
    if (!ConvertSidToStringSidW(sid, &value)) return {};
    std::wstring result(value);
    LocalFree(value);
    return result;
}

struct SecurityIdentity {
    std::wstring user;
    std::wstring defaultOwner;
};

std::vector<BYTE> tokenInfo(HANDLE token, TOKEN_INFORMATION_CLASS type) {
    DWORD size = 0;
    GetTokenInformation(token, type, nullptr, 0, &size);
    if (!size) return {};
    std::vector<BYTE> buffer(size);
    if (!GetTokenInformation(token, type, buffer.data(), size, &size)) return {};
    return buffer;
}

SecurityIdentity currentIdentity() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return {};
    const auto user = tokenInfo(token, TokenUser);
    const auto owner = tokenInfo(token, TokenOwner);
    CloseHandle(token);
    return {
        user.empty() ? L"" : sidString(reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid),
        owner.empty() ? L"" : sidString(reinterpret_cast<const TOKEN_OWNER*>(owner.data())->Owner),
    };
}

bool sameAcl(PACL current, PACL desired) {
    if (!current || current->AceCount != desired->AceCount) return false;
    for (DWORD i = 0; i < desired->AceCount; ++i) {
        void* left = nullptr;
        void* right = nullptr;
        if (!GetAce(current, i, &left) || !GetAce(desired, i, &right)) return false;
        auto leftSize = static_cast<ACE_HEADER*>(left)->AceSize;
        auto rightSize = static_cast<ACE_HEADER*>(right)->AceSize;
        if (leftSize != rightSize || std::memcmp(left, right, rightSize) != 0) return false;
    }
    return true;
}

bool protectPath(const std::wstring& target, const SecurityIdentity& identity,
                 const std::wstring& container, bool directory, bool writable = false) {
    const std::wstring inherit = directory ? L"OICI" : L"";
    std::wstring sddl = L"D:P(A;" + inherit + L";FA;;;SY)(A;" + inherit +
        L";FA;;;" + identity.user + L")";
    if (!container.empty()) sddl += L"(A;" + (writable ? inherit : L"") +
        (writable ? L";GRGWGX;;;" : L";GRGX;;;") + container + L")";
    if (writable) sddl += L"S:(ML;OICI;NW;;;LW)";
    // Work on the opened object and reject links before changing its ACL.
    HANDLE object = CreateFileW(target.c_str(), READ_CONTROL | WRITE_DAC | (writable ? WRITE_OWNER : 0),
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (object == INVALID_HANDLE_VALUE) return false;
    BY_HANDLE_FILE_INFORMATION info{};
    DWORD error = ERROR_SUCCESS;
    if (!GetFileInformationByHandle(object, &info)) {
        error = GetLastError();
    } else if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
               (directory != !!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) ||
               (!directory && info.nNumberOfLinks != 1)) {
        error = ERROR_INVALID_PARAMETER;
    }

    PSECURITY_DESCRIPTOR existing = nullptr;
    PSID owner = nullptr;
    PACL currentAcl = nullptr;
    if (error == ERROR_SUCCESS) {
        error = GetSecurityInfo(object, SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &owner, nullptr, &currentAcl, nullptr, &existing);
        if (error == ERROR_SUCCESS) {
            std::wstring ownerSid = owner ? sidString(owner) : L"";
            // Windows can give a new file the token's default owner, for example
            // Administrators for an elevated process. Keep ACL grants scoped to the user.
            if (ownerSid.empty() || (ownerSid != identity.user && ownerSid != identity.defaultOwner &&
                                     ownerSid != L"S-1-5-18")) error = ERROR_ACCESS_DENIED;
        }
    }
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (error == ERROR_SUCCESS) {
        PACL acl = nullptr;
        BOOL present = FALSE, defaulted = FALSE;
        if (ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr) &&
            GetSecurityDescriptorDacl(descriptor, &present, &acl, &defaulted)) {
            SECURITY_DESCRIPTOR_CONTROL control = 0;
            DWORD revision = 0;
            const bool alreadyProtected = GetSecurityDescriptorControl(existing, &control, &revision) &&
                (control & SE_DACL_PROTECTED) && sameAcl(currentAcl, acl);
            if (!alreadyProtected) {
                error = SetSecurityInfo(object, SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    nullptr, nullptr, acl, nullptr);
            }
            if (error == ERROR_SUCCESS && writable) {
                PACL label = nullptr;
                if (!GetSecurityDescriptorSacl(descriptor, &present, &label, &defaulted))
                    error = GetLastError();
                else error = SetSecurityInfo(object, SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION,
                    nullptr, nullptr, nullptr, label);
            }
        } else {
            error = GetLastError();
        }
    }
    LocalFree(existing);
    LocalFree(descriptor);
    CloseHandle(object);
    SetLastError(error);
    return error == ERROR_SUCCESS;
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && std::wstring(argv[1]) == L"--version") {
        puts("Lumex media sandbox 1");
        return 0;
    }
    if (argc == 4 && std::wstring(argv[1]) == L"--protect-private") {
        const std::wstring type = argv[2];
        if (type != L"directory" && type != L"file") return failure(L"path type", ERROR_INVALID_PARAMETER);
        const auto identity = currentIdentity();
        if (identity.user.empty()) return failure(L"resolve current user");
        return protectPath(argv[3], identity, L"", type == L"directory")
            ? 0 : failure(L"protect private path");
    }
    const bool nativePlayer = argc > 1 && std::wstring(argv[1]) == L"--native-player-stream";
    const bool player = nativePlayer || (argc > 1 && std::wstring(argv[1]) == L"--player-stream");
    const bool rawEncoder = argc > 1 && std::wstring(argv[1]) == L"--encode-raw";
    const bool extraPipe = argc > 1 && std::wstring(argv[1]) == L"--remux-pipe";
    const bool remux = rawEncoder || extraPipe || (argc > 1 && std::wstring(argv[1]) == L"--remux");
    const int first = player ? 4 : remux ? 2 : 1;
    if (argc < first + 3) return failure(L"arguments", ERROR_INVALID_PARAMETER);
    wchar_t* end = nullptr;
    const DWORD parentPid = wcstoul(argv[first], &end, 10);
    if (!parentPid || *end) return failure(L"parent PID", ERROR_INVALID_PARAMETER);
    const HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, parentPid);
    if (!parent) return failure(L"open parent process");

    SECURITY_CAPABILITIES capabilities{};
    const auto profileName = player ? playerProfile : rawEncoder ? rawEncoderProfile : remux ? remuxProfile : probeProfile;
    HRESULT hr = CreateAppContainerProfile(profileName, profileName,
        L"Isolated media process for Lumex", nullptr, 0,
        &capabilities.AppContainerSid);
    if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) {
        hr = DeriveAppContainerSidFromAppContainerName(profileName, &capabilities.AppContainerSid);
    }
    if (FAILED(hr)) return failure(L"create AppContainer profile", hr);

    const auto identity = currentIdentity();
    const std::wstring container = sidString(capabilities.AppContainerSid);
    if (identity.user.empty() || container.empty()) return failure(L"resolve security identifiers");
    const std::wstring workspace = argv[first + 1];
    if (!protectPath(workspace, identity, container, true)) return failure(L"protect workspace");
    const std::wstring temporary = workspace + L"\\tmp";
    if (!CreateDirectoryW(temporary.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS)
        return failure(L"create temporary directory");
    if (!protectPath(temporary, identity, container, true, !remux)) return failure(L"protect temporary directory");
    // AppContainer initialization derives TEMP from LOCALAPPDATA, even when TEMP was supplied.
    // Precreate that private hierarchy; all descendants inherit only our scoped writable ACL.
    std::wstring packageTemporary = temporary;
    for (const auto part : {L"Packages", profileName, L"AC", L"Temp"}) {
        packageTemporary += L"\\";
        packageTemporary += part;
        if (!CreateDirectoryW(packageTemporary.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS)
            return failure(L"create AppContainer temporary directory");
        if (!protectPath(packageTemporary, identity, container, true, !remux))
            return failure(L"protect AppContainer temporary directory");
    }
    for (const auto name : {L"TEMP", L"TMP", L"APPDATA", L"LOCALAPPDATA", L"USERPROFILE"}) {
        if (!SetEnvironmentVariableW(name, temporary.c_str())) return failure(L"set temporary environment");
    }
    // Stage only the trusted executable. Media arrives through a read-only inherited handle.
    const std::wstring executable = workspace + L"\\media-tool.exe";
    if (!CopyFileW(argv[first + 2], executable.c_str(), TRUE)) return failure(L"stage executable");
    if (!protectPath(executable, identity, container, false)) return failure(L"protect executable");
    const std::wstring plugin = workspace + L"\\LumexMpvStream.dll";
    const std::wstring controls = workspace + L"\\lumex-controls.lua";
    const bool hasControls = player && !nativePlayer && *argv[3];
    if (player) {
        if (!CopyFileW(argv[2], plugin.c_str(), TRUE) || !protectPath(plugin, identity, container, false))
            return failure(L"stage mpv stream plugin");
        if (nativePlayer) {
            const std::wstring libmpv = workspace + L"\\libmpv-2.dll";
            if (!CopyFileW(argv[3], libmpv.c_str(), TRUE) || !protectPath(libmpv, identity, container, false))
                return failure(L"stage libmpv runtime");
        }
        if (hasControls &&
            (!CopyFileW(argv[3], controls.c_str(), TRUE) || !protectPath(controls, identity, container, false)))
            return failure(L"stage mpv controls");
        for (const auto staged : {L"\\sprite.bgra", L"\\lumex.ico"}) {
            const std::wstring asset = workspace + staged;
            const DWORD attrs = GetFileAttributesW(asset.c_str());
            if (attrs != INVALID_FILE_ATTRIBUTES && !protectPath(asset, identity, container, false))
                return failure(L"protect staged player asset");
        }
    }

    const HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) return failure(L"create job");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
        JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    constexpr SIZE_T MiB = 1024 * 1024;
    limits.ProcessMemoryLimit = (player ? 4096 : remux ? 2048 : 768) * MiB;
    limits.JobMemoryLimit = limits.ProcessMemoryLimit;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)))
        return failure(L"set job limits");
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION cpu{};
    cpu.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
    cpu.CpuRate = player ? 7500 : remux ? 5000 : 2500;
    if (!SetInformationJobObject(job, JobObjectCpuRateControlInformation, &cpu, sizeof(cpu)))
        return failure(L"set job CPU limit");
    JOBOBJECT_BASIC_UI_RESTRICTIONS ui{};
    ui.UIRestrictionsClass = JOB_OBJECT_UILIMIT_HANDLES | JOB_OBJECT_UILIMIT_READCLIPBOARD |
        JOB_OBJECT_UILIMIT_WRITECLIPBOARD | JOB_OBJECT_UILIMIT_GLOBALATOMS |
        JOB_OBJECT_UILIMIT_DESKTOP | JOB_OBJECT_UILIMIT_EXITWINDOWS |
        JOB_OBJECT_UILIMIT_DISPLAYSETTINGS | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS;
    if (!SetInformationJobObject(job, JobObjectBasicUIRestrictions, &ui, sizeof(ui)))
        return failure(L"set job UI restrictions");

    // The media child only inherits stdio and, for mpv, its connected control channel.
    HANDLE handles[5]{};
    const DWORD stdHandles[] = {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE};
    for (int i = 0; i < 3; ++i) {
        if (player && i == 1) {
            // stdout carries the trusted launcher PID message. mpv cannot write to it.
            SECURITY_ATTRIBUTES inherit{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
            handles[i] = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                &inherit, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
            if (handles[i] == INVALID_HANDLE_VALUE) return failure(L"open mpv stdout");
        } else if (!DuplicateHandle(GetCurrentProcess(), GetStdHandle(stdHandles[i]),
                    GetCurrentProcess(), &handles[i], 0, TRUE, DUPLICATE_SAME_ACCESS)) {
            return failure(L"duplicate stdio handle");
        }
    }
    const int handleCount = player ? 5 : extraPipe ? 4 : 3;
    for (int i = 3; i < handleCount; ++i) {
        const HANDLE endpoint = reinterpret_cast<HANDLE>(_get_osfhandle(i));
        if (GetFileType(endpoint) != FILE_TYPE_PIPE ||
            !DuplicateHandle(GetCurrentProcess(), endpoint, GetCurrentProcess(), &handles[i],
                0, TRUE, DUPLICATE_SAME_ACCESS)) return failure(L"duplicate mpv channel");
    }

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = handles[0];
    startup.StartupInfo.hStdOutput = handles[1];
    startup.StartupInfo.hStdError = handles[2];
    // Forward libuv's extra pipe as CRT descriptor 3 in the FFmpeg child.
    // Only the explicit remux-pipe mode can inherit this fourth handle.
    std::vector<BYTE> crtHandles;
    if (extraPipe) {
        crtHandles.resize(sizeof(int) + handleCount * (sizeof(BYTE) + sizeof(intptr_t)));
        memcpy(crtHandles.data(), &handleCount, sizeof(int));
        for (int i = 0; i < handleCount; ++i) {
            const DWORD type = GetFileType(handles[i]);
            crtHandles[sizeof(int) + i] = 0x01 | (type == FILE_TYPE_PIPE ? 0x08 : type == FILE_TYPE_CHAR ? 0x40 : 0); // FOPEN, FPIPE/FDEV
            const intptr_t handle = reinterpret_cast<intptr_t>(handles[i]);
            memcpy(crtHandles.data() + sizeof(int) + handleCount + i * sizeof(intptr_t), &handle, sizeof(handle));
        }
        startup.StartupInfo.cbReserved2 = static_cast<WORD>(crtHandles.size());
        startup.StartupInfo.lpReserved2 = crtHandles.data();
    }
    SIZE_T size = 0;
    const DWORD attributeCount = (player || rawEncoder) ? 4 : 5;
    InitializeProcThreadAttributeList(nullptr, attributeCount, 0, &size);
    std::vector<BYTE> attributes(size);
    startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributes.data());
    if (!InitializeProcThreadAttributeList(startup.lpAttributeList, attributeCount, 0, &size))
        return failure(L"initialize process attributes");
    const auto setAttribute = [&](DWORD_PTR key, void* value, SIZE_T length) {
        return UpdateProcThreadAttribute(startup.lpAttributeList, 0, key, value, length,
            nullptr, nullptr);
    };
    DWORD packagePolicy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    DWORD64 mitigation = PROCESS_CREATION_MITIGATION_POLICY_STRICT_HANDLE_CHECKS_ALWAYS_ON |
        PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_NO_REMOTE_ALWAYS_ON |
        PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_PREFER_SYSTEM32_ALWAYS_ON;
    HANDLE jobs[] = {job};
    if (!setAttribute(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities, sizeof(capabilities)) ||
        (!player && !rawEncoder && !setAttribute(PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &packagePolicy, sizeof(packagePolicy))) ||
        !setAttribute(PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, &mitigation, sizeof(mitigation)) ||
        !setAttribute(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, handleCount * sizeof(HANDLE)) ||
        !setAttribute(PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs)))
        return failure(L"set sandbox attributes");

    std::wstring commandLine = quote(executable);
    if (player) {
        if (nativePlayer) commandLine += L" --sandbox";
        commandLine += L" --input-ipc-client=handle://" +
            std::to_wstring(reinterpret_cast<UINT_PTR>(handles[3]));
        const auto endpoint = std::to_wstring(reinterpret_cast<UINT_PTR>(handles[4]));
        if (!SetEnvironmentVariableW(L"LUMEX_MEDIA_PIPE_HANDLE", endpoint.c_str()))
            return failure(L"publish media handle");
        commandLine += L" " + quote((nativePlayer ? L"--scripts=" : L"--script=") + plugin);
        if (hasControls) commandLine += L" " + quote(L"--script=" + controls);
    }
    for (int i = first + 3; i < argc; ++i) commandLine += L" " + quote(argv[i]);
    PROCESS_INFORMATION process{};
    if (WaitForSingleObject(parent, 0) != WAIT_TIMEOUT)
        return failure(L"check parent process", ERROR_PROCESS_ABORTED);
    BOOL started = CreateProcessW(executable.c_str(), commandLine.data(), nullptr, nullptr,
        TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, workspace.c_str(),
        &startup.StartupInfo, &process);
    if (!started) return failure(L"launch isolated process");
    if (player) {
        printf("%lu\n", process.dwProcessId);
        fflush(stdout);
    }
    DeleteProcThreadAttributeList(startup.lpAttributeList);
    FreeSid(capabilities.AppContainerSid);
    CloseHandle(process.hThread);
    for (HANDLE handle : handles) if (handle) CloseHandle(handle);
    const HANDLE waitHandles[] = {process.hProcess, parent};
    if (WaitForMultipleObjects(2, waitHandles, FALSE, INFINITE) != WAIT_OBJECT_0)
        return failure(L"wait for isolated process", ERROR_PROCESS_ABORTED);
    DWORD exitCode = 0;
    if (!GetExitCodeProcess(process.hProcess, &exitCode)) return failure(L"read child exit code");
    return static_cast<int>(exitCode);
}
