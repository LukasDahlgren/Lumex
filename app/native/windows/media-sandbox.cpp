#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <userenv.h>
#include <sddl.h>
#include <aclapi.h>
#include <io.h>
#include <bcrypt.h>

#include <cstdio>
#include <cstring>
#include <cwctype>
#include <iterator>
#include <string>
#include <vector>

namespace {
// Each launch gets its own AppContainer profile: <prefix><role>.<launcher PID>.<random>.
// A compromised worker therefore cannot leave state for later workers or reach concurrent ones.
constexpr wchar_t profilePrefix[] = L"lumex.sandbox.";
constexpr wchar_t probeRole[] = L"probe";
constexpr wchar_t playerRole[] = L"player";
constexpr wchar_t remuxRole[] = L"remux";
constexpr wchar_t rawEncoderRole[] = L"rawencoder";
constexpr wchar_t nvdecRole[] = L"nvdec";
constexpr wchar_t profileMappings[] =
    L"Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppContainer\\Mappings";

int failure(const wchar_t* operation, DWORD error = GetLastError()) {
    fwprintf(stderr, L"Lumex media sandbox: %ls failed (0x%08lx)\n", operation, error);
    return 125;
}

bool processAlive(DWORD pid) {
    const HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, pid);
    // Access denied means some process owns the PID; keep its profile.
    if (!process) return GetLastError() == ERROR_ACCESS_DENIED;
    const bool alive = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
    CloseHandle(process);
    return alive;
}

// Returns the launcher PID encoded in a per-launch profile name, or 0 if the name is not one.
DWORD profileOwner(std::wstring name) {
    for (auto& ch : name) ch = towlower(ch);
    const size_t prefix = wcslen(profilePrefix);
    if (name.compare(0, prefix, profilePrefix) != 0) return 0;
    const size_t roleEnd = name.find(L'.', prefix);
    if (roleEnd == std::wstring::npos) return 0;
    const std::wstring role = name.substr(prefix, roleEnd - prefix);
    if (role != probeRole && role != playerRole && role != remuxRole && role != rawEncoderRole &&
        role != nvdecRole) return 0;
    const size_t pidEnd = name.find(L'.', roleEnd + 1);
    if (pidEnd == std::wstring::npos || pidEnd == roleEnd + 1 || pidEnd - roleEnd - 1 > 10) return 0;
    for (size_t i = roleEnd + 1; i < pidEnd; ++i) if (!iswdigit(name[i])) return 0;
    if (name.size() - pidEnd - 1 != 16) return 0;
    for (size_t i = pidEnd + 1; i < name.size(); ++i) if (!iswxdigit(name[i])) return 0;
    const unsigned long long pid = wcstoull(name.c_str() + roleEnd + 1, nullptr, 10);
    return pid && pid <= MAXDWORD ? static_cast<DWORD>(pid) : 0;
}

// Legacy fixed v1 profiles left behind by earlier builds (pre-per-launch AppContainer).
bool isLegacyProfile(std::wstring name) {
    for (auto& ch : name) ch = towlower(ch);
    for (const wchar_t* legacy : {
            L"lumex.mediaprobe.v1", L"lumex.mediaplayer.v1", L"lumex.mediaremux.v1",
            L"lumex.rawvideoencoder.v1", L"gwatch.mediaprobe.v1", L"gwatch.mediaplayer.v1",
            L"gwatch.mediaremux.v1"}) {
        if (name == legacy) return true;
    }
    return false;
}

