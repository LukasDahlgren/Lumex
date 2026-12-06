#pragma once

// Shared painting and animation primitives for the native Windows player chrome.
//
// The Windows equivalent of macOS "clear" Liquid Glass is painted: translucent surfaces with a faint
// dark tint, a soft top-down sheen, a diagonal specular rim, an inner top highlight and a shadow that
// only falls outside the shape. DWM acrylic would give real blur, but it always blurs the full window
// rectangle (window regions and per-pixel alpha are ignored), so it cannot shape circles or pills.

#include <algorithm>
using std::min;
using std::max;
#include <gdiplus.h>
#ifdef min
#undef min
#endif
#ifdef max
#undef max
#endif
#ifdef small
#undef small
#endif
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace glass {

inline float clamp01(float v) { return std::clamp(v, 0.0f, 1.0f); }
inline float smoothstep(float t) { t = clamp01(t); return t * t * (3.0f - 2.0f * t); }
inline float easeOutCubic(float t) { t = clamp01(t); const float u = 1.0f - t; return 1.0f - u * u * u; }
inline float easeOutBack(float t, float overshoot = 1.15f) {
    t = clamp01(t);
    const float u = t - 1.0f;
    return 1.0f + u * u * ((overshoot + 1.0f) * u + overshoot);
}
inline float lerp(float a, float b, float t) { return a + (b - a) * t; }

// Frame-rate independent exponential approach toward a target.
inline float approach(float current, float target, float rate, float dt) {
    return target + (current - target) * std::exp(-rate * dt);
}

// An animated scalar. step() returns true while the value is still changing (or just changed).
struct Anim {
    float v = 0.0f;
    float t = 0.0f;
    void set(float target, bool instant = false) {
        t = target;
        if (instant) v = target;
    }
    bool busy() const { return v != t; }
    bool step(float dt, float rate) {
        if (v == t) return false;
        v = approach(v, t, rate, dt);
        if (std::fabs(v - t) < 0.004f) v = t;
        return true;
    }
};

// A per-pixel-alpha surface that backs a layered child window.
class LayerSurface {
public:
    ~LayerSurface() { release(); }

    // Returns true when the backing bitmap was (re)created and must be repainted in full.
    bool resize(int w, int h) {
        if (w <= 0 || h <= 0) {
            release();
            return false;
        }
        if (dc && bmp && width == w && height == h) return false;
        release();
        const HDC screen = GetDC(nullptr);
        if (!screen) return false;
        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(info.bmiHeader);
        info.bmiHeader.biWidth = w;
        info.bmiHeader.biHeight = -h;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        dc = CreateCompatibleDC(screen);
        bmp = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
        ReleaseDC(nullptr, screen);
        if (!dc || !bmp || !pixels) {
            release();
            return false;
        }
        previous = SelectObject(dc, bmp);
        width = w;
        height = h;
        presented = false;
        return true;
    }

    void release() {
        if (dc && previous) SelectObject(dc, previous);
        if (bmp) DeleteObject(bmp);
        if (dc) DeleteDC(dc);
        dc = nullptr;
        bmp = nullptr;
        previous = nullptr;
        pixels = nullptr;
        width = height = 0;
        presented = false;
    }

    bool ready() const { return dc && pixels; }
    void* bits() const { return pixels; }
    int w() const { return width; }
    int h() const { return height; }
    bool everPresented() const { return presented; }

    // Pushes the surface (or only the constant alpha) to the layered window.
    void present(HWND window, const RECT* dirty, BYTE constantAlpha, bool pixelsChanged) {
        if (!window || !ready()) return;
        BLENDFUNCTION blend{AC_SRC_OVER, 0, constantAlpha, AC_SRC_ALPHA};
        SIZE size{width, height};
        POINT origin{};
        UPDATELAYEREDWINDOWINFO info{};
        info.cbSize = sizeof(info);
        info.pblend = &blend;
        info.dwFlags = ULW_ALPHA;
        if (pixelsChanged || !presented) {
            info.hdcSrc = dc;
            info.pptSrc = &origin;
            info.psize = &size;
            info.prcDirty = presented ? dirty : nullptr;
        }
        if (UpdateLayeredWindowIndirect(window, &info)) presented = true;
    }

private:
    HDC dc = nullptr;
    HBITMAP bmp = nullptr;
    HGDIOBJ previous = nullptr;
    void* pixels = nullptr;
    int width = 0;
    int height = 0;
    bool presented = false;
};

inline void addRoundedRect(Gdiplus::GraphicsPath& path, const Gdiplus::RectF& r, float radius) {
    const float d = std::min(radius * 2.0f, std::min(r.Width, r.Height));
    if (d <= 0.5f) {
        path.AddRectangle(r);
        return;
    }
    path.AddArc(r.X, r.Y, d, d, 180, 90);
    path.AddArc(r.GetRight() - d, r.Y, d, d, 270, 90);
    path.AddArc(r.GetRight() - d, r.GetBottom() - d, d, d, 0, 90);
    path.AddArc(r.X, r.GetBottom() - d, d, d, 90, 90);
    path.CloseFigure();
}

inline Gdiplus::RectF toRectF(const RECT& r) {
    return Gdiplus::RectF(static_cast<float>(r.left), static_cast<float>(r.top),
        static_cast<float>(r.right - r.left), static_cast<float>(r.bottom - r.top));
}

inline BYTE alphaByte(float a) { return static_cast<BYTE>(std::lround(clamp01(a) * 255.0f)); }

// A Fluent-style translucent surface: dark acrylic-like fill, a soft top sheen, a 1px light surface
// stroke and a shadow that only falls outside the shape.
struct GlassStyle {
    float fill = 0.74f;     // opacity of the dark base (0.88 for dense popup cards)
    float lift = 0.0f;      // extra white (hover / press), 0..1
    float shadow = 1.0f;    // outer shadow strength
    float opacity = 1.0f;   // overall opacity of the whole surface
};

// Draws one surface. `dp` is the number of device pixels per design pixel.
inline void paintGlass(Gdiplus::Graphics& g, const Gdiplus::RectF& r, float radius, float dp, const GlassStyle& s) {
    using namespace Gdiplus;
    const float op = clamp01(s.opacity);
    if (op <= 0.003f || r.Width < 1.0f || r.Height < 1.0f) return;
    const auto A = [op](float a) { return alphaByte(a * op); };

    GraphicsPath shape;
    addRoundedRect(shape, r, radius);

    if (s.shadow > 0.01f) {
        const auto state = g.Save();
        RectF hole = r;
        hole.Inflate(-0.8f, -0.8f);
        GraphicsPath holePath;
        addRoundedRect(holePath, hole, std::max(0.5f, radius - 0.8f));
        Region keepOut(&holePath);
        g.ExcludeClip(&keepOut);
        constexpr int steps = 8;
        const float spreadStep = dp * 1.6f;
        for (int i = steps; i >= 1; --i) {
            RectF ring = r;
            ring.Inflate(spreadStep * i, spreadStep * i);
            ring.Y += dp * 4.0f;
            GraphicsPath ringPath;
            addRoundedRect(ringPath, ring, radius + spreadStep * i);
            const float falloff = 1.0f - static_cast<float>(i) / static_cast<float>(steps + 1);
            const SolidBrush brush(Color(A(0.055f * s.shadow * falloff * falloff), 0, 0, 0));
            g.FillPath(&brush, &ringPath);
        }
        g.Restore(state);
    }

    const SolidBrush body(Color(A(s.fill), 28, 28, 30));
    g.FillPath(&body, &shape);

    LinearGradientBrush sheen(PointF(r.X, r.Y), PointF(r.X, r.GetBottom() + 0.5f),
        Color(A(0.085f), 255, 255, 255), Color(A(0.02f), 255, 255, 255));
    sheen.SetWrapMode(WrapModeTileFlipXY);
    g.FillPath(&sheen, &shape);

    if (s.lift > 0.003f) {
        const SolidBrush lift(Color(A(0.12f * s.lift), 255, 255, 255));
        g.FillPath(&lift, &shape);
    }

    const float w = dp * 1.0f;
    RectF edge = r;
    edge.Inflate(-w * 0.5f, -w * 0.5f);
    GraphicsPath edgePath;
    addRoundedRect(edgePath, edge, std::max(0.5f, radius - w * 0.5f));
    LinearGradientBrush stroke(PointF(r.X, r.Y), PointF(r.X, r.GetBottom()),
        Color(A(0.20f), 255, 255, 255), Color(A(0.07f), 255, 255, 255));
    stroke.SetWrapMode(WrapModeTileFlipXY);
    Pen pen(&stroke, w);
    g.DrawPath(&pen, &edgePath);
}

// Vertical scrim with a smooth ease so no band edge is visible.
inline void paintScrim(Gdiplus::Graphics& g, const Gdiplus::RectF& r, float peakAlpha, bool darkAtBottom) {
    using namespace Gdiplus;
    if (r.Width < 1.0f || r.Height < 1.0f) return;
    LinearGradientBrush brush(PointF(r.X, r.Y), PointF(r.X, r.GetBottom()),
        Color(0, 0, 0, 0), Color(static_cast<BYTE>(std::lround(255.0f * peakAlpha)), 0, 0, 0));
    constexpr int stops = 9;
    Color colors[stops];
    REAL positions[stops];
    for (int i = 0; i < stops; ++i) {
        const float t = static_cast<float>(i) / (stops - 1);
        // Ease-in so the fade leaves the picture with no visible start line.
        const float u = darkAtBottom ? t : 1.0f - t;
        const float eased = smoothstep(u) * (0.55f + 0.45f * u);
        colors[i] = Color(alphaByte(eased * peakAlpha), 0, 0, 0);
        positions[i] = t;
    }
    brush.SetInterpolationColors(colors, positions, stops);
    brush.SetWrapMode(WrapModeTileFlipXY);
    // Overdraw by a row on each side so the brush never exposes its wrap boundary.
    g.FillRectangle(&brush, r.X, r.Y - 1.0f, r.Width, r.Height + 2.0f);
}

struct InfoEntry {
    const wchar_t* label = nullptr;
    bool isSection = false;
    std::wstring value;
};

// Two-column playback inspector shared by the HUD Info popup and the Shift+I card.
inline void paintInfoRows(Gdiplus::Graphics& g, const Gdiplus::RectF& box, float dp,
                          const std::vector<InfoEntry>& rows, BYTE tone, BYTE secTone, float alpha) {
    using namespace Gdiplus;
    const auto A = [alpha](BYTE v) { return Color(alphaByte(alpha), v, v, v); };
    const SolidBrush textMain(A(tone));
    const SolidBrush textSec(A(secTone));
    const Font heading(L"Segoe UI", dp * 14.0f, FontStyleBold, UnitPixel);
    const Font section(L"Segoe UI", dp * 11.5f, FontStyleBold, UnitPixel);
    const Font small(L"Segoe UI Semibold", dp * 11.5f, FontStyleRegular, UnitPixel);
    StringFormat left;
    left.SetFormatFlags(StringFormatFlagsNoWrap);
    left.SetTrimming(StringTrimmingEllipsisCharacter);
    left.SetLineAlignment(StringAlignmentCenter);
    StringFormat right;
    right.SetFormatFlags(StringFormatFlagsNoWrap);
    right.SetTrimming(StringTrimmingEllipsisCharacter);
    right.SetAlignment(StringAlignmentFar);
    right.SetLineAlignment(StringAlignmentCenter);

    const float inset = dp * 16.0f;
    g.DrawString(L"Playback info", -1, &heading,
        RectF(box.X + inset, box.Y + inset * 0.9f, box.Width - inset * 2, dp * 22.0f), &left, &textMain);
    const size_t total = rows.size();
    if (!total) return;
    const size_t perColumn = std::max<size_t>(1, total / 2);
    const float top = box.Y + inset * 0.9f + dp * 28.0f;
    const float rowH = std::max(dp * 15.0f, (box.GetBottom() - inset * 0.8f - top) / static_cast<float>(perColumn));
    const float colW = (box.Width - inset * 3.0f) * 0.5f;
    for (size_t i = 0; i < total; ++i) {
        const auto& row = rows[i];
        const float x = i < perColumn ? box.X + inset : box.X + inset * 2.0f + colW;
        const float y = top + static_cast<float>(i % perColumn) * rowH;
        if (row.isSection) {
            g.DrawString(row.label, -1, &section, RectF(x, y, colW, rowH), &left, &textMain);
        } else {
            g.DrawString(row.label, -1, &small, RectF(x, y, colW * 0.52f, rowH), &left, &textSec);
            const wchar_t* value = row.value.empty() ? L"\x2014" : row.value.c_str();
            g.DrawString(value, -1, &small, RectF(x + colW * 0.48f, y, colW * 0.52f, rowH), &right, &textMain);
        }
    }
}

}  // namespace glass
