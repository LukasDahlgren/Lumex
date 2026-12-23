#pragma once
// The remote host's rows in Playback info, shared by the Windows and macOS players.
#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

#define REMOTE_HOST_MAX_CHARS 80
#define REMOTE_HOST_TEXT_BYTES (REMOTE_HOST_MAX_CHARS * 4 + 1)
#define REMOTE_CONNECTION_TEXT_BYTES 64
// Lumex never sends more; a larger value is invalid.
#define REMOTE_MAX_BITS_PER_SECOND 1e12
#define REMOTE_MAX_LATENCY_MS 60000.0

// Copies an untrusted UTF-8 host name: at most 80 characters, without control characters, characters
// that reorder or hide text, or invalid bytes. Returns false when nothing is left.
static inline bool remoteHostText(char out[REMOTE_HOST_TEXT_BYTES], const char *name) {
    const unsigned char *in = (const unsigned char *)(name ? name : "");
    size_t used = 0;
    int chars = 0;
    while (*in && chars < REMOTE_HOST_MAX_CHARS) {
        const int length = *in < 0x80 ? 1 : *in >= 0xC2 && *in < 0xE0 ? 2 : *in >= 0xE0 && *in < 0xF0 ? 3
            : *in >= 0xF0 && *in < 0xF5 ? 4 : 0;
        if (!length) { in++; continue; }
        unsigned code = length == 1 ? *in : *in & (0x7Fu >> length);
        int read = 1;
        while (read < length && (in[read] & 0xC0) == 0x80) code = code << 6 | (in[read++] & 0x3F);
        const bool valid = read == length && !(length == 3 && code < 0x800) && !(length == 4 && code < 0x10000)
            && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF);
        const bool hidden = code < 0x20 || (code >= 0x7F && code < 0xA0) || code == 0xAD || code == 0x61C
            || (code >= 0x200B && code <= 0x200F) || (code >= 0x2028 && code <= 0x202E)
            || (code >= 0x2060 && code <= 0x206F) || code == 0xFEFF;
        if (valid && !hidden) {
            memcpy(out + used, in, (size_t)length);
            used += (size_t)length;
            chars++;
        }
        in += read;
    }
    out[used] = '\0';
    return used > 0;
}

// Numbers are NAN when unknown.
static inline bool remoteNumberValid(double value, double max) {
    return isnan(value) || (value >= 0 && value <= max);
}

// "84 Mbps · 23 ms", "Idle · 23 ms" or "Reconnecting…", as UTF-8.
static inline void remoteConnectionText(char out[REMOTE_CONNECTION_TEXT_BYTES], bool reconnecting,
                                        double bitsPerSecond, double latencyMs) {
    const size_t size = REMOTE_CONNECTION_TEXT_BYTES;
    if (reconnecting) { snprintf(out, size, "Reconnecting\xE2\x80\xA6"); return; }
    const double mbps = bitsPerSecond / 1e6;
    int used;
    if (isnan(bitsPerSecond)) used = snprintf(out, size, "Idle");
    else if (mbps < 0.9995) used = snprintf(out, size, "%.0f kbps", bitsPerSecond / 1e3);
    else used = snprintf(out, size, "%.*f Mbps", mbps < 9.95 ? 1 : 0, mbps);
    if (!isnan(latencyMs) && used > 0 && (size_t)used < size)
        snprintf(out + used, size - (size_t)used, " \xC2\xB7 %.0f ms", latencyMs);
}