// Launchers that were terminated (player close, probe timeout, cancelled transfer) cannot delete
// their own profile. Remove per-launch profiles whose launcher is gone, plus any legacy fixed v1
// profiles left behind by earlier builds. Best effort.
void removeStaleProfiles() {
    HKEY mappings = nullptr;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, profileMappings, 0, KEY_READ, &mappings) != ERROR_SUCCESS) return;
    std::vector<std::wstring> stale;
    wchar_t sid[256];
    for (DWORD index = 0;; ++index) {
        DWORD sidLength = static_cast<DWORD>(std::size(sid));
        const LSTATUS status = RegEnumKeyExW(mappings, index, sid, &sidLength, nullptr, nullptr, nullptr, nullptr);
        if (status == ERROR_NO_MORE_ITEMS) break;
        if (status != ERROR_SUCCESS) continue;
        wchar_t moniker[128]{};
        DWORD bytes = sizeof(moniker) - sizeof(wchar_t);
        if (RegGetValueW(mappings, sid, L"Moniker", RRF_RT_REG_SZ, nullptr, moniker, &bytes) != ERROR_SUCCESS)
            continue;
        if (isLegacyProfile(moniker)) {
            stale.emplace_back(moniker);
            continue;
        }
        const DWORD owner = profileOwner(moniker);
        if (owner && owner != GetCurrentProcessId() && !processAlive(owner)) stale.emplace_back(moniker);
    }
    RegCloseKey(mappings);
    for (const auto& name : stale) DeleteAppContainerProfile(name.c_str());
}

std::wstring uniqueProfileName(const wchar_t* role) {
    unsigned long long random = 0;
    if (BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(&random), sizeof(random),
            BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) return {};
    wchar_t suffix[17];
    swprintf(suffix, std::size(suffix), L"%016llx", random);
    return std::wstring(profilePrefix) + role + L"." + std::to_wstring(GetCurrentProcessId()) + L"." + suffix;
}

struct ProfileGuard {
    std::wstring name;
    ~ProfileGuard() { if (!name.empty()) DeleteAppContainerProfile(name.c_str()); }
};

using DeriveCapabilitySidsFromNameFn = BOOL (WINAPI*)(
    LPCWSTR, PSID**, DWORD*, PSID**, DWORD*);

struct CapabilityList {
    std::vector<PSID> ownedSids;
    std::vector<SID_AND_ATTRIBUTES> attributes;

    ~CapabilityList() {
        for (PSID sid : ownedSids) LocalFree(sid);
    }

