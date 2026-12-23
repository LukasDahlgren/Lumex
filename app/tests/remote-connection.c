#undef NDEBUG
#include "../native/remote-connection.h"
#include <assert.h>

static const char *text(bool reconnecting, double bits, double latency) {
    static char out[REMOTE_CONNECTION_TEXT_BYTES];
    remoteConnectionText(out, reconnecting, bits, latency);
    return out;
}
static const char *host(const char *name) {
    static char out[REMOTE_HOST_TEXT_BYTES];
    remoteHostText(out, name);
    return out;
}

int main(void) {
    assert(!strcmp(text(false, 84.2e6, 23.4), "84 Mbps · 23 ms"));
    assert(!strcmp(text(false, 84.2e6, NAN), "84 Mbps"));
    assert(!strcmp(text(false, 4.25e6, 8), "4.2 Mbps · 8 ms"));
    assert(!strcmp(text(false, 9.96e6, NAN), "10 Mbps"));
    assert(!strcmp(text(false, 768e3, NAN), "768 kbps"));
    assert(!strcmp(text(false, 999.9e3, NAN), "1.0 Mbps"));
    assert(!strcmp(text(false, NAN, 23), "Idle \xC2\xB7 23 ms"));
    assert(!strcmp(text(false, NAN, NAN), "Idle"));
    assert(!strcmp(text(true, 84e6, 23), "Reconnecting…"));
    assert(strlen(text(false, REMOTE_MAX_BITS_PER_SECOND, REMOTE_MAX_LATENCY_MS)) < REMOTE_CONNECTION_TEXT_BYTES - 1);

    assert(remoteNumberValid(NAN, 10) && remoteNumberValid(0, 10) && remoteNumberValid(10, 10));
    assert(!remoteNumberValid(-1, 10) && !remoteNumberValid(11, 10) && !remoteNumberValid(INFINITY, 10));

    assert(!strcmp(host("lumex.example.com"), "lumex.example.com"));
    assert(!strcmp(host("Räv 🦊 PC"), "Räv 🦊 PC"));
    assert(!strcmp(host("a\n\tb\x7F" "c\xC2\x85" "d"), "abcd"));
    assert(!strcmp(host("a\xE2\x80\xAE" "b\xEF\xBB\xBF" "c"), "abc"));               // right-to-left override, BOM
    assert(!strcmp(host("a\xFF" "b\xC3" "c\xED\xA0\x80" "d\xE0\x80\x80" "e\xF0\x9F"), "abcde")); // invalid UTF-8
    char out[REMOTE_HOST_TEXT_BYTES];
    assert(!remoteHostText(out, "\r\n") && !remoteHostText(out, "") && !remoteHostText(out, NULL));

    char longName[1024] = "";
    for (int i = 0; i < 200; i++) strcat(longName, "🦊");
    assert(remoteHostText(out, longName));
    assert(strlen(out) == REMOTE_HOST_TEXT_BYTES - 1); // cut between characters
    return 0;
}
