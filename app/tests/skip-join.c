#undef NDEBUG
#include "../native/skip-join.h"
#include <assert.h>

// One skip against a buffer of [bufferStart, bufferEnd].
static double bufferStart, bufferEnd, position;
static SkipAction press(SkipJoin *join, double now, double delta, bool loading) {
    const double target = skipJoinTarget(join, position, delta, 7200);
    const SkipAction action = skipJoinPress(join, now, target, target >= bufferStart && target <= bufferEnd, loading);
    if (action != SkipWait) position = target;
    return action;
}

int main(void) {
    // Three quick skips back: the first is buffered, the other two become one seek.
    SkipJoin join = {0};
    bufferStart = 985; bufferEnd = 1030; position = 1000;
    assert(press(&join, 10.00, -10, false) == SkipSendRelative);
    assert(press(&join, 10.25, -10, false) == SkipWait);
    assert(join.waiting && join.target == 980);
    assert(press(&join, 10.50, -10, false) == SkipWait);
    assert(join.target == 970);

    // Coming back into the buffer needs no wait, but must count the skips that never went out.
    assert(press(&join, 10.75, 30, false) == SkipSendTarget);
    assert(!join.waiting && position == 1000);

    // A skip on its own goes out at once, buffered or not.
    assert(press(&join, 20, -10, false) == SkipSendRelative);
    position = 1000;
    assert(press(&join, 30, -300, false) == SkipSendRelative);
    // While that one still waits for Drive, another skip would only queue behind it.
    assert(press(&join, 31, -10, true) == SkipWait);
    assert(join.target == 690);

    // Both ends of the movie.
    join = (SkipJoin){0};
    assert(skipJoinTarget(&join, 4, -10, 7200) == 0);
    assert(skipJoinTarget(&join, 7195, 10, 7200) == 7200);
    assert(skipJoinTarget(&join, 7195, 10, 0) == 7205); // duration not known yet

    // An unknown position is left for mpv to work out, and drops nothing that was waiting before.
    assert(isnan(skipJoinTarget(&join, NAN, 10, 7200)));
    assert(skipJoinPress(&join, 40, NAN, false, true) == SkipSendRelative);
    assert(!join.waiting);
    return 0;
}
