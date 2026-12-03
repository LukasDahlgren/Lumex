#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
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

@interface VideoView : NSView
@property (weak) id<PlaybackInput> input;
@property NSTrackingArea *tracking;
@property BOOL titleDragging;
@property BOOL syntheticInputOnly;
@property NSUInteger frames;
@property NSUInteger colorfulFrames;
@property BOOL moving;
@property NSString *snapshotPath;
@property BOOL captured;
@end

@implementation VideoView
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self) {
        self.wantsLayer = YES;
        self.layerContentsRedrawPolicy = NSViewLayerContentsRedrawDuringViewResize;
    }
    return self;
}
- (CALayer *)makeBackingLayer {
    CAMetalLayer *metal = [CAMetalLayer layer];
    metal.wantsExtendedDynamicRangeContent = YES;
    return metal;
}
- (void)viewDidChangeBackingProperties {
    [super viewDidChangeBackingProperties];
    if (self.window) self.layer.contentsScale = self.window.backingScaleFactor;
}
- (void)setFrameSize:(NSSize)newSize {
    [super setFrameSize:newSize];
    if (self.window) self.layer.contentsScale = self.window.backingScaleFactor;
}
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
@property (weak) NSWindow *styledWindow;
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
@property BOOL legacyOsd;
@property BOOL mpvFullscreen;
@property BOOL muted;
@property BOOL seekable;
@property BOOL buffering;
@property NSInteger bufferPercent;
@property double subScale;
@property double subBrightness;
@property NSString *mediaTitle;
@property NSArray<NSDictionary *> *trackList;
@property NSTimeInterval lastWindowStateSentAt;
@property (weak) NSWindow *observedWindow;
@end

