# macOS libmpv playback prototype

An isolated native Cocoa app that renders libmpv video into an `NSOpenGLView` and plays audio through the normal Mac output. It does not launch an external mpv process. The generated app has its own identity so testing does not replace or quit installed GWatch or interfere with transfers.

## Open it

After building, double-click `build/GWatch Playback Prototype.app`. It starts with a bundled moving SDR test pattern and a quiet tone. Choose **Open Local Video…** from the app menu (Command-O) to try a local movie. The same menu has Play/Pause, Fullscreen and Quit. The window loads GWatch’s production `app/src/mpv/gwatch-controls.lua` unchanged, including the transport controls, fades, volume and audio/subtitle pickers. A native AppKit toolbar supplies macOS’s standard window buttons, glass styling and window corners. Drag the top strip to move the window. Closing its last window quits the prototype.

Build from this directory with `./build.sh`. It uses the installed Homebrew libmpv, Apple command-line tools and ffmpeg. Both Apple Silicon `/opt/homebrew` and Intel `/usr/local` are detected; `MPV_PREFIX` overrides the prefix. Build products and the reusable generated local fixture stay in ignored `build/`.

This is a local development app. Its libmpv dependency still points to Homebrew; it is not a self-contained distributable installer.

## Repeat the checks

Run `python3 test.py` from this directory. The test builds the app and runs it against the bundled H.264/AAC SDR fixture, with a 30-second process timeout. It produces `build/report.json`, `build/test.log` and `build/frame.png`.

The 15-check native smoke test checks:

- Video and audio output initialization and an advancing playback clock.
- Actual colorful, changing OpenGL framebuffer pixels, rather than only a successful decode or file-loaded event.
- Further colorful frames after resize and pause/resume.
- Minimize and restoration through the app's reopen handler.
- Native fullscreen entry and exit, and pause preserving position.
- A PNG captured from the rendered framebuffer.
- The production Lua script loading without errors and remaining byte-for-byte identical in the bundle.
- Native mouse-event forwarding through the native minimize button and Lua play/pause button.
- A system-drawn window frame rather than a fixed-radius corner mask.

The tone and audio output initialization permit a manual listening check; the automated test does not prove that the speakers produced audible sound. The reopen check invokes the handler directly. It does not simulate a real Dock click or Command-Tab. A separate desktop inspection confirmed the test pattern was visible in the actual native window. A subsequent attempt to exercise the Dock through desktop automation timed out, so that interaction remains a manual check.

For the remaining manual check, minimize the prototype and click its Dock icon; verify the video returns and keeps moving. Repeat from another application, then in fullscreen. Try a local SDR movie and listen for audio, checking lip sync, seeking requirements, and monitor changes before attempting integration.

## Rendering and lifetime

The GL context is made current before creating the libmpv render context, and the renderer is created before loading media. libmpv's update callback only schedules work on the AppKit main thread. All rendering uses the same current GL context, backing-pixel dimensions and native double buffering. Resize and expose redraw the current frame even while paused. Core commands and property observation are asynchronous; event polling uses a zero timeout so it cannot block the rendering thread. The render context is freed before the mpv core during shutdown.

These requirements follow the public [mpv render API](https://github.com/mpv-player/mpv/blob/master/include/mpv/render.h) and [OpenGL backend API](https://github.com/mpv-player/mpv/blob/master/include/mpv/render_gl.h). The implementation is a small standalone experiment, not a copy of the older Cocoa example.

## Scope and next decision

The current output is an 8-bit SDR OpenGL surface. This establishes that native Mac libmpv video can be displayed. It does **not** validate HDR/EDR, Dolby Vision, 4K performance, HDR subtitle appearance, or production packaging. OpenGL is deprecated on macOS, so this is a rendering feasibility prototype, not a final rendering architecture.

It also does not yet solve Electron/GWatch window ownership. A separate helper app—even one with its Dock icon hidden—would recreate the ownership problem. Before production integration, prove a native view hosted inside a GWatch-owned window, with a compatible threading model, or explicitly design a single native application host. Recheck Dock/Command-Tab, menus, minimize/restore, fullscreen Spaces, close/quit and app shutdown in that integrated host.

Windows source and the current GWatch playback route are unchanged.

## Production controls in the native host

`build.sh` copies the current production Lua script into the bundle on every build. `host-controls.lua` executes it in the same Lua interpreter, adapting only host-specific state: backing scale and focus come from the native window, and minimize requests are sent back to AppKit. Fullscreen is synchronized between mpv’s property and the native window; Lua’s quit action terminates the prototype cleanly. The host forwards pointer motion, down/up, dragging, scrolling and keyboard events through mpv’s public input commands. OSD and native mpv bars are disabled as in GWatch, so the existing script remains the only player UI.

Desktop checks confirmed the audio picker, subtitle picker and native fullscreen button respond to clicks. Tests exercise Lua’s minimize and play/pause callbacks through the native input bridge. Actual subtitle-track rendering and audio-track switching need a suitable local movie with those tracks; the built-in fixture has one AAC track and no subtitles.
