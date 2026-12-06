#pragma once

#include <gdiplus.h>
#include <functional>
#include "player-glass.h"

class PlayerCaption {
public:
    std::function<void()> onNeedFrame;

    ~PlayerCaption() {
        if (graphics) Gdiplus::GdiplusShutdown(graphics);
    }

    bool create(HWND parent, HWND transport, HINSTANCE instance) {
        owner = parent;
        controls = transport;
        Gdiplus::GdiplusStartupInput input;
        if (Gdiplus::GdiplusStartup(&graphics, &input, nullptr) != Gdiplus::Ok) return false;
        WNDCLASSW captionClass{};
        captionClass.style = CS_DBLCLKS;
        captionClass.hInstance = instance;
        captionClass.lpszClassName = L"LumexPlayerCaption";
        captionClass.lpfnWndProc = windowProc;
        captionClass.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
        if (!RegisterClassW(&captionClass)) return false;
        window = CreateWindowExW(WS_EX_LAYERED, captionClass.lpszClassName, L"Window controls",
            WS_CHILD | WS_CLIPSIBLINGS, 0, 0, 0, 0, owner, nullptr, instance, this);
        return window != nullptr;
    }

    bool contains(HWND target) const { return target && target == window; }

    void layout(bool fullscreen) {
        if (!window) return;
        RECT area{};
        GetClientRect(owner, &area);
        dpi = GetDpiForWindow(owner);
        width = area.right;
        if (fullscreen) {
            ShowWindow(window, SW_HIDE);
            return;
        }
        height = px(36);
        if (width <= 0 || !height) return;
        SetWindowPos(window, HWND_TOP, 0, 0, width, height, SWP_NOACTIVATE);
        repaint();
        ShowWindow(window, SW_SHOWNOACTIVATE);
    }

    void setHudVisible(bool visible) {
        if (hudVisible == visible) return;
        hudVisible = visible;
        if (!visible) hovered = -1;
        requestFrame();
    }

    void setReduceMotion(bool reduced) { reduceMotion = reduced; }

    // The caption follows the HUD's eased visibility so the top and bottom fade as one.
    void setFade(float value) {
        value = glass::clamp01(value);
        if (value == fade) return;
        fade = value;
        dirty = true;
    }

    void setTitle(const std::wstring& value) {
        title = value;
        dirty = true;
        requestFrame();
    }

    bool needsFrames() const {
        for (const auto& a : hot) if (a.busy()) return true;
        return dirty;
    }

    // Steps hover animations and repaints when anything changed. Returns true while more frames are due.
    bool tick(float dt) {
        if (!window) return false;
        bool changed = dirty;
        for (int i = 0; i < 3; ++i) {
            hot[i].set((hovered == i || pressed == i) && hudVisible ? 1.0f : 0.0f, reduceMotion);
            changed |= hot[i].step(std::min(dt, 0.1f), 22.0f);
        }
        if (changed && IsWindowVisible(window)) repaint();
        dirty = false;
        return needsFrames();
    }

private:
    HWND owner = nullptr;
    HWND window = nullptr;
    HWND controls = nullptr;
    ULONG_PTR graphics = 0;
    UINT dpi = 96;
    int width = 0;
    int height = 0;
    bool hudVisible = false;
    bool reduceMotion = false;
    bool dirty = false;
    float fade = 0.0f;
    glass::Anim hot[3];
    int hovered = -1;
    int pressed = -1;
    std::wstring title = L"Lumex";

    void requestFrame() const {
        if (onNeedFrame) onNeedFrame();
    }

    int px(int dip) const { return MulDiv(dip, dpi, 96); }

    int buttonAt(int x, int y) const {
        const int fromRight = width - 1 - x;
        return y >= 0 && y < height && fromRight >= 0 && fromRight < px(46) * 3
            ? 2 - fromRight / px(46) : -1;
    }

    static void roundedBox(Gdiplus::GraphicsPath& path, const Gdiplus::RectF& box,
                           float radius, float upperRightRadius) {
        const float diameter = radius * 2;
        const float upperRightDiameter = upperRightRadius * 2;
        path.AddArc(box.X, box.Y, diameter, diameter, 180, 90);
        path.AddArc(box.GetRight() - upperRightDiameter, box.Y, upperRightDiameter, upperRightDiameter, 270, 90);
        path.AddArc(box.GetRight() - diameter, box.GetBottom() - diameter, diameter, diameter, 0, 90);
        path.AddArc(box.X, box.GetBottom() - diameter, diameter, diameter, 90, 90);
        path.CloseFigure();
    }

