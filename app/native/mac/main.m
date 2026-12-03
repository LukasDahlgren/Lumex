#define GL_SILENCE_DEPRECATION
#import <Cocoa/Cocoa.h>
#import <OpenGL/gl3.h>
#import <dlfcn.h>
#import <errno.h>
#import <fcntl.h>
#import <math.h>
#import <signal.h>
#import <stdlib.h>
#import <string.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>
#import <mpv/client.h>
#import <mpv/render_gl.h>

static int exitStatus = 0;
static const NSUInteger kMaxRpcBufferBytes = 256 * 1024;

static void check(int result, const char *operation) {
    if (result < 0) {
        fprintf(stderr, "%s: %s\n", operation, mpv_error_string(result));
        exit(1);
    }
}

// A stable windowed size, fitted to the usable area of the current display.
static NSRect windowedPlaybackFrame(NSScreen *screen) {
    NSRect available = screen.visibleFrame;
    CGFloat width = MIN(available.size.width * 0.75, available.size.height * 0.75 * 16.0 / 9.0);
    CGFloat height = width * 9.0 / 16.0;
    return NSMakeRect(round(NSMidX(available)-width/2), round(NSMidY(available)-height/2), round(width), round(height));
}

@interface PlaybackWindow : NSWindow
@end
@implementation PlaybackWindow
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return YES; }
@end

@protocol PlaybackInput <NSObject>
- (void)command:(NSArray<NSString *> *)arguments;
- (void)playbackFailed:(NSString *)message;
@end

@interface VideoView : NSOpenGLView
@property mpv_render_context *renderer;
@property (weak) id<PlaybackInput> input;
@property NSTrackingArea *tracking;
@property BOOL titleDragging;
@property BOOL syntheticInputOnly;
@property NSUInteger frames;
@property NSUInteger colorfulFrames;
@property uint64_t firstHash;
@property BOOL moving;
@property NSString *snapshotPath;
@property BOOL captured;
@end

static void *resolveGL(void *context, const char *name) {
    static void *framework;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ framework = dlopen("/System/Library/Frameworks/OpenGL.framework/OpenGL", RTLD_NOW); });
    return framework ? dlsym(framework, name) : NULL;
}
static void redraw(void *context) {
    // mpv calls this on its own thread; AppKit and the GL context stay on main.
    VideoView *view = (__bridge VideoView *)context;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (view.renderer) [view setNeedsDisplay:YES];
    });
}

@implementation VideoView
- (BOOL)acceptsFirstResponder { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (void)updateTrackingAreas {
    if (self.tracking) [self removeTrackingArea:self.tracking];
    if (self.syntheticInputOnly) { [super updateTrackingAreas]; return; }
    self.tracking = [[NSTrackingArea alloc] initWithRect:NSZeroRect
        options:NSTrackingMouseMoved | NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect
        owner:self userInfo:nil];
    [self addTrackingArea:self.tracking];
    [super updateTrackingAreas];
}
- (NSPoint)logicalPoint:(NSEvent *)event {
    NSPoint point = [self convertPoint:event.locationInWindow fromView:nil];
    return NSMakePoint(point.x, self.bounds.size.height - point.y);
}
- (void)sendPointer:(NSEvent *)event {
    NSPoint point = [self logicalPoint:event];
    CGFloat scale = self.window.backingScaleFactor;
    [self.input command:@[@"mouse", [NSString stringWithFormat:@"%.0f", point.x*scale],
        [NSString stringWithFormat:@"%.0f", point.y*scale]]];
}
- (void)mouseMoved:(NSEvent *)event { [self sendPointer:event]; }
- (void)mouseEntered:(NSEvent *)event { [self sendPointer:event]; }
- (void)mouseExited:(NSEvent *)event { [self.input command:@[@"keypress", @"MOUSE_LEAVE"]]; }
- (void)mouseDown:(NSEvent *)event {
    [self.window makeFirstResponder:self];
    NSPoint point = [self logicalPoint:event];
    // AppKit receives traffic-light clicks before they reach the video view.
    self.titleDragging = !(self.window.styleMask & NSWindowStyleMaskFullScreen) && point.y < 52;
    if (self.titleDragging) { [self.window performWindowDragWithEvent:event]; return; }
    [self sendPointer:event];
    [self.input command:@[@"keydown", @"MBTN_LEFT"]];
}
- (void)mouseDragged:(NSEvent *)event { if (!self.titleDragging) [self sendPointer:event]; }
- (void)mouseUp:(NSEvent *)event {
    if (self.titleDragging) { self.titleDragging = NO; return; }
    [self sendPointer:event];
    [self.input command:@[@"keyup", @"MBTN_LEFT"]];
}
- (void)scrollWheel:(NSEvent *)event {
    [self sendPointer:event];
    if (event.scrollingDeltaY != 0) [self.input command:@[@"keypress", event.scrollingDeltaY > 0 ? @"WHEEL_UP" : @"WHEEL_DOWN"]];
}
- (void)keyDown:(NSEvent *)event {
    NSDictionary *keys = @{@123:@"LEFT", @124:@"RIGHT", @125:@"DOWN", @126:@"UP", @53:@"ESC", @36:@"ENTER", @49:@"SPACE"};
    NSString *key = keys[@(event.keyCode)] ?: event.charactersIgnoringModifiers;
    if (key.length) [self.input command:@[@"keypress", key]];
}
- (void)reshape {
    [super reshape];
    [self.openGLContext update];
    [self setNeedsDisplay:YES];
}
- (void)drawRect:(NSRect)dirty {
    if (!self.renderer) return;
    [self.openGLContext makeCurrentContext];
    NSRect pixels = [self convertRectToBacking:self.bounds];
    int width = (int)pixels.size.width, height = (int)pixels.size.height;
    if (width <= 0 || height <= 0) return;
    mpv_render_context_update(self.renderer);
    mpv_opengl_fbo fbo = { .fbo = 0, .w = width, .h = height, .internal_format = GL_RGBA8 };
    int flip = 1;
    mpv_render_param params[] = {
        { MPV_RENDER_PARAM_OPENGL_FBO, &fbo },
        { MPV_RENDER_PARAM_FLIP_Y, &flip }, { 0 }
    };
    int result = mpv_render_context_render(self.renderer, params);
    if (result < 0) { [self.input playbackFailed:[NSString stringWithUTF8String:mpv_error_string(result)]]; return; }
    self.frames++;
    // Only the explicit test reads pixels; normal playback avoids GPU readbacks.
    if (self.snapshotPath.length) {
        size_t length = (size_t)width * height * 4;
        unsigned char *data = malloc(length);
        glReadBuffer(GL_BACK);
        glPixelStorei(GL_PACK_ALIGNMENT, 1);
        glReadPixels(0, 0, width, height, GL_RGBA, GL_UNSIGNED_BYTE, data);
        NSUInteger colorful = 0;
        uint64_t hash = 1469598103934665603ULL;
        for (size_t i = 0; i < length; i += 4 * 31) {
            int low = MIN(data[i], MIN(data[i+1], data[i+2]));
            int high = MAX(data[i], MAX(data[i+1], data[i+2]));
            if (high - low > 50 && high > 90) colorful++;
            hash = (hash ^ data[i]) * 1099511628211ULL;
        }
        if (colorful > 100) {
            self.colorfulFrames++;
            if (!self.firstHash) self.firstHash = hash;
            else if (hash != self.firstHash) self.moving = YES;
            if (!self.captured && self.colorfulFrames > 20) {
                NSBitmapImageRep *image = [[NSBitmapImageRep alloc]
                    initWithBitmapDataPlanes:NULL pixelsWide:width pixelsHigh:height
                    bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
                    colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:width*4 bitsPerPixel:32];
                for (int y = 0; y < height; y++)
                    memcpy(image.bitmapData + (size_t)y*width*4, data + (size_t)(height-1-y)*width*4, width*4);
                NSData *png = [image representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                self.captured = [png writeToFile:self.snapshotPath atomically:NO];
            }
        }
        free(data);
    }
    [self.openGLContext flushBuffer];
    mpv_render_context_report_swap(self.renderer);
}
@end

@interface Prototype : NSObject <NSApplicationDelegate, NSWindowDelegate, PlaybackInput>
@property int failureCode;
@property BOOL hosted;
@property NSString *ipcSocketPath;
@property NSString *resourcesPath;
@property int rpcFd;
@property dispatch_source_t rpcReadSource;
@property dispatch_source_t termSignalSource;
@property NSMutableData *rpcReadBuffer;
@property NSTimeInterval lastStatusSentAt;
@property NSWindow *window;
@property NSView *surface;
@property VideoView *video;
@property mpv_handle *mpv;
@property NSTimer *timer;
@property BOOL testing;
@property NSString *reportPath;
@property NSMutableDictionary *results;
@property NSDate *started;
@property NSInteger phase;
@property BOOL enteredFullscreen;
@property BOOL leftFullscreen;
@property BOOL audioReady;
@property BOOL videoReady;
@property double position;
@property BOOL hasPosition;
@property double duration;
@property BOOL hasDuration;
@property double pausePosition;
@property BOOL paused;
@property double volume;
@property NSString *audioTrack;
@property NSString *subtitleTrack;
@property NSUInteger checkpointFrames;
@property BOOL testReady;
@property BOOL controlsReady;
@property NSString *spritePath;
@property BOOL stopping;
@property BOOL fullscreenTransition;
@property BOOL desiredFullscreen;
@end

@implementation Prototype
- (instancetype)init {
    self = [super init];
    if (self) {
        _rpcFd = -1;
        _rpcReadBuffer = [NSMutableData data];
    }
    return self;
}

- (void)sendJsonObject:(NSDictionary *)payload {
    if (self.rpcFd < 0 || !payload) return;
    NSError *error = nil;
    NSData *json = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&error];
    if (!json || error) return;
    NSMutableData *frame = [NSMutableData dataWithCapacity:json.length + 1];
    [frame appendData:json];
    [frame appendBytes:"\n" length:1];
    const uint8_t *bytes = frame.bytes;
    size_t remaining = frame.length;
    while (remaining > 0) {
        ssize_t written = write(self.rpcFd, bytes, remaining);
        if (written > 0) {
            bytes += written;
            remaining -= (size_t)written;
        } else if (written < 0 && errno == EINTR) {
            continue;
        } else if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            usleep(1000);
            continue;
        } else {
            break;
        }
    }
}