@implementation Prototype
- (instancetype)init {
    self = [super init];
    if (self) {
        _rpcFd = -1;
        _rpcReadBuffer = [NSMutableData data];
        _subScale = 1.0;
        _subBrightness = 100.0;
        _seekable = YES;
        _bufferPercent = -1;
        _trackList = @[];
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

- (BOOL)isWindowFullscreen:(NSWindow *)win {
    if (self.mpvFullscreen) return YES;
    return win ? !!(win.styleMask & NSWindowStyleMaskFullScreen) : NO;
}

- (NSDictionary *)currentStatusDictionary {
    NSWindow *win = [self activeWindow];
    NSMutableDictionary *status = [NSMutableDictionary dictionary];
    status[@"pid"] = @(getpid());
    status[@"volume"] = @(self.volume);
    status[@"mute"] = self.muted ? @YES : @NO;
    status[@"paused"] = self.paused ? @YES : @NO;
    status[@"seekable"] = self.seekable ? @YES : @NO;
    status[@"fullscreen"] = [self isWindowFullscreen:win] ? @YES : @NO;
    status[@"buffering"] = self.buffering ? @YES : @NO;
    if (self.bufferPercent >= 0) status[@"bufferPercent"] = @(self.bufferPercent);
    if (isfinite(self.subScale) && self.subScale > 0) status[@"subScale"] = @(self.subScale);
    if (isfinite(self.subBrightness) && self.subBrightness > 0) status[@"subBrightness"] = @(self.subBrightness);
    if (self.mediaTitle.length) status[@"mediaTitle"] = self.mediaTitle;
    if (self.hasPosition && isfinite(self.position) && self.position >= 0) {
        status[@"positionSec"] = @(self.position);
    }
    if (self.hasDuration && isfinite(self.duration) && self.duration > 0) {
        status[@"durationSec"] = @(self.duration);
    }
    if (self.audioTrack.length) status[@"audioTrack"] = self.audioTrack;
    if (self.subtitleTrack.length) status[@"subtitleTrack"] = self.subtitleTrack;
    if (self.trackList.count > 0) status[@"tracks"] = self.trackList;
    return status;
}

- (void)sendStatusForce:(BOOL)force {
    if (!self.hosted || self.rpcFd < 0) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (!force && (now - self.lastStatusSentAt) < 0.06) return;
    self.lastStatusSentAt = now;
    [self sendNotification:@"status" params:[self currentStatusDictionary]];
}

- (NSWindow *)activeWindow {
    return self.window ?: NSApp.keyWindow ?: NSApp.mainWindow ?: NSApp.windows.firstObject;
}

- (NSDictionary *)currentWindowStateDictionary {
    NSWindow *win = [self activeWindow];
    BOOL fullscreen = [self isWindowFullscreen:win];
    if (win && !fullscreen && (win.styleMask & NSWindowStyleMaskTitled) && !win.toolbar) {
        [self styleWindow:win];
    }
    NSRect frame = win ? win.frame : NSZeroRect;
    NSScreen *screen = win.screen ?: NSScreen.mainScreen;
    NSRect available = screen ? screen.visibleFrame : NSZeroRect;
    NSScreen *primary = NSScreen.screens.firstObject ?: screen;
    CGFloat primaryHeight = primary ? primary.frame.size.height : available.size.height;
    CGFloat boundsX = round(frame.origin.x);
    CGFloat boundsY = round(primaryHeight - (frame.origin.y + frame.size.height));
    BOOL nativeFs = win ? !!(win.styleMask & NSWindowStyleMaskFullScreen) : NO;
    BOOL visible = win ? (win.isVisible && !win.isMiniaturized) : NO;
    BOOL miniaturized = win ? win.isMiniaturized : NO;
    BOOL focused = win ? (win.isKeyWindow || NSApp.isActive) : NO;
    NSButton *closeBtn = win ? [win standardWindowButton:NSWindowCloseButton] : nil;
    return @{
        @"nativeWindowButtons": (closeBtn && !closeBtn.hidden && !closeBtn.superview.hidden) ? @YES : @NO,
        @"nativeToolbar": win.toolbar ? @YES : @NO,
        @"fullscreenToolbarAutoHides": (fullscreen || (NSApp.currentSystemPresentationOptions & NSApplicationPresentationAutoHideToolbar)) ? @YES : @NO,
        @"contentTopInset": win ? @(NSMaxY(win.contentView.frame) - NSMaxY(win.contentLayoutRect)) : @0,
        @"fullscreen": fullscreen ? @YES : @NO,
        @"borderlessFullscreen": (fullscreen && !nativeFs) ? @YES : @NO,
        @"transitioning": self.fullscreenTransition ? @YES : @NO,
        @"visible": visible ? @YES : @NO,
        @"miniaturized": miniaturized ? @YES : @NO,
        @"focused": focused ? @YES : @NO,
        @"boundsX": @(boundsX), @"boundsY": @(boundsY),
        @"boundsWidth": @(round(frame.size.width)), @"boundsHeight": @(round(frame.size.height)),
        @"x": @(frame.origin.x), @"y": @(frame.origin.y),
        @"width": @(frame.size.width), @"height": @(frame.size.height),
        @"screenX": @(available.origin.x), @"screenY": @(available.origin.y),
        @"screenWidth": @(available.size.width), @"screenHeight": @(available.size.height)
    };
}

- (void)sendWindowStateForce:(BOOL)force {
    if (!self.hosted || self.rpcFd < 0) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (!force && (now - self.lastWindowStateSentAt) < 0.016) return;
    self.lastWindowStateSentAt = now;
    [self sendNotification:@"window-state" params:[self currentWindowStateDictionary]];
}

- (void)onObservedWindowChanged:(NSNotification *)notification {
    NSWindow *win = [self activeWindow];
    if (win && ![self isWindowFullscreen:win] && (win.styleMask & NSWindowStyleMaskTitled) && !win.toolbar) {
        [self styleWindow:win];
    }
    BOOL force = ![notification.name isEqualToString:NSWindowDidMoveNotification] &&
                 ![notification.name isEqualToString:NSWindowDidResizeNotification];
    [self sendWindowStateForce:force];
}

- (void)attachWindowObservers:(NSWindow *)win {
    if (!self.hosted || !win || win == self.observedWindow) return;
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    if (self.observedWindow) {
        [nc removeObserver:self name:nil object:self.observedWindow];
    }
    self.observedWindow = win;
    for (NSNotificationName name in @[
        NSWindowDidMoveNotification,
        NSWindowDidResizeNotification,
        NSWindowDidMiniaturizeNotification,
        NSWindowDidDeminiaturizeNotification,
        NSWindowDidBecomeKeyNotification,
        NSWindowDidResignKeyNotification,
        NSWindowDidChangeScreenNotification,
        NSWindowWillCloseNotification,
    ]) {
        [nc addObserver:self selector:@selector(onObservedWindowChanged:) name:name object:win];
    }
    [self sendWindowStateForce:YES];
}

- (NSArray<NSDictionary *> *)parseTrackListNode:(const mpv_node *)node {
    if (!node || node->format != MPV_FORMAT_NODE_ARRAY || !node->u.list) return @[];
    NSMutableArray<NSDictionary *> *tracks = [NSMutableArray array];
    int count = node->u.list->num;
    if (count > 128) count = 128;
    for (int i = 0; i < count; i++) {
        const mpv_node *item = &node->u.list->values[i];
        if (item->format != MPV_FORMAT_NODE_MAP || !item->u.list) continue;
        NSString *type = nil, *title = nil, *lang = nil, *codec = nil, *channels = nil;
        int64_t trackId = -1;
        BOOL selected = NO, isDefault = NO, forced = NO;
        for (int j = 0; j < item->u.list->num; j++) {
            const char *k = item->u.list->keys[j];
            const mpv_node *v = &item->u.list->values[j];
            if (!k) continue;
            if (!strcmp(k, "type") && v->format == MPV_FORMAT_STRING && v->u.string)
                type = [NSString stringWithUTF8String:v->u.string];
            else if (!strcmp(k, "id") && v->format == MPV_FORMAT_INT64)
                trackId = v->u.int64;
            else if (!strcmp(k, "title") && v->format == MPV_FORMAT_STRING && v->u.string)
                title = [NSString stringWithUTF8String:v->u.string];
            else if (!strcmp(k, "lang") && v->format == MPV_FORMAT_STRING && v->u.string)
                lang = [NSString stringWithUTF8String:v->u.string];
            else if (!strcmp(k, "codec") && v->format == MPV_FORMAT_STRING && v->u.string)
                codec = [NSString stringWithUTF8String:v->u.string];
            else if (!strcmp(k, "demux-channels") && v->format == MPV_FORMAT_STRING && v->u.string)
                channels = [NSString stringWithUTF8String:v->u.string];
            else if (!strcmp(k, "selected") && v->format == MPV_FORMAT_FLAG)
                selected = v->u.flag != 0;
            else if (!strcmp(k, "default") && v->format == MPV_FORMAT_FLAG)
                isDefault = v->u.flag != 0;
            else if (!strcmp(k, "forced") && v->format == MPV_FORMAT_FLAG)
                forced = v->u.flag != 0;
        }
        if (trackId < 0 || (![type isEqualToString:@"audio"] && ![type isEqualToString:@"sub"])) continue;
        NSMutableDictionary *entry = [NSMutableDictionary dictionary];
        entry[@"id"] = @(trackId);
        entry[@"type"] = type;
        entry[@"selected"] = @(selected);
        entry[@"default"] = @(isDefault);
        entry[@"forced"] = @(forced);
        if (title.length) entry[@"title"] = title.length > 160 ? [title substringToIndex:160] : title;
        if (lang.length) entry[@"lang"] = lang.length > 32 ? [lang substringToIndex:32] : lang;
        if (codec.length) entry[@"codec"] = codec.length > 48 ? [codec substringToIndex:48] : codec;
        if (channels.length) entry[@"channels"] = channels.length > 32 ? [channels substringToIndex:32] : channels;
        [tracks addObject:entry];
    }
    return tracks;
}

- (NSString *)mpvStringProperty:(const char *)name {
    if (!self.mpv) return nil;
    char *val = mpv_get_property_string(self.mpv, name);
    if (!val) return nil;
    NSString *str = [NSString stringWithUTF8String:val];
    mpv_free(val);
    return str.length ? str : nil;
}

- (NSNumber *)mpvDoubleProperty:(const char *)name {
    if (!self.mpv) return nil;
    double val = 0;
    if (mpv_get_property(self.mpv, name, MPV_FORMAT_DOUBLE, &val) < 0 || !isfinite(val)) return nil;
    return @(val);
}

- (NSNumber *)mpvIntProperty:(const char *)name {
    if (!self.mpv) return nil;
    int64_t val = 0;
    if (mpv_get_property(self.mpv, name, MPV_FORMAT_INT64, &val) < 0) return nil;
    return @(val);
}

- (NSDictionary *)currentStatsDictionary {
    NSMutableDictionary *stats = [NSMutableDictionary dictionary];
    NSArray<NSString *> *strProps = @[
        @"video-format", @"video-params/pixelformat", @"hwdec-current",
        @"video-params/gamma", @"video-params/primaries",
        @"video-target-params/primaries", @"video-target-params/gamma",
        @"tone-mapping", @"audio-codec-name", @"audio-params/hr-channels",
        @"current-tracks/audio/lang", @"audio-out-params/hr-channels",
        @"paused-for-cache",
    ];
    for (NSString *prop in strProps) {
        NSString *v = [self mpvStringProperty:prop.UTF8String];
        if (v) stats[prop] = v;
    }
    NSArray<NSString *> *numProps = @[
        @"video-params/w", @"video-params/h", @"container-fps", @"video-bitrate",
        @"current-tracks/video/dolby-vision-profile", @"video-params/max-cll",
        @"video-params/max-fall", @"video-target-params/max-luma",
        @"audio-params/samplerate", @"audio-bitrate", @"demuxer-cache-duration",
        @"demuxer-cache-state/total-bytes", @"demuxer-cache-state/raw-input-rate",
        @"frame-drop-count", @"decoder-frame-drop-count", @"avsync", @"display-fps",
    ];
    for (NSString *prop in numProps) {
        NSNumber *v = [self mpvDoubleProperty:prop.UTF8String];
        if (v) stats[prop] = v;
    }
    return stats;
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
        [[self activeWindow] makeKeyAndOrderFront:nil];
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
        if (self.hosted && !self.legacyOsd) self.fullscreenTransition = YES;
        int res = mpv_set_property(self.mpv, "fullscreen", MPV_FORMAT_FLAG, &flag);
        if (res < 0) {
            self.fullscreenTransition = NO;
            [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        } else {
            [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        }
        return;
    }

    if ([method isEqualToString:@"setVolume"]) {
        if (![params[@"volume"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid volume"];
            return;
        }
        double v = [params[@"volume"] doubleValue];
        if (!isfinite(v) || v < 0 || v > 150) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid volume"];
            return;
        }
        int res = mpv_set_property(self.mpv, "volume", MPV_FORMAT_DOUBLE, &v);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setMute"]) {
        if (![params[@"mute"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid mute"];
            return;
        }
        int flag = [params[@"mute"] boolValue] ? 1 : 0;
        int res = mpv_set_property(self.mpv, "mute", MPV_FORMAT_FLAG, &flag);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"toggleMute"]) {
        const char *args[] = { "cycle", "mute", NULL };
        int res = mpv_command(self.mpv, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"seekRelative"]) {
        if (![params[@"deltaSec"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid deltaSec"];
            return;
        }
        double delta = [params[@"deltaSec"] doubleValue];
        if (!isfinite(delta) || fabs(delta) > 86400) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid deltaSec"];
            return;
        }
        NSString *deltaStr = [NSString stringWithFormat:@"%g", delta];
        const char *args[] = { "seek", deltaStr.UTF8String, "relative", NULL };
        int res = mpv_command(self.mpv, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setSubScale"]) {
        if (![params[@"scale"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid scale"];
            return;
        }
        double scale = [params[@"scale"] doubleValue];
        if (!isfinite(scale) || scale < 0.25 || scale > 4.0) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid scale"];
            return;
        }
        NSString *valStr = [NSString stringWithFormat:@"%.2f", scale];
        const char *args[] = { "script-message", "lumex-sub-scale", valStr.UTF8String, NULL };
        int res = mpv_command_async(self.mpv, 0, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setSubBrightness"]) {
        if (![params[@"brightness"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid brightness"];
            return;
        }
        double brightness = [params[@"brightness"] doubleValue];
        if (!isfinite(brightness) || brightness < 10 || brightness > 500) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid brightness"];
            return;
        }
        self.subBrightness = brightness;
        NSString *valStr = [NSString stringWithFormat:@"%.0f", brightness];
        const char *args[] = { "script-message", "lumex-sub-brightness", valStr.UTF8String, NULL };
        int res = mpv_command_async(self.mpv, 0, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"getStats"]) {
        [self sendRpcResult:requestId result:[self currentStatsDictionary]];
        return;
    }

    if ([method isEqualToString:@"setCursorHidden"]) {
        BOOL hidden = [params[@"hidden"] isKindOfClass:NSNumber.class] && [params[@"hidden"] boolValue];
        NSWindow *win = [self activeWindow];
        NSView *content = win.contentView;
        NSPoint point = content ? [content convertPoint:win.mouseLocationOutsideOfEventStream fromView:nil] : NSZeroPoint;
        BOOL shouldHide = hidden && win && win.isVisible && !win.isMiniaturized
            && content && NSPointInRect(point, content.bounds);
        [NSCursor setHiddenUntilMouseMoves:shouldHide];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"minimize"]) {
        [[self activeWindow] miniaturize:nil];
        [self sendWindowStateForce:YES];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"moveWindow"]) {
        NSWindow *win = [self activeWindow];
        if (win && ![self isWindowFullscreen:win] &&
            [params[@"dx"] isKindOfClass:NSNumber.class] &&
            [params[@"dy"] isKindOfClass:NSNumber.class]) {
            double dx = [params[@"dx"] doubleValue];
            double dy = [params[@"dy"] doubleValue];
            if (isfinite(dx) && isfinite(dy) && fabs(dx) <= 4000 && fabs(dy) <= 4000) {
                NSRect frame = win.frame;
                frame.origin.x += dx;
                frame.origin.y -= dy;
                [win setFrameOrigin:frame.origin];
                [self sendWindowStateForce:NO];
            }
        }
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"focus"]) {
        [self applicationShouldHandleReopen:NSApp hasVisibleWindows:[self activeWindow].visible];
        [self sendWindowStateForce:YES];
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
    const char *legacyEnv = getenv("LUMEX_LEGACY_OSD");
    self.legacyOsd = (legacyEnv && strcmp(legacyEnv, "1") == 0);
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

    self.video = [[VideoView alloc] initWithFrame:NSZeroRect];
    self.video.snapshotPath = snapshot;
    self.mpv = mpv_create();
    if (!self.mpv) { fprintf(stderr, "Could not create libmpv\n"); exit(1); }
    check(mpv_set_option_string(self.mpv, "config", "no"), "disable user config");
    // Untrusted movies must not load scripts, sidecars, playlists or external references.
    for (NSString *option in @[@"load-scripts", @"ytdl", @"access-references", @"load-unsafe-playlists", @"sub-auto", @"audio-file-auto", @"cover-art-auto"]) {
        check(mpv_set_option_string(self.mpv, option.UTF8String, "no"), "restrict media loading");
    }
    check(mpv_set_option_string(self.mpv, "vo", "gpu-next"), "select gpu-next VO");
    check(mpv_set_option_string(self.mpv, "gpu-api", "vulkan"), "select Vulkan API");
    check(mpv_set_option_string(self.mpv, "gpu-context", "macvk"), "select macvk context");
    check(mpv_set_option_string(self.mpv, "target-colorspace-hint", "yes"), "enable HDR colorspace hint");
    check(mpv_set_option_string(self.mpv, "swapchain-depth", "3"), "set swapchain depth");
    check(mpv_set_option_string(self.mpv, "gpu-shader-cache", "yes"), "enable GPU shader cache");
    const char *shaderCache = getenv("LUMEX_SHADER_CACHE_DIR");
    if (shaderCache && shaderCache[0]) {
        check(mpv_set_option_string(self.mpv, "gpu-shader-cache-dir", shaderCache), "set GPU shader cache dir");
    }
    check(mpv_set_option_string(self.mpv, "macos-app-activation-policy", "accessory"), "keep accessory policy");
    if (self.hosted && !self.legacyOsd) {
        // Borderless fullscreen keeps the video on the current macOS Space so
        // the GPU-composited Electron overlay stays locked cleanly above HDR.
        check(mpv_set_option_string(self.mpv, "native-fs", "no"), "enable borderless fullscreen");
    }
    check(mpv_set_option_string(self.mpv, "cursor-autohide", "1500"), "auto-hide cursor");
    check(mpv_set_option_string(self.mpv, "input-vo-keyboard", "yes"), "enable VO keyboard input");
    check(mpv_set_option_string(self.mpv, "title", " "), "blank window title");
    check(mpv_set_option_string(self.mpv, "hwdec", "auto-safe"), "hardware decoder");
    __weak typeof(self) weakKeySelf = self;
    [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^NSEvent *(NSEvent *event) {
        if (event.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagControl)) return event;
        NSDictionary *keys = @{@123:@"LEFT", @124:@"RIGHT", @125:@"DOWN", @126:@"UP", @53:@"ESC", @36:@"ENTER", @49:@"SPACE"};
        NSString *key = keys[@(event.keyCode)] ?: event.characters;
        if (weakKeySelf.hosted && !weakKeySelf.legacyOsd && [key isEqualToString:@"I"]) {
            [weakKeySelf sendNotification:@"event" params:@{ @"type": @"toggle-stats" }];
            return nil;
        }
        if (key.length) {
            [weakKeySelf command:@[@"keypress", key]];
            return nil;
        }
        return event;
    }];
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
        if (self.hosted && !self.legacyOsd)
            opts = [opts stringByAppendingString:@",lumex_overlay=1"];
        if (self.spritePath.length && [[[NSFileManager defaultManager] attributesOfItemAtPath:self.spritePath error:nil] fileSize] > 0)
            opts = [opts stringByAppendingFormat:@",lumex_sprite=%@", self.spritePath];
        check(mpv_set_option_string(self.mpv, "script-opts", opts.UTF8String), "production controls path");
    }
    check(mpv_set_option_string(self.mpv, "osc", "no"), "disable native OSC");
    check(mpv_set_option_string(self.mpv, "osd-bar", "no"), "disable native bars");
    check(mpv_set_option_string(self.mpv, "video-osd", "yes"), "enable Lua overlays");
    check(mpv_set_option_string(self.mpv, "input-default-bindings", "yes"), "keyboard bindings");
    check(mpv_set_option_string(self.mpv, "demuxer-max-bytes", "256MiB"), "demuxer forward buffer");
    check(mpv_set_option_string(self.mpv, "demuxer-max-back-bytes", "128MiB"), "demuxer back buffer");
    check(mpv_set_option_string(self.mpv, "demuxer-readahead-secs", "20"), "demuxer readahead");
    check(mpv_set_option_string(self.mpv, "demuxer-mkv-subtitle-preroll", "yes"), "subtitle preroll");
    check(mpv_set_option_string(self.mpv, "demuxer-mkv-subtitle-preroll-secs", "4"), "subtitle preroll secs");
    if (self.hosted) {
        check(mpv_set_option_string(self.mpv, "idle", "yes"), "reuse core");
        check(mpv_set_option_string(self.mpv, "keep-open", "no"), "report EOF");
        if (startArg.length) check(mpv_set_option_string(self.mpv, "start", startArg.UTF8String), "resume time");
        if (title.length) check(mpv_set_option_string(self.mpv, "force-media-title", title.UTF8String), "movie title");
    }
    check(mpv_initialize(self.mpv), "initialize libmpv");
    mpv_request_log_messages(self.mpv, "warn");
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
        check(mpv_observe_property(self.mpv, 10, "mute", MPV_FORMAT_FLAG), "observe mute");
        check(mpv_observe_property(self.mpv, 11, "seekable", MPV_FORMAT_FLAG), "observe seekable");
        check(mpv_observe_property(self.mpv, 12, "media-title", MPV_FORMAT_STRING), "observe media title");
        check(mpv_observe_property(self.mpv, 13, "sub-scale", MPV_FORMAT_DOUBLE), "observe sub scale");
        check(mpv_observe_property(self.mpv, 14, "track-list", MPV_FORMAT_NODE), "observe track list");
        check(mpv_observe_property(self.mpv, 15, "paused-for-cache", MPV_FORMAT_FLAG), "observe buffering");
        check(mpv_observe_property(self.mpv, 16, "cache-buffering-state", MPV_FORMAT_INT64), "observe buffer percent");
        check(mpv_observe_property(self.mpv, 17, "user-data/lumex-sub-brightness", MPV_FORMAT_DOUBLE), "observe sub brightness");
        NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
        [nc addObserver:self selector:@selector(onObservedWindowChanged:) name:NSApplicationDidBecomeActiveNotification object:NSApp];
        [nc addObserver:self selector:@selector(onObservedWindowChanged:) name:NSApplicationDidResignActiveNotification object:NSApp];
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
- (void)hideTitlebarBackdropIn:(NSView *)root {
    for (NSView *sub in root.subviews) {
        if ([sub isKindOfClass:NSVisualEffectView.class]) {
            sub.hidden = YES;
            sub.alphaValue = 0;
            sub.frame = NSZeroRect;
        } else {
            [self hideTitlebarBackdropIn:sub];
        }
    }
}

- (void)styleWindow:(NSWindow *)win {
    if (!win) return;
    BOOL fullscreen = [self isWindowFullscreen:win];
    if (!fullscreen) {
        NSWindowStyleMask needed = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
            NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView;
        if ((win.styleMask & needed) != needed) win.styleMask |= needed;
    }
    if (win.titleVisibility != NSWindowTitleHidden) win.titleVisibility = NSWindowTitleHidden;
    if (!win.titlebarAppearsTransparent) win.titlebarAppearsTransparent = YES;
    if (!(win.styleMask & NSWindowStyleMaskFullSizeContentView)) win.styleMask |= NSWindowStyleMaskFullSizeContentView;
    if (win.titlebarSeparatorStyle != NSTitlebarSeparatorStyleNone) win.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    if (fullscreen) {
        if (win.toolbar) win.toolbar = nil;
    } else if (!win.toolbar) {
        NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:@"LumexPlaybackToolbar"];
        toolbar.showsBaselineSeparator = NO;
        win.toolbar = toolbar;
        win.toolbarStyle = NSWindowToolbarStyleUnifiedCompact;
    }
    win.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    if (win.contentView.superview) [self hideTitlebarBackdropIn:win.contentView.superview];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
    NSWindow *win = [self activeWindow];
    [self styleWindow:win];
    [win deminiaturize:nil];
    [win makeKeyAndOrderFront:nil];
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
            [self applicationShouldHandleReopen:NSApp hasVisibleWindows:YES];
            self.desiredFullscreen = YES;
            [self applyFullscreen];
            [self command:@[@"set", @"fullscreen", @"yes"]];
            [self sendNotification:@"event" params:@{ @"type": @"file-loaded" }];
            [self sendStatusForce:YES];
            [self sendWindowStateForce:YES];
        }
        if (event->event_id == MPV_EVENT_SHUTDOWN) { [self finish]; return; }
        if (event->event_id == MPV_EVENT_CLIENT_MESSAGE) {
            mpv_event_client_message *message = event->data;
            if (self.hosted && message->num_args == 1 && !strcmp(message->args[0], "lumex-host-focus"))
                [self applicationShouldHandleReopen:NSApp hasVisibleWindows:self.window.visible];
            if (message->num_args == 1 && !strcmp(message->args[0], "lumex-host-ready")) self.controlsReady = YES;
            if (message->num_args == 2 && !strcmp(message->args[0], "lumex-host-cursor")) {
                NSWindow *win = [self activeWindow];
                NSView *content = win.contentView;
                NSPoint point = content ? [content convertPoint:win.mouseLocationOutsideOfEventStream fromView:nil] : NSZeroPoint;
                BOOL hide = !strcmp(message->args[1], "always") && win.isKeyWindow
                    && content && NSPointInRect(point, content.bounds);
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
                BOOL wasFs = self.mpvFullscreen;
                BOOL nextFs = (*(int *)property->data) != 0;
                self.mpvFullscreen = nextFs;
                self.desiredFullscreen = nextFs;
                [self applyFullscreen];
                NSWindow *win = [self activeWindow];
                if (self.hosted && !self.legacyOsd && wasFs && !nextFs) {
                    self.fullscreenTransition = YES;
                    dispatch_async(dispatch_get_main_queue(), ^{
                        NSWindow *w = [self activeWindow];
                        if (w && !self.mpvFullscreen) {
                            [self styleWindow:w];
                            NSRect target = windowedPlaybackFrame(w.screen ?: NSScreen.mainScreen);
                            NSRect cur = w.frame;
                            if (fabs(cur.size.width - target.size.width) > 1.0 ||
                                fabs(cur.size.height - target.size.height) > 1.0) {
                                [w setFrame:target display:YES];
                            }
                        }
                        self.fullscreenTransition = NO;
                        [self sendWindowStateForce:YES];
                    });
                } else if (self.hosted) {
                    if (win) [self styleWindow:win];
                    self.fullscreenTransition = NO;
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.08 * NSEC_PER_SEC)),
                        dispatch_get_main_queue(), ^{
                        NSWindow *w = [self activeWindow];
                        if (w) [self styleWindow:w];
                        [self sendWindowStateForce:YES];
                    });
                }
                [self sendStatusForce:YES];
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
            if (event->reply_userdata == 10 && property->format == MPV_FORMAT_FLAG) {
                self.muted = (*(int *)property->data) != 0;
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 11 && property->format == MPV_FORMAT_FLAG) {
                self.seekable = (*(int *)property->data) != 0;
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 12 && property->format == MPV_FORMAT_STRING && *(char **)property->data) {
                self.mediaTitle = [NSString stringWithUTF8String:*(char **)property->data];
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 13 && property->format == MPV_FORMAT_DOUBLE) {
                self.subScale = *(double *)property->data;
                [self sendStatusForce:NO];
            }
            if (event->reply_userdata == 14 && property->format == MPV_FORMAT_NODE) {
                self.trackList = [self parseTrackListNode:(const mpv_node *)property->data];
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 15 && property->format == MPV_FORMAT_FLAG) {
                self.buffering = (*(int *)property->data) != 0;
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 16 && property->format == MPV_FORMAT_INT64) {
                self.bufferPercent = (NSInteger)(*(int64_t *)property->data);
                [self sendStatusForce:NO];
            }
            if (event->reply_userdata == 17 && property->format == MPV_FORMAT_DOUBLE) {
                self.subBrightness = *(double *)property->data;
                [self sendStatusForce:NO];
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
            if (self.hosted && end->reason == MPV_END_FILE_REASON_EOF) {
                [[self activeWindow] orderOut:nil];
                [self sendWindowStateForce:YES];
            }
            if (end->error < 0) {
                fprintf(stderr, "Playback failed: %s\n", mpv_error_string(end->error));
                exitStatus = 1;
                self.failureCode = 1;
                [self finish];
                return;
            }
        }
    }
    if (self.mpv && self.videoReady) {
        NSWindow *win = [self activeWindow];
        if (win && win != self.styledWindow) {
            [self styleWindow:win];
            self.styledWindow = win;
            [self attachWindowObservers:win];
        }
        if (self.testing || self.video.snapshotPath.length) {
            int64_t frameNo = 0;
            if (mpv_get_property(self.mpv, "estimated-frame-number", MPV_FORMAT_INT64, &frameNo) >= 0 && frameNo > 0) {
                if ((NSUInteger)frameNo > self.video.colorfulFrames) {
                    if (self.video.colorfulFrames > 0) self.video.moving = YES;
                    self.video.colorfulFrames = (NSUInteger)frameNo;
                    self.video.frames = (NSUInteger)frameNo;
                }
            }
            if (self.video.snapshotPath.length && !self.video.captured && self.video.colorfulFrames > 2) {
                const char *cmd[] = { "screenshot-to-file", self.video.snapshotPath.UTF8String, "video", NULL };
                if (mpv_command(self.mpv, cmd) >= 0 && [[NSFileManager defaultManager] fileExistsAtPath:self.video.snapshotPath]) {
                    self.video.captured = YES;
                }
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
    [NSNotificationCenter.defaultCenter removeObserver:self];
    self.observedWindow = nil;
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
    if (self.window) {
        self.window.delegate = nil;
        [self.window close];
    }
    if (self.mpv) {
        mpv_handle *mpv = self.mpv;
        self.mpv = NULL;
        // macvk/MoltenVK may dispatch layer teardown to the main queue during
        // mpv_terminate_destroy; run it off the main thread to avoid deadlocking.
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{
            mpv_terminate_destroy(mpv);
            _exit(exitStatus);
        });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)),
            dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^{ _exit(exitStatus); });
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
