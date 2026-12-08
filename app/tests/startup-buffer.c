#include "../native/mac/startup-buffer.h"
#include <assert.h>

int main(void) {
    // Drawn, buffered and settled starts right away; there is no fixed minimum wait.
    assert(startupBufferReady(true, false, 0.2, true, 3, false));
    assert(startupBufferReady(true, false, 0.2, true, 0.5, true));
    // Each requirement holds the start on its own.
    assert(!startupBufferReady(false, false, 10, true, 20, false));
    assert(!startupBufferReady(true, false, 10, true, 2.5, false));
    assert(!startupBufferReady(true, false, 10, false, 20, false));
    assert(!startupBufferReady(true, false, 10, true, NAN, false));
    assert(!startupBufferReady(true, true, 1, true, 20, false));
    // Lumex's track restore is waited for only so long.
    assert(startupBufferReady(true, true, 8, true, 20, false));
    return 0;
}