    static void drawRoundedOutline(Gdiplus::Graphics& canvas, const Gdiplus::Brush& ink,
                                   Gdiplus::RectF bounds, float stroke, float corner, float upperRight) {
        Gdiplus::GraphicsPath outline(Gdiplus::FillModeAlternate);
        roundedBox(outline, bounds, corner, upperRight);
        bounds.Inflate(-stroke, -stroke);
        roundedBox(outline, bounds, std::max(0.1f, corner - stroke), std::max(0.1f, upperRight - stroke));
        canvas.FillPath(&ink, &outline);
    }

    void drawIcon(Gdiplus::Graphics& canvas, int button, const Gdiplus::RectF& bounds, float alpha) const {
        using namespace Gdiplus;
        const float scale = dpi / 96.0f;
        const SolidBrush ink(Color(glass::alphaByte(alpha), 255, 255, 255));
        const auto state = canvas.Save();
        canvas.SetClip(bounds);
        switch (button) {
        case 0: {
            const float top = bounds.Y + (bounds.Height - scale) / 2;
            canvas.FillRectangle(&ink, bounds.X, top, bounds.Width, scale);
            break;
        }
        case 1: {
            const float corner = std::max(1.0f, std::floor(1.5f * scale));
            RectF front = bounds;
            const float offset = 2 * scale;
            if (IsZoomed(owner)) {
                front.Y += offset;
                front.Width -= offset;
                front.Height -= offset;
                RectF mask = front;
                const float gap = offset - scale;
                mask.Inflate(gap, gap);
                GraphicsPath clip;
                roundedBox(clip, mask, corner + gap, corner + gap);
                const auto backState = canvas.Save();
                canvas.SetClip(&clip, CombineModeExclude);
                drawRoundedOutline(canvas, ink, RectF(front.X + offset, front.Y - offset, front.Width, front.Height),
                    scale, corner, 2 * corner);
                canvas.Restore(backState);
            }
            drawRoundedOutline(canvas, ink, front, scale, corner, corner);
            break;
        }
        case 2: {
            const float halfStroke = scale * 0.3535534f;
            const float x = bounds.X + 0.5f;
            const float y = bounds.Y + 0.5f;
            const float right = bounds.GetRight() - 0.5f;
            const float bottom = bounds.GetBottom() - 0.5f;
            const PointF descending[] = {{x - halfStroke, y + halfStroke}, {x + halfStroke, y - halfStroke},
                {right + halfStroke, bottom - halfStroke}, {right - halfStroke, bottom + halfStroke}};
            const PointF ascending[] = {{right - halfStroke, y - halfStroke}, {right + halfStroke, y + halfStroke},
                {x + halfStroke, bottom + halfStroke}, {x - halfStroke, bottom - halfStroke}};
            canvas.FillPolygon(&ink, descending, std::size(descending));
            canvas.FillPolygon(&ink, ascending, std::size(ascending));
            break;
        }
        }
        canvas.Restore(state);
    }

    void paintBitmap(void* bits) const {
        using namespace Gdiplus;
        Bitmap bitmap(width, height, width * 4, PixelFormat32bppPARGB, static_cast<BYTE*>(bits));
        Graphics canvas(&bitmap);
        // A one-alpha hit surface keeps the invisible drag area and buttons clickable.
        canvas.Clear(Color(1, 0, 0, 0));
        const int buttonWidth = px(46);
        canvas.SetSmoothingMode(SmoothingModeAntiAlias);
        if (fade > 0.004f) {
            // Eased scrim whose last row is fully clear, so no edge shows across the picture.
            glass::paintScrim(canvas, RectF(0, 0, static_cast<float>(width), static_cast<float>(height)), 0.62f * fade, false);
            const Font font(L"Segoe UI Semibold", 16.0f * dpi / 96.0f, FontStyleRegular, UnitPixel);
            SolidBrush text(Color(glass::alphaByte(fade), 243, 243, 243));
            StringFormat format;
            format.SetFormatFlags(StringFormatFlagsNoWrap);
            format.SetTrimming(StringTrimmingEllipsisCharacter);
            format.SetLineAlignment(StringAlignmentCenter);
            canvas.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
            const RectF bounds(static_cast<float>(px(14)), 0,
                static_cast<float>(std::max(0, width - buttonWidth * 3 - px(28))), static_cast<float>(height));
            canvas.DrawString(title.c_str(), -1, &font, bounds, &format, &text);
        }
        canvas.SetSmoothingMode(SmoothingModeAntiAlias);
        canvas.SetPixelOffsetMode(PixelOffsetModeHalf);
        const int iconSize = px(10);
        for (int button = 0; button < 3; ++button) {
            const int left = width - (3 - button) * buttonWidth;
            const float heat = hot[button].v;
            if (heat > 0.004f) {
                const float down = pressed == button ? 0.6f : 1.0f;
                const Color color = button == 2 ? Color(glass::alphaByte(down * heat), 232, 17, 35)
                    : Color(glass::alphaByte(0.10f * down * heat), 255, 255, 255);
                const SolidBrush highlight(color);
                canvas.FillRectangle(&highlight, left, 0, buttonWidth, height);
            }
            const RectF icon(static_cast<float>(left + (buttonWidth - iconSize) / 2),
                static_cast<float>((height - iconSize) / 2), static_cast<float>(iconSize), static_cast<float>(iconSize));
            // Idle glyphs stay visible but quieter; they brighten with the transport and on hover.
            drawIcon(canvas, button, icon, std::max({0.7f + 0.3f * fade, heat}));
        }
    }