- (void)sendNotification:(NSString *)method params:(NSDictionary *)params {
    if (self.rpcFd < 0) return;
    [self sendJsonObject:@{
        @"jsonrpc": @"2.0",
        @"method": method,
        @"params": params ?: @{},
    }];
}

- (void)sendRpcResult:(id)requestId result:(NSDictionary *)result {
    if (self.rpcFd < 0 || !requestId) return;
    [self sendJsonObject:@{
        @"jsonrpc": @"2.0",
        @"id": requestId,
        @"result": result ?: @{ @"ok": @YES },
    }];
}

- (void)sendRpcError:(id)requestId code:(NSInteger)code message:(NSString *)message {
    if (self.rpcFd < 0 || !requestId) return;
    [self sendJsonObject:@{
        @"jsonrpc": @"2.0",
        @"id": requestId,
        @"error": @{
            @"code": @(code),
            @"message": message ?: @"RPC error",
        },
    }];
}

- (NSDictionary *)currentStatusDictionary {
    NSMutableDictionary *status = [NSMutableDictionary dictionary];
    status[@"pid"] = @(getpid());
    status[@"volume"] = @(self.volume);
    status[@"paused"] = self.paused ? @YES : @NO;
    status[@"fullscreen"] = (self.window.styleMask & NSWindowStyleMaskFullScreen) ? @YES : @NO;
    if (self.hasPosition && isfinite(self.position) && self.position >= 0) {
        status[@"positionSec"] = @(self.position);
    }
    if (self.hasDuration && isfinite(self.duration) && self.duration > 0) {
        status[@"durationSec"] = @(self.duration);
    }
    if (self.audioTrack.length) status[@"audioTrack"] = self.audioTrack;
    if (self.subtitleTrack.length) status[@"subtitleTrack"] = self.subtitleTrack;
    return status;
}

- (void)sendStatusForce:(BOOL)force {
    if (!self.hosted || self.rpcFd < 0) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (!force && (now - self.lastStatusSentAt) < 0.1) return;
    self.lastStatusSentAt = now;
    [self sendNotification:@"status" params:[self currentStatusDictionary]];
}