    bool add(const wchar_t* name) {
        const HMODULE kernelbase = GetModuleHandleW(L"kernelbase.dll");
        if (!kernelbase) return false;
        const auto address = GetProcAddress(kernelbase, "DeriveCapabilitySidsFromName");
        if (!address) return false;
        DeriveCapabilitySidsFromNameFn derive = nullptr;
        std::memcpy(&derive, &address, sizeof(derive));
        PSID* groupSids = nullptr;
        DWORD groupCount = 0;
        PSID* capSids = nullptr;
        DWORD capCount = 0;
        if (!derive(name, &groupSids, &groupCount, &capSids, &capCount)) return false;
        for (DWORD i = 0; i < groupCount; ++i) LocalFree(groupSids[i]);
        LocalFree(groupSids);
        const bool empty = capCount == 0;
        for (DWORD i = 0; i < capCount; ++i) {
            ownedSids.push_back(capSids[i]);
            attributes.push_back({capSids[i], SE_GROUP_ENABLED});
        }
        LocalFree(capSids);
        if (empty) {
            SetLastError(ERROR_INVALID_DATA);
            return false;
        }
        return true;
    }
};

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
            // A file left owned by Administrators by an earlier elevated run is still trusted
            // (only an administrator can assign that owner); take it back for the user.
            const bool adminOwned = ownerSid == L"S-1-5-32-544" && ownerSid != identity.defaultOwner;
            if (ownerSid.empty() || (ownerSid != identity.user && ownerSid != identity.defaultOwner &&
                                     ownerSid != L"S-1-5-18" && !adminOwned)) {
                error = ERROR_ACCESS_DENIED;
            } else if (adminOwned) {
                // Taking ownership for yourself needs WRITE_OWNER on the same opened object.
                HANDLE owned = ReOpenFile(object, READ_CONTROL | WRITE_DAC | WRITE_OWNER,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
                PSID userSid = nullptr;
                if (owned == INVALID_HANDLE_VALUE) {
                    error = GetLastError();
                } else if (!ConvertStringSidToSidW(identity.user.c_str(), &userSid)) {
                    error = GetLastError();
                    CloseHandle(owned);
                } else {
                    error = SetSecurityInfo(owned, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
                        userSid, nullptr, nullptr, nullptr);
                    LocalFree(userSid);
                    CloseHandle(object);
                    object = owned;
                }
            }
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

// A window station and desktop the user never sees, for GPU workers that need win32k system calls.
// On the user's desktop, GetDC(NULL) lets even an LPAC worker copy the whole screen. A worker on
// this desktop has no user windows or screen to read, and its token cannot open WinSta0 to go back.
struct PrivateDesktop {
    HWINSTA station = nullptr;
    HDESK desktop = nullptr;
    std::wstring path;

    ~PrivateDesktop() {
        if (desktop) CloseDesktop(desktop);
        if (station) CloseWindowStation(station);
    }

    bool create(const SecurityIdentity& identity, const std::wstring& container, const std::wstring& name) {
        // Only administrators may name a station. Unnamed, Windows returns the one non-interactive
        // station of this logon session, which other launches (or programs) may already have made.
        station = CreateWindowStationW(nullptr, 0,
            READ_CONTROL | WRITE_DAC | WINSTA_CREATEDESKTOP | WINSTA_READATTRIBUTES, nullptr);
        if (!station || !allowLpacStation()) return false;
        wchar_t stationName[256]{};
        DWORD needed = 0;
        USEROBJECTFLAGS flags{};
        if (!GetUserObjectInformationW(station, UOI_NAME, stationName, sizeof(stationName), &needed) ||
            !GetUserObjectInformationW(station, UOI_FLAGS, &flags, sizeof(flags), &needed)) return false;
        if (flags.dwFlags & WSF_VISIBLE) {
            SetLastError(ERROR_INVALID_PARAMETER);
            return false;
        }
        // The desktop is this launch's own: only the user, SYSTEM and this container can open it.
        const std::wstring sddl = L"D:P(A;;GA;;;SY)(A;;GA;;;" + identity.user + L")(A;;" + desktopRights +
            L";;;" + container + L")S:(ML;;NW;;;LW)";
        SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), nullptr, FALSE};
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1,
                &security.lpSecurityDescriptor, nullptr)) return false;
        const HWINSTA original = GetProcessWindowStation();
        DWORD error = ERROR_SUCCESS;
        if (!SetProcessWindowStation(station)) {
            error = GetLastError();
        } else {
            desktop = CreateDesktopW(name.c_str(), nullptr, nullptr, 0, GENERIC_ALL, &security);
            if (!desktop) error = GetLastError();
            if (!SetProcessWindowStation(original) && error == ERROR_SUCCESS) error = GetLastError();
        }
        LocalFree(security.lpSecurityDescriptor);
        path = std::wstring(stationName) + L"\\" + name;
        SetLastError(error);
        return error == ERROR_SUCCESS;
    }

private:
    // DESKTOP_READOBJECTS | DESKTOP_CREATEWINDOW | DESKTOP_WRITEOBJECTS: enough for driver DLLs that
    // use user32. No hooks, journaling, desktop enumeration or switching.
    static constexpr wchar_t desktopRights[] = L"0x00000083";

    // The station is shared, so grant it to ALL RESTRICTED APPLICATION PACKAGES (every LPAC) rather
    // than adding one entry per launch. The right only lets a process attach to and name the station;
    // it cannot create or list desktops, or use the clipboard.
    bool allowLpacStation() {
        constexpr DWORD rights = WINSTA_READATTRIBUTES;
        PSID lpac = nullptr;
        if (!ConvertStringSidToSidW(L"S-1-15-2-2", &lpac)) return false;
        PACL current = nullptr;
        PACL updated = nullptr;
        PSECURITY_DESCRIPTOR descriptor = nullptr;
        DWORD error = GetSecurityInfo(station, SE_WINDOW_OBJECT, DACL_SECURITY_INFORMATION,
            nullptr, nullptr, &current, nullptr, &descriptor);
        bool granted = false;
        for (DWORD i = 0; error == ERROR_SUCCESS && current && i < current->AceCount; ++i) {
            void* entry = nullptr;
            if (!GetAce(current, i, &entry)) continue;
            auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(entry);
            granted = granted || (ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
                !(ace->Header.AceFlags & INHERIT_ONLY_ACE) && (ace->Mask & rights) == rights &&
                EqualSid(&ace->SidStart, lpac));
        }
        if (error == ERROR_SUCCESS && !granted) {
            EXPLICIT_ACCESSW access{};
            access.grfAccessPermissions = rights;
            access.grfAccessMode = GRANT_ACCESS;
            access.grfInheritance = NO_INHERITANCE;
            access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            access.Trustee.ptstrName = static_cast<LPWSTR>(lpac);
            error = SetEntriesInAclW(1, &access, current, &updated);
            if (error == ERROR_SUCCESS) error = SetSecurityInfo(station, SE_WINDOW_OBJECT,
                DACL_SECURITY_INFORMATION, nullptr, nullptr, updated, nullptr);
        }
        LocalFree(updated);
        LocalFree(descriptor);
        LocalFree(lpac);
        SetLastError(error);
        return error == ERROR_SUCCESS;
    }
};
}