    void repaint() const {
        if (width <= 0 || height <= 0) return;
        paintLayer(window, width, height, [this](void* bits) { paintBitmap(bits); });
    }

    template <typename Paint>
    static void paintLayer(HWND layer, int width, int height, Paint paint) {
        BITMAPINFO info{};
        info.bmiHeader.biSize = sizeof(info.bmiHeader);
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = -height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        const HDC screen = GetDC(nullptr);
        const HDC buffer = CreateCompatibleDC(screen);
        void* bits = nullptr;
        const HBITMAP image = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
        if (buffer && image) {
            const auto previous = SelectObject(buffer, image);
            paint(bits);
            SIZE size{width, height};
            POINT origin{};
            BLENDFUNCTION blend{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
            UpdateLayeredWindow(layer, screen, nullptr, &size, buffer, &origin, 0, &blend, ULW_ALPHA);
            SelectObject(buffer, previous);
        }
        if (image) DeleteObject(image);
        if (buffer) DeleteDC(buffer);
        if (screen) ReleaseDC(nullptr, screen);
    }

    void windowCommand(int button) const {
        const WPARAM maximize = IsZoomed(owner) ? SC_RESTORE : SC_MAXIMIZE;
        constexpr WPARAM commands[] = {SC_MINIMIZE, SC_MAXIMIZE, SC_CLOSE};
        PostMessageW(owner, WM_SYSCOMMAND, button == 1 ? maximize : commands[button], 0);
    }

    static LRESULT CALLBACK windowProc(HWND window, UINT msg, WPARAM wParam, LPARAM lParam) {
        if (msg == WM_NCCREATE) {
            const auto* create = reinterpret_cast<const CREATESTRUCTW*>(lParam);
            SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
        }
        auto* caption = reinterpret_cast<PlayerCaption*>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (!caption) return DefWindowProcW(window, msg, wParam, lParam);
        switch (msg) {
        case WM_NCHITTEST:
            if (SendMessageW(caption->owner, WM_NCHITTEST, wParam, lParam) != HTCLIENT) return HTTRANSPARENT;
            break;
        case WM_MOUSEMOVE: {
            TRACKMOUSEEVENT tracking{sizeof(TRACKMOUSEEVENT), TME_LEAVE, window, 0};
            TrackMouseEvent(&tracking);
            const int button = caption->buttonAt(GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam));
            if (caption->hovered != button) {
                caption->hovered = button;
                caption->requestFrame();
            }
            return 0;
        }
        case WM_MOUSELEAVE:
            caption->hovered = -1;
            caption->requestFrame();
            return 0;
        case WM_LBUTTONDOWN:
        case WM_LBUTTONDBLCLK: {
            const POINT local{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            caption->pressed = caption->buttonAt(local.x, local.y);
            if (caption->pressed >= 0) {
                SetCapture(window);
                caption->repaint();
            } else if (msg == WM_LBUTTONDBLCLK) {
                caption->windowCommand(1);
            } else {
                POINT screen = local;
                ClientToScreen(window, &screen);
                SendMessageW(caption->owner, WM_NCLBUTTONDOWN, HTCAPTION, MAKELPARAM(screen.x, screen.y));
            }
            return 0;
        }
        case WM_LBUTTONUP: {
            const int pressed = caption->pressed;
            caption->pressed = -1;
            if (GetCapture() == window) ReleaseCapture();
            if (pressed >= 0 && pressed == caption->buttonAt(GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)))
                caption->windowCommand(pressed);
            caption->repaint();
            return 0;
        }
        case WM_CAPTURECHANGED:
            if (caption->pressed >= 0) {
                caption->pressed = -1;
                caption->repaint();
            }
            break;
        }
        return DefWindowProcW(window, msg, wParam, lParam);
    }
};