- (NSDictionary *)currentWindowStateDictionary {
    NSRect frame = self.window.frame;
    NSRect available = (self.window.screen ?: NSScreen.mainScreen).visibleFrame;
    return @{
        @"nativeWindowButtons": (![self.window standardWindowButton:NSWindowCloseButton].hidden &&
            ![self.window standardWindowButton:NSWindowCloseButton].superview.hidden) ? @YES : @NO,
        @"nativeToolbar": self.window.toolbar ? @YES : @NO,
        @"fullscreenToolbarAutoHides": (NSApp.currentSystemPresentationOptions & NSApplicationPresentationAutoHideToolbar) ? @YES : @NO,
        @"contentTopInset": @(NSMaxY(self.window.contentView.frame) - NSMaxY(self.window.contentLayoutRect)),
        @"fullscreen": (self.window.styleMask & NSWindowStyleMaskFullScreen) ? @YES : @NO,
        @"transitioning": self.fullscreenTransition ? @YES : @NO,
        @"x": @(frame.origin.x), @"y": @(frame.origin.y),
        @"width": @(frame.size.width), @"height": @(frame.size.height),
        @"screenX": @(available.origin.x), @"screenY": @(available.origin.y),
        @"screenWidth": @(available.size.width), @"screenHeight": @(available.size.height)
    };
}

- (BOOL)connectRpcSocket:(NSString *)socketPath {
    if (!socketPath.length) return NO;
    const char *pathStr = socketPath.UTF8String;
    if (strlen(pathStr) >= sizeof(((struct sockaddr_un *)0)->sun_path)) {
        fprintf(stderr, "IPC socket path too long: %s\n", pathStr);
        return NO;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        fprintf(stderr, "socket() failed: %s\n", strerror(errno));
        return NO;
    }
    int noSigPipe = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, sizeof(noSigPipe));
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, pathStr, sizeof(addr.sun_path) - 1);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        fprintf(stderr, "connect(%s) failed: %s\n", pathStr, strerror(errno));
        close(fd);
        return NO;
    }
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    self.rpcFd = fd;
    __weak typeof(self) weakSelf = self;
    self.rpcReadSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, (uintptr_t)fd, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.rpcReadSource, ^{
        [weakSelf drainRpcSocket];
    });
    dispatch_source_set_cancel_handler(self.rpcReadSource, ^{
        close(fd);
    });
    dispatch_resume(self.rpcReadSource);
    return YES;
}

- (void)drainRpcSocket {
    if (self.rpcFd < 0 || self.stopping) return;
    uint8_t chunk[4096];
    for (;;) {
        ssize_t n = read(self.rpcFd, chunk, sizeof(chunk));
        if (n > 0) {
            [self.rpcReadBuffer appendBytes:chunk length:(NSUInteger)n];
            if (self.rpcReadBuffer.length > kMaxRpcBufferBytes) {
                fprintf(stderr, "RPC frame exceeded maximum size\n");
                self.failureCode = 1;
                [self finish];
                return;
            }
        } else if (n == 0) {
            // Parent disconnected: exit cleanly so helper never leaks.
            [self finish];
            return;
        } else {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            [self finish];
            return;
        }
    }
    NSData *newline = [NSData dataWithBytes:"\n" length:1];
    for (;;) {
        NSRange range = [self.rpcReadBuffer rangeOfData:newline options:0 range:NSMakeRange(0, self.rpcReadBuffer.length)];
        if (range.location == NSNotFound) break;
        NSData *line = [self.rpcReadBuffer subdataWithRange:NSMakeRange(0, range.location)];
        [self.rpcReadBuffer replaceBytesInRange:NSMakeRange(0, range.location + 1) withBytes:NULL length:0];
        if (line.length > 0) {
            [self handleRpcLine:line];
            if (self.stopping) return;
        }
    }
}

- (NSString *)validatedTrackValue:(id)raw {
    if ([raw isKindOfClass:NSNumber.class]) {
        double v = [raw doubleValue];
        if (!isfinite(v) || v < 0 || floor(v) != v) return nil;
        return [NSString stringWithFormat:@"%lld", (long long)v];
    }
    if ([raw isKindOfClass:NSString.class]) {
        NSString *str = (NSString *)raw;
        if ([str isEqualToString:@"no"] || [str isEqualToString:@"auto"]) return str;
    }
    return nil;
}

