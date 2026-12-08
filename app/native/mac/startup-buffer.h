#pragma once
#include <stdbool.h>
#include <math.h>

// The startup hold wants this much buffered media before playback starts (or the whole file).
#define STARTUP_BUFFER_SECONDS 3.0
// Upper bounds, so a missing signal can delay playback but never block it.
#define STARTUP_SETTINGS_WAIT_SECONDS 8.0
#define STARTUP_HOLD_MAX_SECONDS 20.0

// The movie starts once its first fullscreen frame has been drawn, some media is buffered, and
// Lumex has restored the remembered tracks (or stopped being waited for).
static inline bool startupBufferReady(bool drawn, bool settingsPending, double sinceLoaded,
                                      bool hasDuration, double duration, bool eof) {
    bool buffered = eof || (hasDuration && isfinite(duration) && duration >= STARTUP_BUFFER_SECONDS);
    bool settled = !settingsPending || sinceLoaded >= STARTUP_SETTINGS_WAIT_SECONDS;
    return drawn && buffered && settled;
}
