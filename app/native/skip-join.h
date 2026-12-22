#pragma once
// Quick repeated skips, shared by the Windows and macOS players.
//
// A skip outside the buffer opens a Drive range, and mpv cannot start the next seek until that range
// has answered (about a second), even when the viewer has already skipped past it. So a skip that
// lands in the buffer, or comes on its own, goes out at once; one that follows another and leaves the
// buffer waits until the presses stop, and then a single seek goes to the final spot.
#include <math.h>
#include <stdbool.h>

// Skips closer together than this belong together. Longer than the keyboard's delay before it repeats.
#define SKIP_BURST_SECONDS 0.6
// How long to wait for another skip before seeking.
#define SKIP_JOIN_SECONDS 0.3

typedef struct SkipJoin {
    double lastPress; // seconds on a steady clock; 0 before the first skip
    double target;    // the final spot so far, while waiting
    bool waiting;
} SkipJoin;

typedef enum SkipAction {
    SkipSendRelative, // send this skip on its own, as a relative seek
    SkipSendTarget,   // seek to the returned target now: earlier skips were still waiting
    SkipWait,         // send nothing yet; seek to the target SKIP_JOIN_SECONDS after the last skip
} SkipAction;

// Where a skip leads. `position` is the spot to count from when no skip is waiting, NAN if unknown.
static inline double skipJoinTarget(const SkipJoin *join, double position, double delta, double duration) {
    double target = (join->waiting ? join->target : position) + delta;
    if (duration > 0 && target > duration) target = duration;
    return target < 0 ? 0 : target; // NAN stays NAN
}

// `buffered`: mpv already holds the target. `loading`: a seek that needs Drive is still in flight.
static inline SkipAction skipJoinPress(SkipJoin *join, double now, double target, bool buffered, bool loading) {
    const bool follows = loading || (join->lastPress > 0 && now - join->lastPress < SKIP_BURST_SECONDS);
    const bool wasWaiting = join->waiting;
    join->lastPress = now;
    join->waiting = false;
    if (!isfinite(target)) return SkipSendRelative;
    join->target = target;
    if (!buffered && (follows || wasWaiting)) {
        join->waiting = true;
        return SkipWait;
    }
    return wasWaiting ? SkipSendTarget : SkipSendRelative;
}