- (void)handleRpcLine:(NSData *)line {
    NSError *error = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:line options:0 error:&error];
    if (error || ![parsed isKindOfClass:NSDictionary.class]) return;
    NSDictionary *msg = (NSDictionary *)parsed;
    if (![msg[@"jsonrpc"] isEqual:@"2.0"]) return;
    id requestId = msg[@"id"];
    if (requestId && ![requestId isKindOfClass:NSNumber.class] && ![requestId isKindOfClass:NSString.class]) {
        return;
    }
    NSString *method = [msg[@"method"] isKindOfClass:NSString.class] ? msg[@"method"] : nil;
    if (!method.length) {
        [self sendRpcError:requestId code:-32600 message:@"Invalid Request"];
        return;
    }
    id rawParams = msg[@"params"];
    NSDictionary *params = [rawParams isKindOfClass:NSDictionary.class] ? rawParams : @{};

    if ([method isEqualToString:@"load"]) {
        NSString *url = [params[@"url"] isKindOfClass:NSString.class] ? params[@"url"] : nil;
        if (!url.length) {
            [self sendRpcError:requestId code:-32602 message:@"Missing url"];
            return;
        }
        NSString *title = [params[@"title"] isKindOfClass:NSString.class] ? params[@"title"] : @"Movie";
        double start = 0;
        if ([params[@"start"] isKindOfClass:NSNumber.class]) {
            double candidate = [params[@"start"] doubleValue];
            if (isfinite(candidate) && candidate >= 0) start = candidate;
        }
        BOOL hasSprite = [[[NSFileManager defaultManager] attributesOfItemAtPath:(self.spritePath ?: @"") error:nil] fileSize] > 0;
        const char *spriteArgs[] = { "script-message", "lumex-sprite", hasSprite ? self.spritePath.UTF8String : "", NULL };
        mpv_command(self.mpv, spriteArgs);
        self.window.title = title;
        self.hasPosition = NO;
        self.hasDuration = NO;
        self.position = start;
        self.duration = 0;
        NSString *startStr = [NSString stringWithFormat:@"%g", start];
        mpv_set_property_string(self.mpv, "options/start", startStr.UTF8String);
        mpv_set_property_string(self.mpv, "options/force-media-title", title.UTF8String);
        const char *loadArgs[] = { "loadfile", url.UTF8String, "replace", NULL };
        int loadRes = mpv_command(self.mpv, loadArgs);
        if (loadRes < 0) {
            [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(loadRes)]];
            return;
        }
        int flag = 0;
        mpv_set_property(self.mpv, "pause", MPV_FORMAT_FLAG, &flag);
        [self.window deminiaturize:nil];
        [self.window makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"play"]) {
        int flag = 0;
        int res = mpv_set_property(self.mpv, "pause", MPV_FORMAT_FLAG, &flag);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"pause"]) {
        if ([params[@"paused"] isKindOfClass:NSNumber.class]) {
            int flag = [params[@"paused"] boolValue] ? 1 : 0;
            int res = mpv_set_property(self.mpv, "pause", MPV_FORMAT_FLAG, &flag);
            if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
            else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        } else {
            const char *args[] = { "cycle", "pause", NULL };
            int res = mpv_command(self.mpv, args);
            if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
            else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        }
        return;
    }

    if ([method isEqualToString:@"togglePause"]) {
        const char *args[] = { "cycle", "pause", NULL };
        int res = mpv_command(self.mpv, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"seek"]) {
        if (![params[@"positionSec"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid positionSec"];
            return;
        }
        double target = [params[@"positionSec"] doubleValue];
        if (!isfinite(target) || target < 0) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid positionSec"];
            return;
        }
        NSString *posStr = [NSString stringWithFormat:@"%g", target];
        const char *args[] = { "seek", posStr.UTF8String, "absolute", NULL };
        int res = mpv_command(self.mpv, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setAudioTrack"]) {
        NSString *val = [self validatedTrackValue:params[@"trackId"]];
        if (!val) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid audio trackId"];
            return;
        }
        int res = mpv_set_property_string(self.mpv, "aid", val.UTF8String);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setSubtitleTrack"]) {
        NSString *val = [self validatedTrackValue:params[@"trackId"]];
        if (!val) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid subtitle trackId"];
            return;
        }
        int res = mpv_set_property_string(self.mpv, "sid", val.UTF8String);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setFullscreen"]) {
        if (![params[@"fullscreen"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid fullscreen"];
            return;
        }
        int flag = [params[@"fullscreen"] boolValue] ? 1 : 0;
        int res = mpv_set_property(self.mpv, "fullscreen", MPV_FORMAT_FLAG, &flag);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"focus"]) {
        [self applicationShouldHandleReopen:NSApp hasVisibleWindows:self.window.visible];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"stop"]) {
        const char *args[] = { "stop", NULL };
        int res = mpv_command(self.mpv, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"getStatus"]) {
        [self sendRpcResult:requestId result:[self currentStatusDictionary]];
        return;
    }

    if ([method isEqualToString:@"getWindowState"]) {
        [self sendRpcResult:requestId result:[self currentWindowStateDictionary]];
        return;
    }

    if ([method isEqualToString:@"quit"]) {
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        dispatch_async(dispatch_get_main_queue(), ^{ [self finish]; });
        return;
    }

    [self sendRpcError:requestId code:-32601 message:@"Method not found"];
}

