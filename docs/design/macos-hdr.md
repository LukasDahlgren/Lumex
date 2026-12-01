# macOS native HDR investigation

The installed native player remains on its working SDR path. These experiments do not enable HDR by changing a flag or alter the installed app.

## What currently limits output

`macos/libmpv-prototype/main.m`, also compiled into the Electron native addon, currently creates a 24-bit RGB OpenGL surface and renders with `GL_RGBA8`. Hosted playback explicitly targets sRGB/BT.709. HDR files can decode, but their output is SDR tone-mapped. A display-HDR setting cannot remove those renderer limits.

The first candidate is a floating-point OpenGL presentation layer using Apple's public EDR APIs. Apple exposes both `NSView.wantsExtendedDynamicRangeOpenGLSurface` and `CAOpenGLLayer.wantsExtendedDynamicRangeContent`, plus a layer color-space property. These APIs are deprecated with OpenGL, but can provide a smaller experiment with the current libmpv backend than a Metal presentation rewrite. IINA is a reference demonstrating the combination of a floating-point OpenGL layer, PQ output and a matching PQ color space. Its implementation was inspected as evidence; no IINA source was copied into GWatch.

Sources: [Apple OpenGL EDR surface](https://developer.apple.com/documentation/appkit/nsview/wantsextendeddynamicrangeopenglsurface), [Apple OpenGL layer EDR](https://developer.apple.com/documentation/quartzcore/caopengllayer/wantsextendeddynamicrangecontent), [IINA video color-space handling](https://github.com/iina/iina/blob/develop/iina/VideoView.swift), [IINA render surface](https://github.com/iina/iina/blob/develop/iina/ViewLayer.swift), [mpv render API](https://github.com/mpv-player/mpv/blob/master/include/mpv/render.h).

## Reproducible offscreen measurement

Run `python3 macos/libmpv-prototype/probe-hdr.py` from the repository root. It builds an isolated native command-line probe against the installed libmpv, creates/reuses a small synthetic HDR10 HEVC fixture, and writes ignored `macos/libmpv-prototype/build/hdr-probe-report.json`. No Drive files or app instances are used.

The fixture contains neutral patches nominally at 100, 1,000 and 4,000 nits, encoded using ST 2084/PQ in 10-bit limited-range BT.2020. ffprobe confirmed HEVC, yuv420p10le, SMPTE 2084 transfer and BT.2020 primaries/matrix. The test verifies a complete RGBA16F framebuffer, checks that values above 1.0 survive float readback, then loads and renders the real fixture through libmpv. It uses asynchronous core commands and zero-timeout event polling, respecting the render-thread API restrictions.

Measured on the current Apple M3 Mac, macOS 27.3, Homebrew mpv 0.42.0:

| Output transfer | 100-nit patch | 1,000-nit patch | 4,000-nit patch |
| --- | ---: | ---: | ---: |
| PQ encoded | 0.50635 | 0.75049 | 0.90137 |
| Linear | 0.48633 | 4.88672 | 19.56250 |

The PQ values match the fixture's expected encoded levels within 0.005. Linear highlights exceed 1.0 and preserve approximately 10:1 and 40:1 luminance ratios relative to the 100-nit patch. GL reported no errors. This proves decode/conversion and floating-point rendering preserve HDR distinctions; it does not prove display luminance or correct onscreen color management.

The built-in display reported potential EDR headroom 2.0, current headroom 1.0 and reference headroom 0.0. Potential and current headroom must remain separate. This does not establish a 1,000/4,000-nit display, or that enabling an EDR surface will deliver the full potential at the current brightness and power conditions. The probe does not change brightness or display settings.

## Next implementation experiment

1. Add an opt-in EDR presentation experiment, leaving the installed/default SDR player unchanged. Allocate a floating-point layer/surface, enable EDR at both the view and layer, and provide mpv the actual drawable/FBO format and bit depth instead of assuming framebuffer 0 and RGBA8.
2. Start with BT.2020/PQ video and matching PQ presentation tagging; the measured linear path is an alternative if presentation uses an extended-linear color space. Never tag PQ pixels as sRGB or linear pixels as PQ. Avoid applying two independent tone mappers. Apple's documented Metal color-space examples explain the same transfer/color-space distinction even if OpenGL is used for this experiment.
3. Detect video transfer/primaries from decoded metadata, and evaluate the actual playback window's screen. Re-evaluate on title changes, monitor moves, brightness/headroom changes and display reconnection. SDR and non-EDR output must continue to use a correctly tagged SDR tone-mapped path.
4. Check the existing Lua overlays and subtitle brightness. Their PQ/HLG compensation was written for the current mpv setup and must be measured against the chosen output transfer and reference-white convention. SDR UI white must not unintentionally become HDR highlight white.
5. Validate visible first frame, neutral colors, highlight separation, clipping, UI/subtitles, SDR-to-HDR-to-SDR title switching, screen changes, fullscreen and pause/seek. Use an HDR-capable external display or suitable built-in display and compare the same local HDR10 clip against standalone mpv. Screenshots alone cannot verify peak luminance.

HLG should be a separate fixture/test. Dolby Vision and HDR10+ dynamic metadata are separate validation work; HDR10 rendering success must not be presented as complete Dolby Vision support.

If the OpenGL presentation experiment fails or is too fragile, prototype an IOSurface/Metal presentation bridge, keeping libmpv and the existing input/window controller. A Metal path needs its own synchronization, resource-lifetime and color-space checks; it is not supplied by the current public macOS libmpv render backend.

Additional references: [Apple HDR color-space tagging](https://developer.apple.com/documentation/metal/using-color-spaces-to-display-hdr-content), [Apple EDR/tone-mapping model](https://developer.apple.com/documentation/metal/performing-your-own-tone-mapping).
