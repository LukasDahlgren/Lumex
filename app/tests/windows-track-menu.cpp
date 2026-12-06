// From app/, with MSYS2 UCRT64 bin on PATH:
// g++ -std=c++17 -static -include shobjidl.h tests/windows-track-menu.cpp -o release-native/track-menu-check.exe -lgdiplus -luser32 -lgdi32 -ldwmapi
// Run release-native/track-menu-check.exe; renders release-native/track-menu-check.png.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <windowsx.h>
#include <gdiplus.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <functional>
#include <string>
#include <vector>
#include <cassert>
#define private public
#include "../native/windows/player-hud.h"
#undef private
int main() {
    Gdiplus::GdiplusStartupInput input; ULONG_PTR token;
    Gdiplus::GdiplusStartup(&token, &input, nullptr);
    assert(preferredTrackLanguage("ENG")); assert(preferredTrackLanguage("sv-SE"));
    assert(preferredTrackLanguage("en_US")); assert(preferredTrackLanguage("und"));
    assert(!preferredTrackLanguage("fra")); assert(!preferredTrackLanguage("de"));
    // The title's original language (TMDB ISO 639-1) is shown too, whatever code the track uses.
    assert(preferredTrackLanguage("fra", "fr")); assert(preferredTrackLanguage("fre", "fr"));
    assert(preferredTrackLanguage("ja", "ja")); assert(preferredTrackLanguage("jpn", "ja"));
    assert(!preferredTrackLanguage("de", "fr")); assert(!preferredTrackLanguage("fra", ""));
    {
        PlayerHud fr;
        fr.setOriginalLanguage("fr");
        fr.audioTracks = {{"no","audio",L"Off",L"",false,""}, {"1","audio",L"English",L"",false,"eng"},
            {"2","audio",L"French",L"",false,"fra"}, {"3","audio",L"German",L"",false,"ger"}};
        auto shown = fr.visibleTracks(false);
        assert(shown.size()==4 && shown[2].id=="2" && shown.back().id=="lumex-language-toggle");
        fr.showAllAudio = true;
        assert(fr.visibleTracks(false).back().label==L"Show English / Swedish / French");
        fr.setOriginalLanguage("en");
        assert(fr.visibleTracks(false).back().label==L"Show English / Swedish");
    }
    PlayerHud hud;
    HWND owner = CreateWindowExW(0, L"STATIC", L"Track test", WS_OVERLAPPEDWINDOW, 0, 0, 1000, 760, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    assert(hud.create(owner, GetModuleHandleW(nullptr)));
    std::vector<TrackItem> tracks = {
        {"no","audio",L"Off",L"",false,""},
        {"1","audio",L"English - AAC 2.0",L"",false,"eng"},
        {"2","audio",L"Swedish - AAC 2.0",L"",false,"sv-SE"},
        {"3","audio",L"French - AAC 2.0",L"",false,"fra"},
        {"4","audio",L"Unknown language - AAC 2.0",L"",false,"und"}
    };
    hud.setTracks(tracks, tracks, "3", "no");
    hud.layout(false, false);
    auto list = hud.visibleTracks(false);
    assert(list.size()==5 && list[3].id=="4" && list.back().id=="lumex-language-toggle");
    assert(hud.currentAid=="3");
    hud.togglePopup(PlayerHud::PopupKind::Audio); hud.popupAlpha=1;
    auto clickRow = [&](int row) {
        const LPARAM point = MAKELPARAM(hud.popupListRect.left + 20, hud.popupListRect.top + row * hud.ip(32) + hud.ip(16));
        SendMessageW(hud.hwnd(), WM_LBUTTONDOWN, MK_LBUTTON, point);
        SendMessageW(hud.hwnd(), WM_LBUTTONUP, 0, point);
    };
    clickRow(4);
    assert(hud.showAllAudio && hud.isPopupOpen() && !hud.showAllSubs);
    list=hud.visibleTracks(false); assert(list.size()==6 && list[3].id=="3");
    assert(hud.popupScroll==0 && hud.currentAid=="3");
    clickRow(5); assert(!hud.showAllAudio && hud.isPopupOpen());
    std::string chosen;
    hud.callbacks.onSelectAudio=[&](const std::string& id){ chosen=id; };
    clickRow(2); assert(chosen=="2" && !hud.isPopupOpen());
    hud.togglePopup(PlayerHud::PopupKind::Subtitles); hud.popupAlpha=1;
    clickRow(4); assert(hud.showAllSubs && !hud.showAllAudio);
    clickRow(5); assert(!hud.showAllSubs);
    std::vector<BYTE> pixels(hud.width*hud.height*4);
    hud.paintBitmap(pixels.data());
    Gdiplus::Bitmap bitmap(hud.width,hud.height,hud.width*4,PixelFormat32bppPARGB,pixels.data());
    CLSID png={0x557cf406,0x1a04,0x11d3,{0x9a,0x73,0x00,0x00,0xf8,0x1e,0xf3,0x2e}};
    assert(bitmap.Save(L"release-native/track-menu-check.png",&png,nullptr)==Gdiplus::Ok);
    DestroyWindow(owner);
    puts("PASS: language aliases, unknown tracks, independent toggles, filtered selection, unchanged active track, menu rendering");
}
