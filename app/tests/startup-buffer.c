#include "../native/mac/startup-buffer.h"
#include <assert.h>

int main(void) {
    assert(!startupBufferReady(1.9, true, true, true, 20, false));
    assert(!startupBufferReady(2, true, true, false, 20, false));
    assert(!startupBufferReady(2.5, true, true, true, 1.5, false));
    assert(!startupBufferReady(10, false, true, true, 20, false));
    assert(!startupBufferReady(10, true, false, true, 20, false));
    assert(!startupBufferReady(10, true, true, true, NAN, false));
    assert(startupBufferReady(2, true, true, true, 3, false));
    assert(startupBufferReady(2, true, true, true, 0.5, true));
    assert(!startupBufferReady(1, true, true, true, 0.5, true));
    assert(!startupBufferReady(30, true, true, true, 0, false));
    return 0;
}