- (void)playbackFailed:(NSString *)message {
    fprintf(stderr, "Native playback failed: %s\n", message.UTF8String);
    self.failureCode = 1;
    exitStatus = 1;
    dispatch_async(dispatch_get_main_queue(), ^{ [self finish]; });
}
- (void)finish {
    [self shutdown];
    [NSApp terminate:nil];
}
- (void)command:(NSArray<NSString *> *)arguments {
    if (!self.mpv || self.stopping) return;
    const char **args = calloc(arguments.count + 1, sizeof(char *));
    for (NSUInteger i = 0; i < arguments.count; i++) args[i] = arguments[i].UTF8String;
    int result = mpv_command_async(self.mpv, 0, args);
    free(args);
    if (result < 0) [self playbackFailed:[NSString stringWithUTF8String:mpv_error_string(result)]];
}
- (void)testPointerAt:(NSPoint)point type:(NSEventType)type {
    NSEvent *event = [NSEvent mouseEventWithType:type
        location:[self.video convertPoint:NSMakePoint(point.x, self.video.bounds.size.height-point.y) toView:nil]
        modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
        windowNumber:self.window.windowNumber context:nil eventNumber:0 clickCount:1 pressure:1];
    if (type == NSEventTypeLeftMouseDown) [self.video mouseDown:event];
    else if (type == NSEventTypeLeftMouseUp) [self.video mouseUp:event];
    else [self.video mouseMoved:event];
}
- (NSPoint)testPlayPoint { return NSMakePoint(self.video.bounds.size.width/2, self.video.bounds.size.height/2); }
- (void)openFile:(id)sender {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = NO;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) {
        if (response == NSModalResponseOK) [self command:@[@"loadfile", panel.URL.path]];
    }];
}
- (void)pause:(id)sender { [self command:@[@"cycle", @"pause"]]; }
- (void)fullscreen:(id)sender { [self command:@[@"cycle", @"fullscreen"]]; }
- (void)updateHostState {
    if (!self.mpv || self.stopping) return;
    char *keys[] = { "scale", "focused" };
    mpv_node values[] = {
        { .format = MPV_FORMAT_DOUBLE, .u.double_ = self.window.backingScaleFactor },
        { .format = MPV_FORMAT_FLAG, .u.flag = self.window.keyWindow }
    };
    mpv_node_list map = { .num = 2, .keys = keys, .values = values };
    mpv_node state = { .format = MPV_FORMAT_NODE_MAP, .u.list = &map };
    check(mpv_set_property_async(self.mpv, 0, "user-data/lumex-host", MPV_FORMAT_NODE, &state), "publish host state");
}
- (void)windowDidBecomeKey:(NSNotification *)notification { [self updateHostState]; }
- (void)windowDidResignKey:(NSNotification *)notification { [self updateHostState]; }
- (void)windowDidChangeScreen:(NSNotification *)notification {
    if (self.hosted && !self.fullscreenTransition && !(self.window.styleMask & NSWindowStyleMaskFullScreen))
        [self.window setFrame:windowedPlaybackFrame(self.window.screen ?: NSScreen.mainScreen) display:YES];
}
- (void)windowDidChangeBackingProperties:(NSNotification *)notification { [self updateHostState]; }
- (void)applyFullscreen {
    if (!self.fullscreenTransition && self.desiredFullscreen != !!(self.window.styleMask & NSWindowStyleMaskFullScreen))
        [self.window toggleFullScreen:nil];
}
- (void)quitLumex:(id)sender {
    [self sendNotification:@"event" params:@{ @"type": @"quit-requested" }];
}
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSArray *args = NSProcessInfo.processInfo.arguments;
    self.testing = [args containsObject:@"--self-test"];
    self.results = [NSMutableDictionary dictionary];
    NSString *media = nil, *snapshot = nil, *title = nil, *startArg = nil;
    for (NSUInteger i = 1; i < args.count; i++) {
        if ([args[i] isEqual:@"--report"] && i+1 < args.count) self.reportPath = args[++i];
        else if ([args[i] isEqual:@"--sprite"] && i+1 < args.count) self.spritePath = args[++i];
        else if ([args[i] isEqual:@"--snapshot"] && i+1 < args.count) snapshot = args[++i];
        else if ([args[i] isEqual:@"--ipc-socket"] && i+1 < args.count) self.ipcSocketPath = args[++i];
        else if ([args[i] isEqual:@"--resources"] && i+1 < args.count) self.resourcesPath = args[++i];
        else if ([args[i] isEqual:@"--title"] && i+1 < args.count) title = args[++i];
        else if ([args[i] isEqual:@"--start"] && i+1 < args.count) startArg = args[++i];
        else if ([args[i] isEqual:@"--url"] && i+1 < args.count) media = args[++i];
        else if (![args[i] hasPrefix:@"-"]) media = args[i];
    }
    self.hosted = self.ipcSocketPath.length > 0;
    if (!self.hosted && !media) media = [NSBundle.mainBundle pathForResource:@"sdr-fixture" ofType:@"mp4"];

    if (self.hosted) {
        if (![self connectRpcSocket:self.ipcSocketPath]) {
            exitStatus = 1;
            [NSApp terminate:nil];
            return;
        }
        signal(SIGTERM, SIG_IGN);
        __weak typeof(self) weakSelf = self;
        self.termSignalSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(self.termSignalSource, ^{ [weakSelf finish]; });
        dispatch_resume(self.termSignalSource);
        NSMenu *menu = [NSMenu new];
        NSMenuItem *appItem = [menu addItemWithTitle:@"Lumex" action:nil keyEquivalent:@""];
        appItem.submenu = [NSMenu new];
        [appItem.submenu addItemWithTitle:@"Quit Lumex" action:@selector(quitLumex:) keyEquivalent:@"q"].target = self;
        NSApp.mainMenu = menu;
    } else {
        NSMenu *menu = [NSMenu new];
        NSMenuItem *appItem = [menu addItemWithTitle:@"Prototype" action:nil keyEquivalent:@""];
        appItem.submenu = [NSMenu new];
        [appItem.submenu addItemWithTitle:@"Open Local Video…" action:@selector(openFile:) keyEquivalent:@"o"].target = self;
        [appItem.submenu addItemWithTitle:@"Play / Pause" action:@selector(pause:) keyEquivalent:@" "].target = self;
        [appItem.submenu addItemWithTitle:@"Fullscreen" action:@selector(fullscreen:) keyEquivalent:@"f"].target = self;
        [appItem.submenu addItem:[NSMenuItem separatorItem]];
        [appItem.submenu addItemWithTitle:@"Quit Prototype" action:@selector(terminate:) keyEquivalent:@"q"];
        NSApp.mainMenu = menu;
    }

    NSScreen *launchScreen = NSApp.keyWindow.screen ?: NSScreen.mainScreen;
    self.window = [[PlaybackWindow alloc] initWithContentRect:NSMakeRect(0, 0, 800, 450)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskFullSizeContentView | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
        backing:NSBackingStoreBuffered defer:NO];
    self.window.title = title ?: @"Lumex Playback";
    self.window.delegate = self;
    self.window.releasedWhenClosed = NO;
    self.window.acceptsMouseMovedEvents = YES;
    self.window.minSize = NSMakeSize(400, 250);
    self.window.opaque = NO;
    self.window.backgroundColor = NSColor.clearColor;
    self.window.titleVisibility = NSWindowTitleHidden;
    self.window.titlebarAppearsTransparent = YES;
    self.window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    // A native toolbar gives AppKit ownership of the window controls and glass.
    self.window.toolbar = [[NSToolbar alloc] initWithIdentifier:@"LumexPlaybackToolbar"];
    self.window.toolbarStyle = NSWindowToolbarStyleUnifiedCompact;
    self.window.hasShadow = YES;
    self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    NSOpenGLPixelFormatAttribute attributes[] = {
        NSOpenGLPFAOpenGLProfile, NSOpenGLProfileVersion3_2Core,
        NSOpenGLPFADoubleBuffer, NSOpenGLPFAAccelerated, NSOpenGLPFAColorSize, 24, 0
    };
    NSOpenGLPixelFormat *format = [[NSOpenGLPixelFormat alloc] initWithAttributes:attributes];
    if (!format) { fprintf(stderr, "No native OpenGL pixel format\n"); exit(1); }
    self.video = [[VideoView alloc] initWithFrame:NSMakeRect(0, 0, 800, 450) pixelFormat:format];
    self.video.wantsBestResolutionOpenGLSurface = YES;
    self.video.input = self;
    self.video.syntheticInputOnly = self.testing;
    self.video.snapshotPath = snapshot;
    self.surface = [[NSView alloc] initWithFrame:self.video.frame];
    self.surface.wantsLayer = YES;
    self.surface.layer.backgroundColor = NSColor.blackColor.CGColor;
    self.surface.layer.cornerRadius = 0;
    self.surface.layer.masksToBounds = NO;
    self.video.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [self.surface addSubview:self.video];
    self.window.contentView = self.surface;
    [self.window makeFirstResponder:self.video];
    if (self.hosted) [self.window setFrame:windowedPlaybackFrame(launchScreen) display:NO];
    else [self.window center];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self.video.openGLContext makeCurrentContext];
    GLint vsync = 1;
    [self.video.openGLContext setValues:&vsync forParameter:NSOpenGLContextParameterSwapInterval];

    self.mpv = mpv_create();
    if (!self.mpv) { fprintf(stderr, "Could not create libmpv\n"); exit(1); }
    check(mpv_set_option_string(self.mpv, "config", "no"), "disable user config");
    // Untrusted movies must not load scripts, sidecars, playlists or external references.
    for (NSString *option in @[@"load-scripts", @"ytdl", @"access-references", @"load-unsafe-playlists", @"sub-auto", @"audio-file-auto", @"cover-art-auto"]) {
        check(mpv_set_option_string(self.mpv, option.UTF8String, "no"), "restrict media loading");
    }
    check(mpv_set_option_string(self.mpv, "vo", "libmpv"), "select render API");
    check(mpv_set_option_string(self.mpv, "hwdec", "auto-safe"), "hardware decoder");
    check(mpv_set_option_string(self.mpv, "keep-open", "yes"), "keep the last frame visible");
    const char *savedVolume = self.hosted ? getenv("GW_PLAYBACK_VOLUME") : NULL;
    const char *volume = self.testing ? "3" : (savedVolume ?: "15");
    self.volume = strtod(volume, NULL);
    check(mpv_set_option_string(self.mpv, "volume", volume), "volume");
    NSString *resources = self.resourcesPath ?: NSBundle.mainBundle.resourcePath;
    if (resources.length) {
        NSString *adapter = [resources stringByAppendingPathComponent:@"host-controls.lua"];
        NSString *controls = [resources stringByAppendingPathComponent:@"lumex-controls.lua"];
        check(mpv_set_option_string(self.mpv, "scripts", adapter.UTF8String), "load Lumex controls adapter");
        NSString *opts = [@"lumex-host-controls=" stringByAppendingString:controls];
        if (self.spritePath.length && [[[NSFileManager defaultManager] attributesOfItemAtPath:self.spritePath error:nil] fileSize] > 0)
            opts = [opts stringByAppendingFormat:@",lumex_sprite=%@", self.spritePath];
        check(mpv_set_option_string(self.mpv, "script-opts", opts.UTF8String), "production controls path");
    }
    check(mpv_set_option_string(self.mpv, "osc", "no"), "disable native OSC");
    check(mpv_set_option_string(self.mpv, "osd-bar", "no"), "disable native bars");
    check(mpv_set_option_string(self.mpv, "video-osd", "yes"), "enable Lua overlays");
    check(mpv_set_option_string(self.mpv, "input-default-bindings", "yes"), "keyboard bindings");
    check(mpv_set_option_string(self.mpv, "demuxer-mkv-subtitle-preroll", "yes"), "subtitle preroll");
    check(mpv_set_option_string(self.mpv, "demuxer-mkv-subtitle-preroll-secs", "10"), "subtitle preroll secs");
    if (self.hosted) {
        check(mpv_set_option_string(self.mpv, "idle", "yes"), "reuse core");
        check(mpv_set_option_string(self.mpv, "keep-open", "no"), "report EOF");
        if (startArg.length) check(mpv_set_option_string(self.mpv, "start", startArg.UTF8String), "resume time");
        if (title.length) check(mpv_set_option_string(self.mpv, "force-media-title", title.UTF8String), "movie title");
        // The current native GL surface is SDR. Do not tag it as HDR output.
        check(mpv_set_option_string(self.mpv, "target-trc", "srgb"), "SDR transfer");
        check(mpv_set_option_string(self.mpv, "target-prim", "bt.709"), "SDR primaries");
    }
    check(mpv_initialize(self.mpv), "initialize libmpv");
    mpv_request_log_messages(self.mpv, "warn");
    mpv_opengl_init_params gl = { .get_proc_address = resolveGL };
    mpv_render_param params[] = {
        { MPV_RENDER_PARAM_API_TYPE, MPV_RENDER_API_TYPE_OPENGL },
        { MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &gl }, { 0 }
    };
    mpv_render_context *renderer = NULL;
    check(mpv_render_context_create(&renderer, self.mpv, params), "create GL renderer");
    self.video.renderer = renderer;
    mpv_render_context_set_update_callback(renderer, redraw, (__bridge void *)self.video);
    // Observe asynchronously: no blocking core API calls on the render thread.
    check(mpv_observe_property(self.mpv, 1, self.hosted ? "playback-time" : "time-pos", MPV_FORMAT_DOUBLE), "observe time");
    check(mpv_observe_property(self.mpv, 2, "audio-out-params", MPV_FORMAT_NODE), "observe audio");
    check(mpv_observe_property(self.mpv, 3, "video-out-params", MPV_FORMAT_NODE), "observe video");
    check(mpv_observe_property(self.mpv, 4, "pause", MPV_FORMAT_FLAG), "observe pause");
    check(mpv_observe_property(self.mpv, 5, "fullscreen", MPV_FORMAT_FLAG), "observe fullscreen");
    if (self.hosted) {
        check(mpv_observe_property(self.mpv, 6, "duration", MPV_FORMAT_DOUBLE), "observe duration");
        check(mpv_observe_property(self.mpv, 7, "aid", MPV_FORMAT_STRING), "observe audio track");
        check(mpv_observe_property(self.mpv, 9, "volume", MPV_FORMAT_DOUBLE), "observe volume");
        check(mpv_observe_property(self.mpv, 8, "sid", MPV_FORMAT_STRING), "observe subtitle track");
    }
    [self updateHostState];
    self.started = NSDate.date;
    self.timer = [NSTimer timerWithTimeInterval:0.03 target:self selector:@selector(tick:) userInfo:nil repeats:YES];
    [NSRunLoop.mainRunLoop addTimer:self.timer forMode:NSRunLoopCommonModes];
    if (self.hosted) {
        [self sendNotification:@"ready" params:@{ @"pid": @(getpid()) }];
    }
    if (media) [self command:@[@"loadfile", media]];
    else if (!self.hosted) [self openFile:nil];
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
    [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
    [app activateIgnoringOtherApps:YES];
    return NO;
}
- (BOOL)application:(NSApplication *)app openFile:(NSString *)filename {
    if (!self.mpv || self.hosted) return NO;
    [self command:@[@"loadfile", filename]];
    return YES;
}
- (NSApplicationPresentationOptions)window:(NSWindow *)window
        willUseFullScreenPresentationOptions:(NSApplicationPresentationOptions)options {
    // Detach the native toolbar in fullscreen so it only appears with the menu
    // bar at the screen edge, rather than covering the top of the movie.
    return (options & ~(NSApplicationPresentationHideMenuBar | NSApplicationPresentationHideDock))
        | NSApplicationPresentationFullScreen | NSApplicationPresentationAutoHideMenuBar
        | NSApplicationPresentationAutoHideDock | NSApplicationPresentationAutoHideToolbar;
}
- (void)windowWillEnterFullScreen:(NSNotification *)notification { self.fullscreenTransition = YES; }
- (void)windowWillExitFullScreen:(NSNotification *)notification { self.fullscreenTransition = YES; }
- (void)windowDidEnterFullScreen:(NSNotification *)notification {
    self.surface.layer.cornerRadius = 0;
    self.enteredFullscreen = YES;
    self.fullscreenTransition = NO;
    [self command:@[@"set", @"fullscreen", @"yes"]];
    [self sendStatusForce:YES];
}
- (void)windowDidExitFullScreen:(NSNotification *)notification {
    self.surface.layer.cornerRadius = 0;
    self.leftFullscreen = YES;
    self.fullscreenTransition = NO;
    if (self.hosted) [self.window setFrame:windowedPlaybackFrame(self.window.screen ?: NSScreen.mainScreen) display:YES];
    [self command:@[@"set", @"fullscreen", @"no"]];
    [self sendStatusForce:YES];
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender { return YES; }
- (void)tick:(NSTimer *)timer {
    if (self.stopping) return;
    for (;;) {
        mpv_event *event = mpv_wait_event(self.mpv, 0);
        if (event->event_id == MPV_EVENT_NONE) break;
        if (event->event_id == MPV_EVENT_LOG_MESSAGE) {
            mpv_event_log_message *log = event->data;
            fprintf(stderr, "[%s] %s", log->prefix, log->text);
        }
        if (self.hosted && event->event_id == MPV_EVENT_START_FILE) {
            self.hasPosition = NO;
            self.hasDuration = NO;
            [self sendNotification:@"event" params:@{ @"type": @"start-file" }];
        }
        if (self.hosted && event->event_id == MPV_EVENT_FILE_LOADED) {
            [self command:@[@"set", @"fullscreen", @"yes"]];
            [self sendNotification:@"event" params:@{ @"type": @"file-loaded" }];
            [self sendStatusForce:YES];
        }
        if (event->event_id == MPV_EVENT_SHUTDOWN) { [self finish]; return; }
        if (event->event_id == MPV_EVENT_CLIENT_MESSAGE) {
            mpv_event_client_message *message = event->data;
            if (self.hosted && message->num_args == 1 && !strcmp(message->args[0], "lumex-host-focus"))
                [self applicationShouldHandleReopen:NSApp hasVisibleWindows:self.window.visible];
            if (message->num_args == 1 && !strcmp(message->args[0], "lumex-host-ready")) self.controlsReady = YES;
            if (message->num_args == 2 && !strcmp(message->args[0], "lumex-host-cursor")) {
                NSPoint point = [self.video convertPoint:self.window.mouseLocationOutsideOfEventStream fromView:nil];
                BOOL hide = !strcmp(message->args[1], "always") && self.window.isKeyWindow
                    && NSPointInRect(point, self.video.bounds);
                [NSCursor setHiddenUntilMouseMoves:hide];
            }
            if (message->num_args == 2 && !strcmp(message->args[0], "lumex-host-window")) {
                if (!strcmp(message->args[1], "minimize")) [self.window miniaturize:nil];
                else [self applicationShouldHandleReopen:NSApp hasVisibleWindows:NO];
            }
        }
        if (event->event_id == MPV_EVENT_PROPERTY_CHANGE) {
            mpv_event_property *property = event->data;
            if (event->reply_userdata == 1 && property->format == MPV_FORMAT_DOUBLE) {
                self.position = *(double *)property->data;
                self.hasPosition = YES;
                [self sendStatusForce:NO];
            }
            if (event->reply_userdata == 2 && property->format == MPV_FORMAT_NODE) self.audioReady = YES;
            if (event->reply_userdata == 3 && property->format == MPV_FORMAT_NODE) self.videoReady = YES;
            if (event->reply_userdata == 4 && property->format == MPV_FORMAT_FLAG) {
                self.paused = *(int *)property->data;
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 5 && property->format == MPV_FORMAT_FLAG) {
                self.desiredFullscreen = *(int *)property->data;
                [self applyFullscreen];
            }
            if (event->reply_userdata == 6 && property->format == MPV_FORMAT_DOUBLE) {
                self.duration = *(double *)property->data;
                self.hasDuration = YES;
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 7 && property->format == MPV_FORMAT_STRING && *(char **)property->data) {
                self.audioTrack = [NSString stringWithUTF8String:*(char **)property->data];
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 9 && property->format == MPV_FORMAT_DOUBLE) {
                self.volume = *(double *)property->data;
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 8 && property->format == MPV_FORMAT_STRING && *(char **)property->data) {
                self.subtitleTrack = [NSString stringWithUTF8String:*(char **)property->data];
                [self sendStatusForce:YES];
            }
        }
        if (event->event_id == MPV_EVENT_END_FILE) {
            mpv_event_end_file *end = (mpv_event_end_file *)event->data;
            if (self.hosted) {
                NSString *reason = @"unknown";
                switch (end->reason) {
                    case MPV_END_FILE_REASON_EOF: reason = @"eof"; break;
                    case MPV_END_FILE_REASON_STOP: reason = @"stop"; break;
                    case MPV_END_FILE_REASON_QUIT: reason = @"quit"; break;
                    case MPV_END_FILE_REASON_ERROR: reason = @"error"; break;
                    case MPV_END_FILE_REASON_REDIRECT: reason = @"redirect"; break;
                }
                NSMutableDictionary *payload = [NSMutableDictionary dictionaryWithObjectsAndKeys:
                    @"end-file", @"type", reason, @"reason", nil];
                if (end->error < 0) {
                    payload[@"error"] = [NSString stringWithUTF8String:mpv_error_string(end->error)];
                }
                [self sendNotification:@"event" params:payload];
            }
            if (self.hosted && end->reason == MPV_END_FILE_REASON_EOF)
                [self.window orderOut:nil];
            if (end->error < 0) {
                fprintf(stderr, "Playback failed: %s\n", mpv_error_string(end->error));
                exitStatus = 1;
                self.failureCode = 1;
                [self finish];
                return;
            }
        }
    }
    if (!self.testing) return;
    // Font/script startup is outside the interaction test timeline.
    if (!self.testReady) {
        if (!self.controlsReady || self.position < 0.6 || self.video.colorfulFrames < 15) return;
        self.testReady = YES;
        self.started = NSDate.date;
    }
    double elapsed = -self.started.timeIntervalSinceNow;
    if (self.phase == 0 && elapsed > 2) {
        self.results[@"luaControlsLoaded"] = @(self.controlsReady);
        self.results[@"initialVideo"] = @(self.video.colorfulFrames > 10 && self.video.moving);
        self.results[@"audioOutputConfigured"] = @(self.audioReady);
        self.results[@"playbackClockAdvances"] = @(self.position > 0.5);
        [self.window setContentSize:NSMakeSize(960, 540)];
        self.checkpointFrames = self.video.colorfulFrames;
        self.phase++;
    } else if (self.phase == 1 && elapsed > 3) {
        self.results[@"rendersAfterResize"] = @(self.video.colorfulFrames > self.checkpointFrames + 5);
        [self testPointerAt:NSMakePoint(46, 26) type:NSEventTypeMouseMoved];
        self.phase++;
    } else if (self.phase == 2 && elapsed > 3.2) {
        NSButton *minimize = [self.window standardWindowButton:NSWindowMiniaturizeButton];
        self.results[@"nativeWindowButtons"] = @(!minimize.hidden && !minimize.superview.hidden);
        [minimize performClick:nil];
        self.phase++;
    } else if (self.phase == 3 && elapsed > 3.4) {
        // Native minimize was dispatched through the standard AppKit button.
        self.phase++;
    } else if (self.phase == 4 && elapsed > 4) {
        self.results[@"minimized"] = @(self.window.miniaturized);
        [self applicationShouldHandleReopen:NSApp hasVisibleWindows:NO];
        self.phase++;
    } else if (self.phase == 5 && elapsed > 5) {
        self.results[@"reopenRestoresWindow"] = @(!self.window.miniaturized && self.window.keyWindow);
        [self fullscreen:nil];
        self.phase++;
    } else if (self.phase == 6 && elapsed > 7) {
        self.results[@"enteredFullscreen"] = @(self.enteredFullscreen);
        if (self.window.styleMask & NSWindowStyleMaskFullScreen) [self fullscreen:nil];
        self.phase++;
    } else if (self.phase == 7 && elapsed > 9 && self.leftFullscreen) {
        [self testPointerAt:self.testPlayPoint type:NSEventTypeMouseMoved];
        self.phase++;
    } else if (self.phase == 8 && elapsed > 9.2) {
        [self testPointerAt:self.testPlayPoint type:NSEventTypeLeftMouseDown];
        self.phase++;
    } else if (self.phase == 9 && elapsed > 9.4) {
        [self testPointerAt:self.testPlayPoint type:NSEventTypeLeftMouseUp];
        self.phase++;
    } else if (self.phase == 10 && elapsed > 9.8) {
        self.results[@"luaPlayButtonPauses"] = @(self.paused);
        self.pausePosition = self.position;
        self.phase++;
    } else if (self.phase == 11 && elapsed > 10.8) {
        self.results[@"pausePreservesPosition"] = @(self.paused && fabs(self.position-self.pausePosition) < 0.15);
        [self testPointerAt:NSMakePoint(100, 100) type:NSEventTypeMouseMoved];
        self.phase++;
    } else if (self.phase == 12 && elapsed > 11) {
        [self testPointerAt:self.testPlayPoint type:NSEventTypeMouseMoved];
        self.phase++;
    } else if (self.phase == 13 && elapsed > 11.2) {
        [self testPointerAt:self.testPlayPoint type:NSEventTypeLeftMouseDown];
        self.checkpointFrames = self.video.colorfulFrames;
        self.phase++;
    } else if (self.phase == 14 && elapsed > 11.4) {
        [self testPointerAt:self.testPlayPoint type:NSEventTypeLeftMouseUp];
        self.phase++;
    } else if (self.phase == 15 && elapsed > 13.5) {
        self.results[@"nativeWindowFrame"] = @((self.window.styleMask & NSWindowStyleMaskTitled) && (self.window.styleMask & NSWindowStyleMaskFullSizeContentView));
        self.results[@"exitedFullscreen"] = @(self.leftFullscreen);
        self.results[@"rendersAfterResume"] = @(self.video.colorfulFrames > self.checkpointFrames + 5 && self.position > self.pausePosition + 0.5);
        self.results[@"videoOutputConfigured"] = @(self.videoReady);
        self.results[@"snapshotWritten"] = @(self.video.captured);
        BOOL passed = YES;
        for (NSNumber *result in self.results.allValues) passed &= result.boolValue;
        NSData *json = [NSJSONSerialization dataWithJSONObject:self.results options:NSJSONWritingPrettyPrinted error:nil];
        if (self.reportPath) [json writeToFile:self.reportPath atomically:YES];
        puts([[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String);
        exitStatus = passed ? 0 : 1;
        [self finish];
    }
}
- (void)windowWillClose:(NSNotification *)notification {
    if (self.hosted) [self finish];
}
- (void)applicationWillTerminate:(NSNotification *)notification { [self shutdown]; }
- (void)shutdown {
    if (self.stopping) return;
    self.stopping = YES;
    [self.timer invalidate];
    self.timer = nil;
    if (self.termSignalSource) {
        dispatch_source_cancel(self.termSignalSource);
        self.termSignalSource = nil;
    }
    if (self.rpcReadSource) {
        dispatch_source_cancel(self.rpcReadSource);
        self.rpcReadSource = nil;
        self.rpcFd = -1;
    } else if (self.rpcFd >= 0) {
        close(self.rpcFd);
        self.rpcFd = -1;
    }
    if (self.video.renderer) {
        [self.video.openGLContext makeCurrentContext];
        mpv_render_context_set_update_callback(self.video.renderer, NULL, NULL);
        mpv_render_context_free(self.video.renderer);
        self.video.renderer = NULL;
    }
    if (self.mpv) { mpv_terminate_destroy(self.mpv); self.mpv = NULL; }
    if (self.window) {
        self.window.delegate = nil;
        [self.window close];
    }
}
@end

int main(int argc, const char **argv) {
    signal(SIGPIPE, SIG_IGN);
    BOOL hosted = NO;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--verify-sandbox-deny") == 0 && i + 1 < argc) {
            // Security regression helper: attempts open() only, never reads contents.
            int fd = open(argv[i + 1], O_RDONLY);
            if (fd >= 0) {
                close(fd);
                puts("ALLOWED");
                return 1;
            }
            int err = errno;
            if (err == EPERM) {
                puts("EPERM");
                return 0;
            }
            printf("ERRNO=%d (%s)\n", err, strerror(err));
            return 2;
        }
        if (strcmp(argv[i], "--ipc-socket") == 0) {
            hosted = YES;
        }
    }
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:hosted ? NSApplicationActivationPolicyAccessory : NSApplicationActivationPolicyRegular];
        Prototype *delegate = [Prototype new];
        app.delegate = delegate;
        [app run];
    }
    return exitStatus;
}
