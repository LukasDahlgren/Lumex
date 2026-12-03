#pragma once
#include <stdbool.h>
#include <math.h>

// Wall-clock loading time and buffered media time are separate requirements.
static inline bool startupBufferReady(double elapsed, bool videoReady, bool fullscreen,
                                      bool hasDuration, double duration, bool eof) {
    return elapsed >= 4.0 && videoReady && fullscreen &&
        (eof || (hasDuration && isfinite(duration) && duration >= 3.0));
}