// Lumex raises the player cap on machines with more RAM so the larger in-memory playback buffers
// fit. Only 4-6 GiB is accepted; the variable is removed so the player does not inherit it.
static SIZE_T playerMemoryLimitMiB() {
    constexpr SIZE_T defaultMiB = 4096, maxMiB = 6144;
    wchar_t value[16]{};
    const DWORD length = GetEnvironmentVariableW(L"LUMEX_PLAYER_MEMORY_MIB", value, 16);
    SetEnvironmentVariableW(L"LUMEX_PLAYER_MEMORY_MIB", nullptr);
    if (!length || length >= 16) return defaultMiB;
    wchar_t* end = nullptr;
    const unsigned long requested = wcstoul(value, &end, 10);
    if (*end || requested < defaultMiB || requested > maxMiB) return defaultMiB;
    return requested;
}

int wmain(int argc, wchar_t** argv) {
    // Harden the launcher itself: restrict DLL search paths to System32 and terminate on heap corruption.
    SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
    HeapSetInformation(nullptr, HeapEnableTerminationOnCorruption, nullptr, 0);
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
    // NVDEC decoding: the strict remux worker plus only the registryRead capability, which
    // nvcuda.dll needs to find the NVIDIA driver. It still receives media only on stdio.
    const bool nvdec = argc > 1 && std::wstring(argv[1]) == L"--nvdec";
    const bool extraPipe = argc > 1 && std::wstring(argv[1]) == L"--remux-pipe";
    const bool remux = rawEncoder || nvdec || extraPipe || (argc > 1 && std::wstring(argv[1]) == L"--remux");
    const int first = player ? 4 : remux ? 2 : 1;
    if (argc < first + 3) return failure(L"arguments", ERROR_INVALID_PARAMETER);
    wchar_t* end = nullptr;
    const DWORD parentPid = wcstoul(argv[first], &end, 10);
    if (!parentPid || *end) return failure(L"parent PID", ERROR_INVALID_PARAMETER);
    const HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, parentPid);
    if (!parent) return failure(L"open parent process");

    removeStaleProfiles();
    SECURITY_CAPABILITIES capabilities{};
    const std::wstring profile = uniqueProfileName(
        player ? playerRole : rawEncoder ? rawEncoderRole : nvdec ? nvdecRole : remux ? remuxRole : probeRole);
    if (profile.empty()) return failure(L"generate AppContainer name", ERROR_GEN_FAILURE);
    const wchar_t* profileName = profile.c_str();
    // A fresh name must not already exist; never reuse another launch's container.
    const HRESULT hr = CreateAppContainerProfile(profileName, profileName,
        L"Isolated media process for Lumex", nullptr, 0,
        &capabilities.AppContainerSid);
    if (FAILED(hr)) return failure(L"create AppContainer profile", hr);
    ProfileGuard profileGuard{profile};
    CapabilityList workerCapabilities;
    if (player) {
        // Minimal LPAC capabilities needed by Windows playback subsystems:
        // - lpacCom: COM activation (CoInitializeEx / RPCSS) for WASAPI audio.
        // - lpacMedia: audio endpoint access (MMDevices / IAudioClient).
        // - registryRead: DirectWrite system fonts, COM CLSID lookup, and display/D3D11 driver keys.
        for (const wchar_t* name : {L"lpacCom", L"lpacMedia", L"registryRead"}) {
            if (!workerCapabilities.add(name)) return failure(L"derive LPAC capability");
        }
        capabilities.Capabilities = workerCapabilities.attributes.data();
        capabilities.CapabilityCount = static_cast<DWORD>(workerCapabilities.attributes.size());
    } else if (rawEncoder || nvdec) {
        // Minimal LPAC capability needed by NVIDIA's CUDA/NVENC user-mode driver (display/adapter
        // registry keys). Without it nvcuda.dll cannot locate the driver and fails to load.
        if (!workerCapabilities.add(L"registryRead")) return failure(L"derive LPAC capability");
        capabilities.Capabilities = workerCapabilities.attributes.data();
        capabilities.CapabilityCount = static_cast<DWORD>(workerCapabilities.attributes.size());
    }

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
        const std::wstring icon = workspace + L"\\lumex.ico";
        if (GetFileAttributesW(icon.c_str()) != INVALID_FILE_ATTRIBUTES &&
            !protectPath(icon, identity, container, false))
            return failure(L"protect staged player icon");
        const std::wstring fontsDir = workspace + L"\\fonts";
        const DWORD fontsAttr = GetFileAttributesW(fontsDir.c_str());
        if (fontsAttr != INVALID_FILE_ATTRIBUTES && (fontsAttr & FILE_ATTRIBUTE_DIRECTORY)) {
            if (!protectPath(fontsDir, identity, container, true))
                return failure(L"protect staged fonts directory");
            WIN32_FIND_DATAW entry{};
            const HANDLE search = FindFirstFileW((fontsDir + L"\\*").c_str(), &entry);
            if (search != INVALID_HANDLE_VALUE) {
                do {
                    if (wcscmp(entry.cFileName, L".") == 0 || wcscmp(entry.cFileName, L"..") == 0) continue;
                    if (entry.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
                    if (!protectPath(fontsDir + L"\\" + entry.cFileName, identity, container, false)) {
                        FindClose(search);
                        return failure(L"protect staged font");
                    }
                } while (FindNextFileW(search, &entry));
                FindClose(search);
            }
        }
    }

    const HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) return failure(L"create job");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS |
        JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY |
        // A crash from a malformed file ends the worker immediately, without the error-reporting UI.
        JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    constexpr SIZE_T MiB = 1024 * 1024;
    limits.ProcessMemoryLimit = (player ? playerMemoryLimitMiB() : remux ? 2048 : 768) * MiB;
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

    // GPU workers cannot run under the win32k lockdown, so take the user's desktop away instead.
    // The player needs the visible desktop for its window; strict workers have no win32k at all.
    PrivateDesktop privateDesktop;
    if ((rawEncoder || nvdec) && !privateDesktop.create(identity, container, profile))
        return failure(L"create private desktop");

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
    if (privateDesktop.desktop) startup.StartupInfo.lpDesktop = privateDesktop.path.data();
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
    const DWORD attributeCount = 6;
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
    DWORD64 mitigations[2] = {
        PROCESS_CREATION_MITIGATION_POLICY_STRICT_HANDLE_CHECKS_ALWAYS_ON |
        PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_NO_REMOTE_ALWAYS_ON |
        PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_PREFER_SYSTEM32_ALWAYS_ON |
        // The writable temp directory is Low-labeled, so a planted DLL there cannot be loaded.
        PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_NO_LOW_LABEL_ALWAYS_ON |
        // No AppInit DLLs, Winsock LSPs, global window hooks, or legacy IMEs.
        PROCESS_CREATION_MITIGATION_POLICY_EXTENSION_POINT_DISABLE_ALWAYS_ON |
        // Randomize every image and allocation, including DLLs built without /DYNAMICBASE,
        // so a decoder exploit cannot rely on fixed addresses.
        PROCESS_CREATION_MITIGATION_POLICY_FORCE_RELOCATE_IMAGES_ALWAYS_ON |
        PROCESS_CREATION_MITIGATION_POLICY_BOTTOM_UP_ASLR_ALWAYS_ON |
        PROCESS_CREATION_MITIGATION_POLICY_HIGH_ENTROPY_ASLR_ALWAYS_ON |
        // End the worker on heap corruption instead of letting it continue.
        PROCESS_CREATION_MITIGATION_POLICY_HEAP_TERMINATE_ALWAYS_ON |
        // Enforce Control Flow Guard on every CFG-compiled module in every worker.
        PROCESS_CREATION_MITIGATION_POLICY_CONTROL_FLOW_GUARD_ALWAYS_ON,
        0,
    };
    // Strict non-GUI workers (ffprobe, remux, strict Deep Clean decoder/muxer) use our
    // minimal static CLANG64 FFmpeg build (CFG + CETCOMPAT, without USER32/GDI32/shell32),
    // so enforce ACG, win32k syscall lockdown, strict CFG, and strict CET shadow stacks
    // (blocking non-CET binaries).
    //
    // The pinned libmpv and the GPU encoder's vendor DLL require compatibility
    // mode for CFG and CET. Evaluate ACG separately with real GPU drivers and WARP
    // before prohibiting dynamic code in the player.
    //
    // The NVDEC worker keeps ACG but loads the NVIDIA driver (nvcuda.dll and its DriverStore
    // modules), which is built without CFG or CETCOMPAT and calls D3DKMT through win32k.
    // Measured with driver 621.47: strict CFG and BLOCK_NON_CET_BINARIES stop nvcuda.dll from
    // loading, and the win32k lockdown makes cuInit fail. Only those three are dropped: it keeps
    // ACG and strict CET shadow-stack mode (CFG stays on in compatibility mode).
    if (nvdec) {
        mitigations[0] |= PROCESS_CREATION_MITIGATION_POLICY_PROHIBIT_DYNAMIC_CODE_ALWAYS_ON;
        mitigations[1] |= PROCESS_CREATION_MITIGATION_POLICY2_CET_USER_SHADOW_STACKS_STRICT_MODE;
    } else if (!player && !rawEncoder) {
        mitigations[0] |= PROCESS_CREATION_MITIGATION_POLICY_PROHIBIT_DYNAMIC_CODE_ALWAYS_ON |
            PROCESS_CREATION_MITIGATION_POLICY_WIN32K_SYSTEM_CALL_DISABLE_ALWAYS_ON;
        mitigations[1] |= PROCESS_CREATION_MITIGATION_POLICY2_STRICT_CONTROL_FLOW_GUARD_ALWAYS_ON |
            PROCESS_CREATION_MITIGATION_POLICY2_CET_USER_SHADOW_STACKS_STRICT_MODE |
            PROCESS_CREATION_MITIGATION_POLICY2_BLOCK_NON_CET_BINARIES_ALWAYS_ON;
    } else {
        mitigations[1] |= PROCESS_CREATION_MITIGATION_POLICY2_CET_USER_SHADOW_STACKS_ALWAYS_ON;
    }
    // Also blocks processes that brokers outside the job would start on the worker's behalf.
    // This includes conhost.exe, so workers start DETACHED_PROCESS (no console) below.
    DWORD childPolicy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
    HANDLE jobs[] = {job};
    if (!setAttribute(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities, sizeof(capabilities)) ||
        !setAttribute(PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &packagePolicy, sizeof(packagePolicy)) ||
        !setAttribute(PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, mitigations, sizeof(mitigations)) ||
        !setAttribute(PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, &childPolicy, sizeof(childPolicy)) ||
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
        TRUE, EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS, nullptr, workspace.c_str(),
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
    if (WaitForMultipleObjects(2, waitHandles, FALSE, INFINITE) != WAIT_OBJECT_0) {
        // Stop the worker before its AppContainer profile is deleted on return.
        TerminateJobObject(job, ERROR_PROCESS_ABORTED);
        WaitForSingleObject(process.hProcess, 5000);
        return failure(L"wait for isolated process", ERROR_PROCESS_ABORTED);
    }
    DWORD exitCode = 0;
    if (!GetExitCodeProcess(process.hProcess, &exitCode)) return failure(L"read child exit code");
    return static_cast<int>(exitCode);
}
