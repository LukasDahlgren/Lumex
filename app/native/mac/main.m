#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <dlfcn.h>
#import <errno.h>
#import <fcntl.h>
#import <math.h>
#import <signal.h>
#import <stdatomic.h>
#import <stdlib.h>
#import <string.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <mpv/client.h>
#import "track-labels.h"
#import "startup-buffer.h"

// Cocoa's video output dispatches window work to the main queue. Never wait for
// the mpv core from that queue: it may itself be waiting for Cocoa.
static int setStringPropertyAsync(mpv_handle *mpv, const char *name, const char *value) {
    return mpv_set_property_async(mpv, 0, name, MPV_FORMAT_STRING, &value);
}

// Picture adjustments (mpv's equalizer, -100..100). The HUD sliders cover a gentler range.
static NSString *const PictureProperties[] = { @"brightness", @"contrast", @"gamma", @"saturation" };
static NSString *const PictureLabels[] = { @"Brightness", @"Contrast", @"Gamma", @"Saturation" };
static const NSInteger PictureCount = 4;
static const NSInteger PictureSliderLimit = 30;
// osd-overlay id for the startup subtitle warm-up glyph.
static const char *const WarmupOverlayId = "4242";
// Subtitle slots: reads of sid and secondary-sid after a file loads, and the writes that set them.
static const uint64_t SubPrimaryReply = 50;
static const uint64_t SubSecondaryReply = 51;
static const uint64_t SubSlotCommand = 52;
// The track list is read with the slots: observers only report changes, so replaying the same
// movie may never deliver it.
static const uint64_t SubTracksReply = 53;
// Test-only frame counting and snapshot (--self-test, LUMEX_NATIVE_SMOKE_SNAPSHOT).
static const uint64_t FrameNumberReply = 60;
static const uint64_t SnapshotCommand = 61;
static const uint64_t VideoParamsReply = 62;

// "en" or "sv" for the two languages kept ready, from mpv's track language ("eng", "sv-SE", ...).
static NSString *SubtitleLanguage(NSString *lang) {
    NSMutableString *code = [NSMutableString string];
    for (NSUInteger i = 0; i < lang.length; i++) {
        unichar c = [lang characterAtIndex:i];
        if (c >= 'A' && c <= 'Z') c = c - 'A' + 'a';
        if (c < 'a' || c > 'z') break;
        [code appendFormat:@"%C", c];
    }
    if ([code isEqualToString:@"en"] || [code isEqualToString:@"eng"]) return @"en";
    if ([code isEqualToString:@"sv"] || [code isEqualToString:@"swe"]) return @"sv";
    return nil;
}

// Replies to render-sync reads carry this base plus a generation, so stale replies are ignored.
static const uint64_t RenderSyncReply = 1000;
// Sequential reads of a video-output property. Each one waits for the video thread, so the last
// reply cannot arrive before a draw (and any shader compile it needs) that was pending is done.
static const NSInteger RenderSyncReads = 3;
// Used instead when the video output cannot answer the reads.
static const NSTimeInterval RenderSyncFallbackSeconds = 0.6;
// The output size counts as settled after this long without a resize.
static const NSTimeInterval ResizeQuietSeconds = 0.12;
static const NSTimeInterval FullscreenExitHoldMaxSeconds = 3.0;

// "High quality video": mpv's high-quality profile (v0.42) plus debanding, with the defaults it
// returns to when turned off. Keep in step with HIGH_QUALITY_OPTIONS in src/main/video-picture.ts.
// The defaults are fixed because reading option-info here would wait on the mpv core.
static const char *const HighQualityOptions[][3] = {
    { "scale", "ewa_lanczossharp", "lanczos" },
    { "scale-antiring", "0.6", "0" },
    { "hdr-peak-percentile", "99.995", "0" },
    { "hdr-contrast-recovery", "0.30", "0" },
    { "deband", "yes", "no" },
};

/** Before mpv_initialize this sets options; later it sets properties without waiting. Failures are cosmetic. */
static void applyVideoQuality(mpv_handle *mpv, BOOL high, BOOL initializing) {
    for (size_t i = 0; i < sizeof HighQualityOptions / sizeof HighQualityOptions[0]; i++) {
        const char *value = HighQualityOptions[i][high ? 1 : 2];
        int result = initializing ? mpv_set_option_string(mpv, HighQualityOptions[i][0], value)
            : setStringPropertyAsync(mpv, HighQualityOptions[i][0], value);
        if (result < 0) fprintf(stderr, "video option %s: %s\n", HighQualityOptions[i][0], mpv_error_string(result));
    }
}

static int exitStatus = 0;
static const NSUInteger kMaxRpcBufferBytes = 256 * 1024;

static void check(int result, const char *operation) {
    if (result < 0) {
        fprintf(stderr, "%s: %s\n", operation, mpv_error_string(result));
        exit(1);
    }
}

// Lua-only options (scripts, ytdl, OSC). The pinned libmpv is built without Lua or
// JavaScript, so these options do not exist there and the feature is already gone.
// Lumex sizes the in-memory playback buffers from installed RAM (playback-memory.ts) and passes
// them in the environment. Missing or out-of-range values keep the smallest (default) sizes.
static long bufferSetting(BOOL hosted, const char *name, long minValue, long maxValue) {
    const char *raw = hosted ? getenv(name) : NULL;
    if (!raw || !*raw) return minValue;
    char *end = NULL;
    errno = 0;
    long value = strtol(raw, &end, 10);
    if (errno || *end || value < minValue || value > maxValue) return minValue;
    return value;
}

static void disableScriptOption(mpv_handle *mpv, const char *option, const char *operation) {
    int result = mpv_set_option_string(mpv, option, "no");
    if (result != MPV_ERROR_OPTION_NOT_FOUND) check(result, operation);
}

// The playing movie's display aspect (width / height), or 0 until mpv reports it.
static CGFloat playbackAspect = 0;
static CGFloat effectivePlaybackAspect(void) { return playbackAspect > 0 ? playbackAspect : 16.0 / 9.0; }

/** The largest size of the given aspect that fits in the box. */
static NSSize fitAspect(NSSize box, CGFloat aspect) {
    CGFloat width = MIN(box.width, box.height * aspect);
    return NSMakeSize(round(width), round(width / aspect));
}

/** 480 × 270 points (reversed for portrait), grown along one axis to keep the movie's aspect. */
static NSSize minimumPlaybackSize(CGFloat aspect) {
    BOOL portrait = aspect < 1;
    CGFloat width = portrait ? 270 : 480, height = portrait ? 480 : 270;
    CGFloat minHeight = MAX(height, ceil(width / aspect));
    return NSMakeSize(round(minHeight * aspect), minHeight);
}

// A stable windowed size in the movie's aspect, fitted to the usable area of the current display.
static NSRect windowedPlaybackFrame(NSScreen *screen) {
    NSRect available = screen.visibleFrame;
    NSSize size = fitAspect(NSMakeSize(available.size.width * 0.75, available.size.height * 0.75), effectivePlaybackAspect());
    return NSMakeRect(round(NSMidX(available)-size.width/2), round(NSMidY(available)-size.height/2), size.width, size.height);
}

/*
 * Live resizing keeps the movie's aspect. Dragging an edge anchors the middle of the opposite edge;
 * dragging a corner anchors the opposite corner. The window belongs to mpv, so its class's setFrame:display:
 * is patched to rewrite the frames AppKit proposes during a live resize.
 */
static Class aspectWindowClass = Nil;
static BOOL aspectResizing = NO;
static NSRect aspectResizeStart;
static NSPoint aspectResizeGrab;
static int aspectResizeX = 0, aspectResizeY = 0;   // -1 left/bottom edge, 1 right/top edge, 0 not dragged

static void beginAspectResize(NSWindow *win) {
    aspectResizeStart = win.frame;
    aspectResizeGrab = NSEvent.mouseLocation;
    // The resize zone straddles the border; corners take a little more of each edge.
    const CGFloat zone = 12;
    NSRect f = aspectResizeStart;
    aspectResizeX = aspectResizeGrab.x >= NSMaxX(f) - zone ? 1 : aspectResizeGrab.x <= NSMinX(f) + zone ? -1 : 0;
    aspectResizeY = aspectResizeGrab.y >= NSMaxY(f) - zone ? 1 : aspectResizeGrab.y <= NSMinY(f) + zone ? -1 : 0;
    aspectResizing = aspectResizeX || aspectResizeY;
}

static void endAspectResize(void) { aspectResizing = NO; }

static NSRect aspectLockedFrame(NSWindow *win, NSRect proposed) {
    if (!aspectResizing || playbackAspect <= 0 || (win.styleMask & NSWindowStyleMaskFullScreen)) return proposed;
    const CGFloat a = playbackAspect;
    const NSRect s = aspectResizeStart;
    const NSPoint pointer = NSEvent.mouseLocation;
    const CGFloat requestedWidth = s.size.width + aspectResizeX * (pointer.x - aspectResizeGrab.x);
    const CGFloat requestedHeight = s.size.height + aspectResizeY * (pointer.y - aspectResizeGrab.y);
    // Project a corner drag onto the aspect line so both axes drive the size.
    CGFloat width = aspectResizeY == 0 ? requestedWidth
        : aspectResizeX == 0 ? requestedHeight * a
        : (requestedWidth + requestedHeight / a) / (1 + 1 / (a * a));
    NSRect visible = (win.screen ?: NSScreen.mainScreen).visibleFrame;
    width = MIN(width, MIN(visible.size.width, visible.size.height * a));
    // A window already below the minimum (the credits corner) isn't snapped up to it.
    width = round(MAX(width, MIN(minimumPlaybackSize(a).width, s.size.width)));
    const CGFloat height = round(width / a);
    const CGFloat x = aspectResizeX == 0 ? NSMidX(s) - width / 2 : aspectResizeX < 0 ? NSMaxX(s) - width : NSMinX(s);
    const CGFloat y = aspectResizeY == 0 ? NSMidY(s) - height / 2 : aspectResizeY < 0 ? NSMaxY(s) - height : NSMinY(s);
    return NSMakeRect(round(x), round(y), width, height);
}

typedef void (*SetFrameIMP)(id, SEL, NSRect, BOOL);
static SetFrameIMP originalSetFrame = NULL;

static void aspectWindowSetFrame(id self, SEL _cmd, NSRect frame, BOOL display) {
    NSWindow *win = self;
    if (aspectResizing && win.inLiveResize) frame = aspectLockedFrame(win, frame);
    originalSetFrame(self, _cmd, frame, display);
}

/**
 * Gives the playback window aspect-locked live resizing by patching setFrame:display: on mpv's window
 * class in place. The window's own class is never swapped: AppKit keeps key-value observers on it.
 */
static void installAspectResize(NSWindow *win) {
    if (!win || aspectWindowClass) return;
    Class cls = [win class];   // the real class, even if KVO has subclassed the instance
    if (cls == NSWindow.class || cls == NSPanel.class) return;
    Method method = class_getInstanceMethod(cls, @selector(setFrame:display:));
    if (!method) return;
    originalSetFrame = (SetFrameIMP)method_getImplementation(method);
    // Adds the override to mpv's class when it only inherits NSWindow's, replaces it otherwise.
    class_replaceMethod(cls, @selector(setFrame:display:), (IMP)aspectWindowSetFrame, method_getTypeEncoding(method));
    aspectWindowClass = cls;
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
@property BOOL frameQueryPending;
@property BOOL snapshotPending;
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

@class NativeHUD;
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
@property BOOL statusPending; // a throttled update still owed to Lumex
@property NSWindow *window;
@property (weak) NSWindow *styledWindow;
@property NSView *surface;
@property VideoView *video;
@property mpv_handle *mpv;
@property NSTimer *timer;
@property NSTimeInterval timerInterval;
@property BOOL testing;
@property NSString *reportPath;
@property NSMutableDictionary *results;
@property NSDate *started;
@property NSInteger phase;
@property BOOL enteredFullscreen;
@property BOOL leftFullscreen;
@property BOOL audioReady;
@property BOOL videoReady;
// A video-out-params read for the current file is in flight (see PLAYBACK_RESTART).
@property BOOL videoParamsPending;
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
@property BOOL stopping;
@property BOOL fullscreenTransition;
@property BOOL startupTransition;
// Black over the picture from a load until its startup hold ends, so a replaced movie's last
// frame doesn't sit behind the new one's spinner.
@property BOOL videoCovered;
@property NSTimeInterval startupLoadedAt;
@property double cacheDuration;
@property BOOL hasCacheDuration;
@property BOOL cacheAtEOF;
@property BOOL resumeAfterFsTransition;
// Leaving fullscreen resizes the Vulkan surface twice; playback waits until that has settled.
@property BOOL fsExitAwaitingRender;
@property BOOL fsExitSawResize;
@property NSTimeInterval fsExitStartedAt;
@property NSTimeInterval fsExitLastResizeAt;
// The subtitle overlay compiles a Metal pipeline on the video thread the first time it draws.
// It is drawn once during the paused startup hold so the first subtitle doesn't drop frames.
@property NSInteger renderWarmup; // 0 pending, 1 drawing, 2 done
// Startup hold: Lumex restores the remembered tracks while the movie is still held, because a
// track switch after the start refetches media and freezes the picture. Set by each load.
@property BOOL settingsPending;
@property NSTimeInterval holdStartedAt;
@property NSTimeInterval firstFrameAt;
// The output size settles after the switch to fullscreen at file-loaded; a resize restarts the render sync.
@property NSTimeInterval lastResizeAt;
@property NSTimeInterval fullscreenChangedAt;
// The viewer left fullscreen during the hold, so the windowed size is the one to draw first.
@property BOOL startupLeftFullscreen;
// A decoded frame for the current position; a seek during the hold (an audio track restore) clears it.
@property BOOL holdFrameReady;
// Render sync: sequential reads of a video-output property. Each one waits for the video thread,
// so the last reply cannot arrive before a pending draw (and any shader compile it needs) is done.
@property uint64_t renderSyncGeneration;
@property NSInteger renderSyncLeft;
@property BOOL renderSynced;
@property NSTimeInterval renderSyncStartedAt;
@property NSTimeInterval renderSyncLastSentAt;
@property NSTimeInterval renderSyncedAt;
@property BOOL renderSyncUnavailable;
@property NSInteger renderSyncCancels;
@property NSString *renderSyncCancelReason;
@property NSMutableArray<NSString *> *renderSyncSteps;
@property BOOL desiredFullscreen;
@property NativeHUD *hud;
@property BOOL mpvFullscreen;
@property BOOL muted;
@property BOOL seekable;
@property BOOL buffering;
// Seek in flight: from the moment Lumex (or mpv's own key bindings) asks for one until mpv
// restarts playback. mpv keeps the old frame up meanwhile and paused-for-cache only turns on
// later, if at all, so without this the player looks frozen while Drive serves the new spot.
@property NSTimeInterval seekPendingSince;   // 0 when no seek is pending
@property BOOL seekStarted;                  // mpv reported MPV_EVENT_SEEK for it
@property BOOL seekUncached;                 // the target is outside what is already buffered
@property double seekTarget;                 // NAN when unknown (relative key seeks, refresh seeks)
@property NSArray<NSArray<NSNumber *> *> *cachedRanges; // demuxer seekable-ranges, [start, end]
@property (readonly) BOOL seekLoading;
@property NSInteger bufferPercent;
@property double subScale;
@property double subBrightness;
@property NSMutableDictionary<NSString *, NSNumber *> *picture;
@property NSString *mediaTitle;
@property (nonatomic) NSArray<NSDictionary *> *trackList;
@property NSUInteger trackListRevision;     // bumped when the parsed track list changes
@property NSUInteger sentTrackListRevision; // the revision last pushed to Lumex in a status notification
// mpv's chapter-list, sent to Lumex when it changes; Lumex finds intro and credits markers in it.
@property (nonatomic) NSArray<NSDictionary *> *chapterList;
@property NSUInteger chapterListRevision;
@property NSUInteger sentChapterListRevision;
// The small floating credits window (Lumex shows what to watch next while the credits play).
@property BOOL compactMode;
// Subtitle chooser. Selecting an embedded subtitle track makes mpv's demuxer drop its whole
// read-ahead and re-read the movie from 10 s back, a stall of seconds on Drive. So the English
// track stays selected in the primary slot (sid) and the Swedish one in the secondary slot
// (secondary-sid) from load on, and choosing English, Swedish or Off only changes which slot is
// visible. Any other track still goes through the primary slot, with an exact seek. Mirrors
// selectSubtitle in the Windows player.
@property NSString *visibleSub;        // what the viewer sees; reported as subtitleTrack
@property NSString *requestedSub;      // a choice that arrived before the slots were read
@property NSString *primarySlot;       // sid, as last read or set
@property NSString *secondarySlot;     // secondary-sid, as last read or set
@property NSInteger subSlotReads;
@property BOOL subSlotsKnown;
@property BOOL subResync;              // re-reading the slots after a rejected change
@property BOOL hotAssigned;            // the English and Swedish tracks have been placed
@property NSString *originalLanguage;
@property NSTimeInterval lastWindowStateSentAt;
// Dropped and late frames, observed (never read synchronously) and reported when they change.
@property int64_t frameDrops;
@property int64_t decoderFrameDrops;
@property int64_t delayedFrames;
@property NSString *lastFrameReport;
@property NSTimeInterval lastFrameReportAt;
@property NSTimeInterval lastActivitySentAt;
@property BOOL windowMoving;
@property (weak) NSWindow *observedWindow;
- (NSDictionary *)currentStatsDictionary;
- (NSInteger)pictureValue:(NSString *)property;
- (void)setPicture:(NSString *)property value:(NSInteger)value;
- (void)pause:(id)sender;
- (void)fullscreen:(id)sender;
- (void)selectSubtitle:(NSString *)trackId;
- (void)sendNotification:(NSString *)method params:(NSDictionary *)params;
@end

// Keep AppKit's slider tracking and keyboard accessibility with the Lua visual geometry.
@interface CinemaSliderCell : NSSliderCell
@property CGFloat visualScale;
@end
@implementation CinemaSliderCell
- (void)drawBarInside:(NSRect)rect flipped:(BOOL)flipped {
    NSPoint mouse = [self.controlView convertPoint:self.controlView.window.mouseLocationOutsideOfEventStream fromView:nil];
    BOOL hover = NSPointInRect(mouse,self.controlView.bounds);
    CGFloat scale = self.visualScale > 0 ? self.visualScale : 1;
    CGFloat thickness = (self.highlighted ? 6 : hover ? 5 : 4) * scale;
    NSRect bar = NSMakeRect(rect.origin.x, NSMidY(rect)-thickness/2, rect.size.width, thickness);
    [[NSColor colorWithWhite:0.52 alpha:1] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:bar xRadius:thickness/2 yRadius:thickness/2] fill];
    double fraction = (self.doubleValue-self.minValue)/MAX(0.001,self.maxValue-self.minValue);
    bar.size.width *= MIN(1,MAX(0,fraction));
    [[NSColor colorWithWhite:0.855 alpha:1] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:bar xRadius:thickness/2 yRadius:thickness/2] fill];
}
- (void)drawKnob:(NSRect)rect {
    NSPoint mouse = [self.controlView convertPoint:self.controlView.window.mouseLocationOutsideOfEventStream fromView:nil];
    CGFloat scale = self.visualScale > 0 ? self.visualScale : 1;
    CGFloat diameter = (self.highlighted ? 16 : NSPointInRect(mouse,self.controlView.bounds) ? 15 : 14) * scale;
    [[NSColor colorWithWhite:0.93 alpha:1] setFill];
    [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(NSMidX(rect)-diameter/2,NSMidY(rect)-diameter/2,diameter,diameter)] fill];
}
@end

// Highlight state is not a reliable indication of NSSlider's mouse tracking loop.
@interface CinemaSlider : NSSlider
@property BOOL userTracking;
@property BOOL commitOnMouseUp;
@property NSTimeInterval feedbackAfter;
@end
@implementation CinemaSlider
- (void)mouseDown:(NSEvent *)event {
    self.userTracking = YES;
    @try { [super mouseDown:event]; }
    @finally {
        self.userTracking = NO;
        self.feedbackAfter = NSProcessInfo.processInfo.systemUptime + 0.5;
    }
    if (self.commitOnMouseUp && self.target && self.action) {
        [self sendAction:self.action to:self.target];
    }
}
- (BOOL)acceptsPlaybackFeedback {
    return !self.userTracking && NSProcessInfo.processInfo.systemUptime >= self.feedbackAfter;
}
@end

// Host controls in the material's documented content view so AppKit can composite
// real glass above the Metal surface, without covering controls or intercepting input.
static inline void setGlassEffectInteractive(NSView *view, BOOL interactive) {
    if (@available(macOS 27.0, *)) {
        if (view && [view respondsToSelector:NSSelectorFromString(@"setEffectIsInteractive:")]) {
            [view setValue:@(interactive) forKey:@"effectIsInteractive"];
        }
    }
}

@interface CinemaMaterialPanel : NSView
@property NSView *content;
@property NSView *material;
@property (nonatomic) CGFloat cornerRadius;
@end
@implementation CinemaMaterialPanel
- (instancetype)initWithFrame:(NSRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.content = [[NSView alloc] initWithFrame:self.bounds];
        self.content.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        if (@available(macOS 26.0, *)) {
            NSGlassEffectView *glass = [[NSGlassEffectView alloc] initWithFrame:self.bounds];
            glass.style = NSGlassEffectViewStyleClear;
            setGlassEffectInteractive(glass, YES);
            glass.contentView = self.content;
            // Keep controls pinned to material bounds across window/fullscreen resizes.
            self.content.translatesAutoresizingMaskIntoConstraints = NO;
            [NSLayoutConstraint activateConstraints:@[
                [self.content.leadingAnchor constraintEqualToAnchor:glass.leadingAnchor],
                [self.content.trailingAnchor constraintEqualToAnchor:glass.trailingAnchor],
                [self.content.topAnchor constraintEqualToAnchor:glass.topAnchor],
                [self.content.bottomAnchor constraintEqualToAnchor:glass.bottomAnchor]
            ]];
            self.material = glass;
        } else {
            NSVisualEffectView *blur = [[NSVisualEffectView alloc] initWithFrame:self.bounds];
            blur.material = NSVisualEffectMaterialHUDWindow;
            blur.blendingMode = NSVisualEffectBlendingModeWithinWindow;
            blur.state = NSVisualEffectStateActive;
            blur.wantsLayer = YES; blur.layer.masksToBounds = YES;
            [blur addSubview:self.content]; self.material = blur;
        }
        self.material.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [self addSubview:self.material];
    }
    return self;
}
- (void)setCornerRadius:(CGFloat)radius {
    _cornerRadius = radius;
    if (@available(macOS 26.0, *)) ((NSGlassEffectView *)self.material).cornerRadius = radius;
    else self.material.layer.cornerRadius = radius;
}
@end

// A decorative native glass selection surface; the actual button keeps all input.
@interface CinemaSelectionGlass : CinemaMaterialPanel
@end
@implementation CinemaSelectionGlass
- (NSView *)hitTest:(NSPoint)point { return nil; }
@end

// Native Shift+I playback inspector card: clear glass with a dark legibility tint.
@interface PlaybackInspectorView : CinemaMaterialPanel
@property NSMutableDictionary<NSString *, NSTextField *> *valueLabels;
- (void)updateWithStats:(NSDictionary *)stats;
@end
@implementation PlaybackInspectorView
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (NSTextField *)makeLabel:(NSString *)text font:(NSFont *)font color:(NSColor *)color {
    NSTextField *label = [NSTextField labelWithString:text];
    label.font = font;
    label.textColor = color;
    label.lineBreakMode = NSLineBreakByTruncatingTail;
    label.maximumNumberOfLines = 1;
    label.translatesAutoresizingMaskIntoConstraints = NO;
    return label;
}
- (NSView *)makeDividerHorizontal:(BOOL)horizontal {
    NSView *line = [NSView new];
    line.wantsLayer = YES;
    line.layer.backgroundColor = [NSColor colorWithWhite:1 alpha:0.09].CGColor;
    line.translatesAutoresizingMaskIntoConstraints = NO;
    if (horizontal) [line.heightAnchor constraintEqualToConstant:1].active = YES;
    else [line.widthAnchor constraintEqualToConstant:1].active = YES;
    return line;
}
- (NSView *)makeSectionHeader:(NSString *)title {
    NSTextField *header = [self makeLabel:title.uppercaseString
        font:[NSFont systemFontOfSize:10.5 weight:NSFontWeightSemibold]
        color:[NSColor colorWithWhite:0.58 alpha:1]];
    return header;
}
- (NSView *)makeRow:(NSString *)labelText key:(NSString *)key {
    NSStackView *row = [NSStackView new];
    row.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    row.alignment = NSLayoutAttributeFirstBaseline;
    row.distribution = NSStackViewDistributionFill;
    row.spacing = 8;
    row.translatesAutoresizingMaskIntoConstraints = NO;
    NSTextField *name = [self makeLabel:labelText
        font:[NSFont systemFontOfSize:12 weight:NSFontWeightRegular]
        color:[NSColor colorWithWhite:0.72 alpha:1]];
    [name setContentHuggingPriority:NSLayoutPriorityDefaultHigh forOrientation:NSLayoutConstraintOrientationHorizontal];
    [name setContentCompressionResistancePriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
    NSTextField *value = [self makeLabel:@"—"
        font:[NSFont monospacedDigitSystemFontOfSize:12 weight:NSFontWeightMedium]
        color:[NSColor colorWithWhite:0.96 alpha:1]];
    value.alignment = NSTextAlignmentRight;
    [value setContentHuggingPriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
    [value setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
    self.valueLabels[key] = value;
    [row addArrangedSubview:name];
    [row addArrangedSubview:value];
    return row;
}
- (NSStackView *)makeColumn:(NSArray<NSArray<NSString *> *> *)sections {
    NSStackView *column = [NSStackView new];
    column.orientation = NSUserInterfaceLayoutOrientationVertical;
    column.alignment = NSLayoutAttributeLeading;
    column.spacing = 4;
    column.translatesAutoresizingMaskIntoConstraints = NO;
    for (NSUInteger i = 0; i < sections.count; i++) {
        if (i > 0) {
            NSView *divider = [self makeDividerHorizontal:YES];
            [column addArrangedSubview:divider];
            [divider.widthAnchor constraintEqualToAnchor:column.widthAnchor].active = YES;
            [column setCustomSpacing:8 afterView:column.arrangedSubviews[column.arrangedSubviews.count - 2]];
            [column setCustomSpacing:8 afterView:divider];
        }
        NSArray<NSString *> *items = sections[i];
        NSView *header = [self makeSectionHeader:items[0]];
        [column addArrangedSubview:header];
        [column setCustomSpacing:5 afterView:header];
        for (NSUInteger j = 1; j + 1 < items.count; j += 2) {
            NSView *row = [self makeRow:items[j] key:items[j + 1]];
            [column addArrangedSubview:row];
            [row.widthAnchor constraintEqualToAnchor:column.widthAnchor].active = YES;
        }
    }
    return column;
}
- (instancetype)initWithFrame:(NSRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.valueLabels = [NSMutableDictionary dictionary];
        self.cornerRadius = 14;
        setGlassEffectInteractive(self.material, NO);
        if (@available(macOS 26.0, *)) {
            NSGlassEffectView *glass = (NSGlassEffectView *)self.material;
            glass.tintColor = [NSColor colorWithWhite:0.05 alpha:0.68];
        } else {
            self.content.wantsLayer = YES;
            self.content.layer.backgroundColor = [NSColor colorWithWhite:0.05 alpha:0.55].CGColor;
            self.material.layer.borderWidth = 1;
            self.material.layer.borderColor = [NSColor colorWithWhite:1 alpha:0.10].CGColor;
        }
        // Header: title.
        NSTextField *title = [self makeLabel:@"Playback info"
            font:[NSFont systemFontOfSize:15 weight:NSFontWeightSemibold]
            color:[NSColor colorWithWhite:0.96 alpha:1]];

        NSStackView *leftCol = [self makeColumn:@[
            @[@"Video",
              @"Codec", @"video-codec",
              @"Resolution", @"video-resolution",
              @"Frame rate", @"video-fps",
              @"Video bitrate", @"video-bitrate",
              @"Pixel format / depth", @"video-pixfmt",
              @"Hardware decoder", @"video-hwdec"],
            @[@"HDR & output",
              @"Source format", @"hdr-source-format",
              @"Source primaries", @"hdr-source-primaries",
              @"Source transfer", @"hdr-source-transfer",
              @"Output primaries", @"hdr-output-primaries",
              @"Output transfer", @"hdr-output-transfer",
              @"Tone-map setting", @"hdr-tone-map",
              @"Source MaxCLL", @"hdr-max-cll",
              @"Source MaxFALL", @"hdr-max-fall",
              @"Output peak", @"hdr-output-peak"]
        ]];
        NSStackView *rightCol = [self makeColumn:@[
            @[@"Audio",
              @"Codec", @"audio-codec",
              @"Channels", @"audio-channels",
              @"Sample rate", @"audio-samplerate",
              @"Audio bitrate", @"audio-bitrate",
              @"Language", @"audio-lang",
              @"Output channels", @"audio-out-channels"],
            @[@"Streaming",
              @"Player buffer", @"stream-buffer",
              @"Player cached data", @"stream-cached",
              @"Player read speed", @"stream-rate",
              @"Buffering", @"stream-buffering"],
            @[@"Playback health",
              @"Dropped frames", @"health-dropped",
              @"Decoder drops", @"health-decoder-drops",
              @"A/V sync", @"health-avsync",
              @"Display refresh", @"health-display-fps"]
        ]];
        NSView *vDivider = [self makeDividerHorizontal:NO];
        NSStackView *columns = [NSStackView stackViewWithViews:@[leftCol, vDivider, rightCol]];
        columns.orientation = NSUserInterfaceLayoutOrientationHorizontal;
        columns.alignment = NSLayoutAttributeTop;
        columns.distribution = NSStackViewDistributionFill;
        columns.spacing = 16;
        columns.translatesAutoresizingMaskIntoConstraints = NO;

        NSStackView *root = [NSStackView stackViewWithViews:@[title, columns]];
        root.orientation = NSUserInterfaceLayoutOrientationVertical;
        root.alignment = NSLayoutAttributeLeading;
        root.spacing = 12;
        root.translatesAutoresizingMaskIntoConstraints = NO;
        [self.content addSubview:root];
        [NSLayoutConstraint activateConstraints:@[
            [root.leadingAnchor constraintEqualToAnchor:self.content.leadingAnchor constant:16],
            [root.trailingAnchor constraintEqualToAnchor:self.content.trailingAnchor constant:-16],
            [root.topAnchor constraintEqualToAnchor:self.content.topAnchor constant:14],
            [root.bottomAnchor constraintLessThanOrEqualToAnchor:self.content.bottomAnchor constant:-14],
            [columns.widthAnchor constraintEqualToAnchor:root.widthAnchor],
            [leftCol.widthAnchor constraintEqualToAnchor:rightCol.widthAnchor],
            [vDivider.heightAnchor constraintEqualToAnchor:columns.heightAnchor]
        ]];
    }
    return self;
}
- (void)updateWithStats:(NSDictionary *)stats {
    NSString *(^strVal)(NSString *) = ^NSString *(NSString *key) {
        id v = stats[key];
        if ([v isKindOfClass:NSString.class] && ((NSString *)v).length > 0) return (NSString *)v;
        return @"—";
    };
    NSString *(^numVal)(NSString *, int, NSString *) = ^NSString *(NSString *key, int decimals, NSString *suffix) {
        id v = stats[key];
        if (![v isKindOfClass:NSNumber.class]) return @"—";
        return [NSString stringWithFormat:@"%.*f%@", decimals, ((NSNumber *)v).doubleValue, suffix ?: @""];
    };
    NSString *(^scaledVal)(NSString *, double, int, NSString *) = ^NSString *(NSString *key, double divisor, int decimals, NSString *suffix) {
        id v = stats[key];
        if (![v isKindOfClass:NSNumber.class]) return @"—";
        return [NSString stringWithFormat:@"%.*f%@", decimals, ((NSNumber *)v).doubleValue / divisor, suffix ?: @""];
    };
    NSNumber *vw = [stats[@"video-params/w"] isKindOfClass:NSNumber.class] ? stats[@"video-params/w"] : nil;
    NSNumber *vh = [stats[@"video-params/h"] isKindOfClass:NSNumber.class] ? stats[@"video-params/h"] : nil;
    NSString *resolution = (vw && vh) ? [NSString stringWithFormat:@"%.0f × %.0f", vw.doubleValue, vh.doubleValue] : @"—";

    NSNumber *dv = [stats[@"current-tracks/video/dolby-vision-profile"] isKindOfClass:NSNumber.class] ? stats[@"current-tracks/video/dolby-vision-profile"] : nil;
    NSString *gamma = [stats[@"video-params/gamma"] isKindOfClass:NSString.class] ? stats[@"video-params/gamma"] : nil;
    NSString *sourceFormat = @"—";
    if (dv && dv.doubleValue > 0) sourceFormat = [NSString stringWithFormat:@"Dolby Vision P%.0f", dv.doubleValue];
    else if ([gamma isEqualToString:@"pq"]) sourceFormat = @"HDR (PQ)";
    else if ([gamma isEqualToString:@"hlg"]) sourceFormat = @"HLG";
    else if (gamma.length > 0) sourceFormat = @"SDR";

    NSDictionary<NSString *, NSString *> *values = @{
        @"video-codec": strVal(@"video-format"),
        @"video-resolution": resolution,
        @"video-fps": numVal(@"container-fps", 2, @" fps"),
        @"video-bitrate": scaledVal(@"video-bitrate", 1000000.0, 1, @" Mbps"),
        @"video-pixfmt": strVal(@"video-params/pixelformat"),
        @"video-hwdec": strVal(@"hwdec-current"),
        @"hdr-source-format": sourceFormat,
        @"hdr-source-primaries": strVal(@"video-params/primaries"),
        @"hdr-source-transfer": strVal(@"video-params/gamma"),
        @"hdr-output-primaries": strVal(@"video-target-params/primaries"),
        @"hdr-output-transfer": strVal(@"video-target-params/gamma"),
        @"hdr-tone-map": strVal(@"tone-mapping"),
        @"hdr-max-cll": numVal(@"video-params/max-cll", 0, @" nits"),
        @"hdr-max-fall": numVal(@"video-params/max-fall", 0, @" nits"),
        @"hdr-output-peak": numVal(@"video-target-params/max-luma", 0, @" nits"),
        @"audio-codec": strVal(@"audio-codec-name"),
        @"audio-channels": strVal(@"audio-params/hr-channels"),
        @"audio-samplerate": numVal(@"audio-params/samplerate", 0, @" Hz"),
        @"audio-bitrate": scaledVal(@"audio-bitrate", 1000.0, 0, @" kbps"),
        @"audio-lang": strVal(@"current-tracks/audio/lang"),
        @"audio-out-channels": strVal(@"audio-out-params/hr-channels"),
        @"stream-buffer": numVal(@"demuxer-cache-duration", 1, @" s"),
        @"stream-cached": scaledVal(@"demuxer-cache-state/total-bytes", 1048576.0, 1, @" MiB"),
        @"stream-rate": scaledVal(@"demuxer-cache-state/raw-input-rate", 1048576.0, 1, @" MiB/s"),
        @"stream-buffering": strVal(@"paused-for-cache"),
        @"health-dropped": numVal(@"frame-drop-count", 0, @""),
        @"health-decoder-drops": numVal(@"decoder-frame-drop-count", 0, @""),
        @"health-avsync": numVal(@"avsync", 3, @" s"),
        @"health-display-fps": numVal(@"display-fps", 2, @" Hz"),
    };
    for (NSString *key in values) {
        self.valueLabels[key].stringValue = values[key];
    }
}
@end

// Native controls are siblings of mpv's Metal surface in the same window.
@interface NativeHUD : NSView <NSPopoverDelegate>
@property (weak) Prototype *player;
@property NSView *transport;
@property NSArray<NSButton *> *transportButtons;
@property NSArray<CinemaMaterialPanel *> *transportSurfaces;
@property NSView *bottom;
@property CinemaMaterialPanel *volumePanel;
@property CinemaMaterialPanel *seekPanel;
@property CinemaMaterialPanel *trackPanel;
@property CinemaSelectionGlass *trackHighlight;
@property NSTextField *mediaLabel;
@property NSTextField *remaining;
@property NSButton *muteButton;
@property CAGradientLayer *fade;
@property CALayer *videoCover;
@property NSButton *play;
@property CinemaSlider *scrub;
@property CinemaSlider *volumeSlider;
@property BOOL volumeExpanded;          // hovering the speaker stretches its circle over the track pill
@property NSTimeInterval volumeHoverAt;
// The pill's width is stepped by hand from wherever it is, so reversing mid-slide can't overshoot.
@property NSTimer *volumeTimer;
@property CGFloat volumeFromWidth;
@property NSTimeInterval volumeSlideStart, volumeSlideDuration;
@property NSTextField *clock;
@property PlaybackInspectorView *inspector;
@property PlaybackInspectorView *popoverInspector;
@property NSButton *infoButton;
@property NSView *transportMerge;
@property NSArray<CinemaSelectionGlass *> *loadingDrops;
@property double dropProgress;      // 0 = drops gathered in the centre, 1 = out on their orbit
@property double dropAngle;
@property NSTimeInterval dropTickAt;
@property NSTimeInterval loadingChangedAt;
@property BOOL springOutPending;   // loading ended; spring the buttons out once the drops have gathered
@property BOOL transportLoading;
@property NSTimeInterval loadingSeenAt;
@property CGFloat hudScale;
@property NSPopover *popover;
@property (weak) NSButton *activeTrackButton;
@property NSArray<NSSlider *> *pictureSliders;
@property NSArray<NSTextField *> *pictureLabels;
@property BOOL showAllAudioTracks;
@property BOOL showAllSubtitleTracks;
@property NSTimeInterval activity;
@property BOOL pointerActivity;
@property BOOL ownsHiddenCursor;
@property NSTimeInterval statsUpdated;
@property CADisplayLink *displayLink API_AVAILABLE(macos(14.0));
// Skip Intro / Skip Credits / Up Next, or a short notice from Lumex. Lumex decides when it applies;
// the pill shows for a few seconds, then only with the rest of the HUD. S activates it.
@property CinemaMaterialPanel *skipPanel;
@property NSButton *skipButton;
@property NSString *skipKind;
@property NSString *skipLabel;
@property NSTimeInterval skipShownAt;
// The credits window: the regular controls give way to Back to full screen and Close.
@property (nonatomic) BOOL compact;
@property CinemaMaterialPanel *compactPanel;
@property NSButton *expandButton;
@property NSButton *closeButton;
- (void)wake;
- (void)resumeDisplay;
- (void)refresh;
- (void)updateVideoCover;
- (void)toggleInspector;
- (void)setSkipPrompt:(NSString *)kind label:(NSString *)label;
- (void)setCompact:(BOOL)compact;
- (BOOL)activateSkipPrompt;
@end

@implementation NativeHUD
- (NSButton *)button:(NSString *)title symbol:(NSString *)symbol action:(SEL)action in:(NSView *)parent {
    NSButton *b = [NSButton buttonWithTitle:title target:self action:action];
    if (symbol) { b.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:title]; b.imagePosition = NSImageOnly; }
    b.bordered = NO;
    b.imageScaling = NSImageScaleProportionallyDown;
    b.symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:18 weight:NSFontWeightRegular];
    b.contentTintColor = [NSColor colorWithWhite:0.95 alpha:1];
    b.toolTip = title;
    [b setAccessibilityLabel:title];
    [parent addSubview:b];
    return b;
}
- (NSView *)panel {
    NSView *v = [NSView new]; v.wantsLayer = YES;
    v.layer.backgroundColor = NSColor.clearColor.CGColor;
    v.layer.cornerRadius = 10;
    v.layer.borderWidth = 0;
    v.layer.borderColor = [NSColor colorWithWhite:1 alpha:0.075].CGColor;
    [self addSubview:v]; return v;
}
- (instancetype)initWithFrame:(NSRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.wantsLayer = YES;
        self.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        self.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        self.fade = [CAGradientLayer layer];
        self.fade.colors = @[(__bridge id)[NSColor colorWithWhite:0 alpha:0.60].CGColor,
            (__bridge id)[NSColor colorWithWhite:0 alpha:0.12].CGColor, (__bridge id)NSColor.clearColor.CGColor];
        self.fade.locations = @[@0,@0.39,@1];
        [self.layer addSublayer:self.fade];
        // Below the controls and their fade; hides the picture while a movie loads.
        self.videoCover = [CALayer layer];
        self.videoCover.backgroundColor = NSColor.blackColor.CGColor;
        self.videoCover.opacity = 0;
        [self.layer insertSublayer:self.videoCover below:self.fade];
        self.transport = [self panel]; self.bottom = [self panel];
        self.seekPanel = [CinemaMaterialPanel new]; [self.bottom addSubview:self.seekPanel];
        self.trackPanel = [CinemaMaterialPanel new]; [self.bottom addSubview:self.trackPanel];
        // Added after the track pill so the expanded volume pill sits on top of it.
        self.volumePanel = [CinemaMaterialPanel new]; [self.bottom addSubview:self.volumePanel];
        self.volumePanel.content.clipsToBounds = YES;   // hides the slider until the circle stretches
        self.trackPanel.clipsToBounds = NO; self.trackPanel.material.clipsToBounds = NO; self.trackPanel.content.clipsToBounds = NO;
        setGlassEffectInteractive(self.trackPanel.material, YES);
        self.trackHighlight = [CinemaSelectionGlass new];
        self.trackHighlight.clipsToBounds = NO; self.trackHighlight.material.clipsToBounds = NO; self.trackHighlight.content.clipsToBounds = NO;
        self.trackHighlight.alphaValue = 0;
        if (@available(macOS 26.0, *)) {
            NSGlassEffectView *glass = (NSGlassEffectView *)self.trackHighlight.material;
            glass.tintColor = [NSColor colorWithWhite:1 alpha:0.12];
            setGlassEffectInteractive(glass, YES);
        }
        [self.trackPanel.content addSubview:self.trackHighlight];
        [self button:@"Back 10 seconds" symbol:@"gobackward.10" action:@selector(back:) in:self.transport].frame = NSMakeRect(5, 5, 44, 40);
        self.play = [self button:@"Play / Pause" symbol:@"pause.fill" action:@selector(pause:) in:self.transport];
        self.play.frame = NSMakeRect(52, 5, 58, 40);
        [self button:@"Forward 10 seconds" symbol:@"goforward.10" action:@selector(forward:) in:self.transport].frame = NSMakeRect(113, 5, 44, 40);
        self.transportButtons = (NSArray<NSButton *> *)self.transport.subviews.copy;
        // On macOS 26+, a glass container blends the three surfaces into one shape as the
        // side buttons converge on play/pause for the loading state.
        NSView *surfaceHost = self.transport;
        if (@available(macOS 26.0, *)) {
            NSGlassEffectContainerView *merge = [NSGlassEffectContainerView new];
            merge.spacing = 6;
            NSView *mergeContent = [NSView new];
            merge.contentView = mergeContent;
            merge.clipsToBounds = NO; mergeContent.clipsToBounds = NO;
            [self.transport addSubview:merge];
            self.transportMerge = merge; surfaceHost = mergeContent;
        }
        NSMutableArray *surfaces = [NSMutableArray new];
        for (NSButton *button in self.transportButtons) {
            CinemaMaterialPanel *surface = [[CinemaMaterialPanel alloc] initWithFrame:button.frame];
            surface.clipsToBounds = NO; surface.material.clipsToBounds = NO; surface.content.clipsToBounds = NO;
            [button removeFromSuperview]; [surface.content addSubview:button];
            [surfaceHost addSubview:surface]; [surfaces addObject:surface];
        }
        self.transportSurfaces = surfaces;
        // Loading: small glass drops that orbit where play/pause was. They share the glass
        // container, so neighbours that drift close briefly melt together like liquid.
        NSMutableArray *drops = [NSMutableArray new];
        for (NSInteger i = 0; i < 6; i++) {
            CinemaSelectionGlass *drop = [CinemaSelectionGlass new];
            if (@available(macOS 26.0, *)) ((NSGlassEffectView *)drop.material).tintColor = [NSColor colorWithWhite:1 alpha:0.16];
            drop.alphaValue = 0; drop.hidden = YES;
            [surfaceHost addSubview:drop]; [drops addObject:drop];
        }
        self.loadingDrops = drops;
        self.hudScale = 1;
        self.scrub = [CinemaSlider sliderWithValue:0 minValue:0 maxValue:1 target:self action:@selector(seek:)];
        self.scrub.cell = [CinemaSliderCell new];
        self.scrub.target = self; self.scrub.action = @selector(seek:); self.scrub.minValue = 0; self.scrub.maxValue = 1;
        [self.scrub setAccessibilityLabel:@"Playback position"];
        self.scrub.continuous = YES;
        self.scrub.commitOnMouseUp = YES;
        [self.seekPanel.content addSubview:self.scrub];
        self.clock = [NSTextField labelWithString:@"0:00 / 0:00"]; self.clock.font = [NSFont monospacedDigitSystemFontOfSize:12 weight:NSFontWeightRegular]; [self.seekPanel.content addSubview:self.clock];
        // Volume is a speaker circle left of the track pill; hovering it stretches the circle right over
        // the pill and reveals the slider.
        self.muteButton = [self button:@"Mute" symbol:@"speaker.wave.2" action:@selector(mute:) in:self.volumePanel.content];
        self.volumeSlider = [CinemaSlider sliderWithValue:15 minValue:0 maxValue:100 target:self action:@selector(volume:)];
        self.volumeSlider.cell = [CinemaSliderCell new];
        self.volumeSlider.target = self; self.volumeSlider.action = @selector(volume:); self.volumeSlider.minValue = 0; self.volumeSlider.maxValue = 1; self.volumeSlider.continuous = YES;
        [self.volumeSlider setAccessibilityLabel:@"Volume"];
        self.volumeSlider.hidden = YES; self.volumeSlider.alphaValue = 0;
        [self.volumePanel.content addSubview:self.volumeSlider];
        self.mediaLabel = [NSTextField labelWithString:@""]; self.mediaLabel.font = [NSFont systemFontOfSize:23 weight:NSFontWeightBold];
        self.mediaLabel.lineBreakMode = NSLineBreakByTruncatingTail; [self.bottom addSubview:self.mediaLabel];
        self.remaining = [NSTextField labelWithString:@"--:--"]; self.remaining.font = self.clock.font; self.remaining.alignment = NSTextAlignmentRight; [self.seekPanel.content addSubview:self.remaining];
        [self button:@"Audio" symbol:@"waveform" action:@selector(tracks:) in:self.trackPanel.content].tag = 1;
        [self button:@"Subtitles" symbol:@"captions.bubble" action:@selector(tracks:) in:self.trackPanel.content].tag = 2;
        self.infoButton = [self button:@"Playback info" symbol:@"info.circle" action:@selector(showInspectorPopover:) in:self.trackPanel.content];
        self.infoButton.tag = 3;
        [self button:@"Picture" symbol:@"circle.lefthalf.filled" action:@selector(showPicturePopover:) in:self.trackPanel.content].tag = 4;
        self.skipPanel = [CinemaMaterialPanel new];
        self.skipPanel.hidden = YES;
        [self addSubview:self.skipPanel];
        self.skipButton = [self button:@"Skip" symbol:nil action:@selector(skipPressed:) in:self.skipPanel.content];
        self.compactPanel = [CinemaMaterialPanel new];
        self.compactPanel.hidden = YES;
        [self addSubview:self.compactPanel];
        self.expandButton = [self button:@"Back to full screen" symbol:@"arrow.up.left.and.arrow.down.right" action:@selector(compactExpand:) in:self.compactPanel.content];
        self.closeButton = [self button:@"Close" symbol:@"xmark" action:@selector(compactClose:) in:self.compactPanel.content];
        self.inspector = [[PlaybackInspectorView alloc] initWithFrame:NSZeroRect];
        self.inspector.hidden = YES;
        [self addSubview:self.inspector];
        // Focus changes decide whether the hidden HUD owns the cursor; let refresh settle it again.
        NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
        for (NSNotificationName name in @[NSApplicationDidBecomeActiveNotification, NSApplicationDidResignActiveNotification,
                                          NSWindowDidBecomeKeyNotification, NSWindowDidResignKeyNotification])
            [nc addObserver:self selector:@selector(resumeDisplay) name:name object:nil];
        [self wake];
    } return self;
}
- (void)viewDidMoveToWindow {
    [super viewDidMoveToWindow];
    if (!self.window) [self setPlaybackCursorHidden:NO];
    if (@available(macOS 14.0, *)) {
        [self.displayLink invalidate]; self.displayLink = nil;
        if (self.window) {
            self.displayLink = [self displayLinkWithTarget:self selector:@selector(displayFrame:)];
            self.displayLink.preferredFrameRateRange = CAFrameRateRangeMake(30, 144, 144);
            [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
        }
    }
}
- (void)dealloc { [NSNotificationCenter.defaultCenter removeObserver:self]; if (_ownsHiddenCursor) [NSCursor unhide]; }
- (void)displayFrame:(id)sender { [self refresh]; }
/** The display link pauses once the HUD is hidden and idle; any activity or loading resumes it. */
- (void)resumeDisplay {
    if (@available(macOS 14.0, *)) { if (self.displayLink.paused) self.displayLink.paused = NO; }
}
- (BOOL)displaySettled {
    Prototype *p = self.player;
    if (!self.transport.hidden || self.transportLoading || self.dropProgress > 0) return NO;
    if (p.buffering || p.startupTransition || p.fullscreenTransition || p.seekLoading) return NO;
    if (!self.skipPanel.hidden || !self.compactPanel.hidden) return NO;
    return self.inspector.hidden && !self.popover.shown && !self.scrub.userTracking;
}
- (NSRect)transportRestFrame:(NSButton *)button {
    CGFloat scale = self.hudScale;
    if (button == self.play) return NSMakeRect(118*scale,16*scale,76*scale,76*scale);
    return NSMakeRect((button.action == @selector(back:) ? 16 : 244)*scale,28*scale,52*scale,52*scale);
}
// Loading: the skip buttons slide into play/pause and the merged glass dissolves into
// orbiting drops (tickDrops); when loading ends they gather back and the buttons spring out.
- (void)applyTransportState:(BOOL)animated {
    BOOL loading = self.transportLoading;
    BOOL reduceMotion = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    NSRect playRect = [self transportRestFrame:self.play];
    for (NSButton *button in self.transportButtons) {
        CinemaMaterialPanel *surface = self.transportSurfaces[[self.transportButtons indexOfObjectIdenticalTo:button]];
        NSRect rect = [self transportRestFrame:button];
        if (button != self.play && loading && !reduceMotion) {
            rect.origin.x = NSMidX(playRect) - rect.size.width/2;
            rect.origin.y = NSMidY(playRect) - rect.size.height/2;
        }
        CinemaMaterialPanel *target = animated ? surface.animator : surface;
        target.frame = rect;
        surface.cornerRadius = rect.size.height/2;
        button.frame = (NSRect){NSZeroPoint, rect.size};
        button.enabled = !loading;
        surface.hidden = NO;
        (animated ? button.animator : button).alphaValue = loading ? 0 : 1;
    }
}
- (void)setTransportLoading:(BOOL)loading animated:(BOOL)animated {
    if (loading == self.transportLoading) return;
    self.transportLoading = loading;
    self.loadingChangedAt = NSProcessInfo.processInfo.systemUptime;
    [self.play setAccessibilityLabel:loading ? @"Loading" : @"Play / Pause"];
    self.springOutPending = NO;
    if (!animated || self.transport.hidden) { self.dropProgress = 0; [self applyTransportState:NO]; return; }
    // The drops gather back first; tickDrops springs the buttons out when they're in.
    if (!loading && self.dropProgress > 0) { self.springOutPending = YES; return; }
    [self springTransport];
}
- (void)springTransport {
    BOOL loading = self.transportLoading;
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
        ctx.duration = loading ? 0.16 : 0.34;
        ctx.timingFunction = loading
            ? [CAMediaTimingFunction functionWithControlPoints:0.4 :0 :0.2 :1]
            : [CAMediaTimingFunction functionWithControlPoints:0.2 :1.25 :0.4 :1];
        ctx.allowsImplicitAnimation = YES;
        [self applyTransportState:YES];
    } completionHandler:nil];
}
// Shrinks the gathered transport glass toward the play/pause centre (0 = full, 1 = gone).
// Glass ignores alphaValue, so it has to get smaller instead of fading.
- (void)applyCollapse:(double)k {
    NSRect playRect = [self transportRestFrame:self.play];
    CGFloat maxSize = playRect.size.width * (1 - k);
    for (NSButton *button in self.transportButtons) {
        CinemaMaterialPanel *surface = self.transportSurfaces[[self.transportButtons indexOfObjectIdenticalTo:button]];
        NSRect rest = [self transportRestFrame:button];
        if (k <= 0) {
            // Converged (loading) or at rest; applyTransportState/springTransport own the frame.
            if (button == self.play || self.transportLoading || self.springOutPending) {
                NSRect r = rest;
                if (button != self.play && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
                    r.origin.x = NSMidX(playRect) - r.size.width/2; r.origin.y = NSMidY(playRect) - r.size.height/2;
                }
                surface.frame = r;
                surface.cornerRadius = r.size.height/2;
                button.frame = (NSRect){NSZeroPoint, r.size};
            }
            surface.hidden = NO;
            continue;
        }
        CGFloat size = MIN(rest.size.width, maxSize);
        surface.hidden = size < 2;
        surface.frame = NSMakeRect(NSMidX(playRect) - size/2, NSMidY(playRect) - size/2, size, size);
        surface.cornerRadius = size/2;
        button.frame = (NSRect){NSZeroPoint, surface.frame.size};
    }
}
// Driven every display frame from refresh: drops burst out of the centre, orbit, and wobble.
- (void)tickDrops {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    double dt = MIN(0.05, MAX(0, now - self.dropTickAt)); self.dropTickAt = now;
    // Wait for the skip buttons to finish sliding in before the glass dissolves.
    BOOL out = self.transportLoading && now - self.loadingChangedAt > 0.12;
    double p = self.dropProgress;
    p = out ? MIN(1, p + dt/0.3) : MAX(0, p - dt/0.22);
    self.dropProgress = p;
    if (p <= 0) {
        if (!self.loadingDrops.firstObject.hidden) {
            for (CinemaSelectionGlass *drop in self.loadingDrops) { drop.hidden = YES; drop.alphaValue = 0; }
            // Glass is back at full size in the centre; now the buttons can spring out.
            [self applyCollapse:0];
            if (self.springOutPending) { self.springOutPending = NO; [self springTransport]; }
        }
        self.dropAngle = 0;
        return;
    }
    // The merged glass shrinks away into the centre as the drops leave it (and grows back as they return).
    // The circle is gone in the first ~40% of the burst, so it never hides the drops.
    double k = MIN(1, p/0.4);
    [self applyCollapse:k*k*(3-2*k)];
    BOOL reduceMotion = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    if (!reduceMotion) self.dropAngle += dt;   // orbit clock, in seconds
    // Ease out with a little overshoot, so the drops spring out to their orbit.
    double q = p - 1, e = 1 + 2.4*q*q*q + 1.4*q*q;
    CGFloat scale = self.hudScale;
    NSRect playRect = [self transportRestFrame:self.play];
    CGPoint c = CGPointMake(NSMidX(playRect), NSMidY(playRect));
    NSUInteger n = self.loadingDrops.count;
    [CATransaction begin]; [CATransaction setDisableActions:YES];
    for (NSUInteger i = 0; i < n; i++) {
        CinemaSelectionGlass *drop = self.loadingDrops[i];
        // Equal-spaced drops on a 270° arc that turns as one piece, like a classic loader: each lap
        // eases in, whips round, and eases off. The lead drop is full size and brightest; each drop
        // behind it is a little smaller and fainter, so the arc reads as a comet tail.
        double tail = n > 1 ? (double)i / (n - 1) : 0;   // 0 at the lead, 1 at the last drop
        CGFloat size = 16 * (1 - 0.45*tail) * scale * MIN(1, 0.35 + 0.65*e);
        CGFloat radius = 30 * scale * e;
        const double period = 1.2, surge = 0.8;   // surge < 1 keeps the ring moving at the slowest point
        double u = 2*M_PI*self.dropAngle/period;
        double travel = u - surge*sin(u);
        const double spacing = n > 1 ? (1.5*M_PI - 31*M_PI/180) / (n - 1) : 0;
        double a = M_PI/2 - travel + i * spacing;   // clockwise orbit, so later drops sit behind the lead
        drop.hidden = NO;
        drop.frame = NSMakeRect(c.x + radius*cos(a) - size/2, c.y + radius*sin(a) - size/2, size, size);
        drop.cornerRadius = size/2;
        double alpha = MIN(1, p*2) * (1 - 0.7*tail);
        if (reduceMotion) alpha *= 0.45 + 0.55*(0.5 + 0.5*sin(now*4 - i*0.9));
        drop.alphaValue = alpha;
    }
    [CATransaction commit];
}
- (void)layout {
    [super layout];
    [CATransaction begin]; [CATransaction setDisableActions:YES];
    CGFloat w = self.bounds.size.width, h = self.bounds.size.height;
    // Centred, width-capped timeline column (matching the Windows HUD) and generous, separate transport targets.
    // Windowed playback keeps the controls at full size; they only shrink when the window is too
    // small to fit them, and only grow on large (typically fullscreen) surfaces.
    CGFloat fit = MIN(1,MAX(0.75,MIN(w/640,h/400)));
    CGFloat grow = MIN(1.25,MIN(w/1600,h/900));
    CGFloat scale = MAX(fit,grow);
    CGFloat inset = 12*scale;
    self.fade.frame = self.bounds;
    self.videoCover.frame = self.bounds;
    // Extra bounds let the native glass press expansion and shadow overflow safely.
    self.transport.frame = NSMakeRect((w-312*scale)/2,(h-108*scale)/2,312*scale,108*scale);
    self.transport.clipsToBounds = NO; self.transport.layer.masksToBounds = NO;
    self.hudScale = scale;
    self.transportMerge.frame = self.transport.bounds;
    self.play.symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:32*scale weight:NSFontWeightRegular];
    for (NSButton *button in self.transportButtons) {
        if (button != self.play)
            button.symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:24*scale weight:NSFontWeightRegular];
        button.clipsToBounds = NO; button.layer.masksToBounds = NO;
        button.bordered = NO;
    }
    [self applyTransportState:NO];
    // Like the Windows HUD, the timeline/title column is capped and centred under the transport
    // instead of running edge to edge on wide windows.
    CGFloat barW = MIN(MAX(0,w-2*inset), 1080*scale);
    self.bottom.frame = NSMakeRect(round((w-barW)/2),20*scale,barW,84*scale);
    CGFloat b = self.bottom.bounds.size.width;
    self.seekPanel.frame = NSMakeRect(0,0,b,28*scale);
    self.seekPanel.cornerRadius = 14*scale;
    self.scrub.frame = NSMakeRect(64*scale,2*scale,MAX(0,b-128*scale),24*scale);
    ((CinemaSliderCell *)self.scrub.cell).visualScale = scale;
    ((CinemaSliderCell *)self.volumeSlider.cell).visualScale = scale;
    self.mediaLabel.frame = NSMakeRect(0,38*scale,MAX(0,b-182*scale),32*scale);
    self.mediaLabel.font = [NSFont systemFontOfSize:20*scale weight:NSFontWeightSemibold];
    self.clock.frame = NSMakeRect(8*scale,8*scale,52*scale,12*scale);
    self.remaining.frame = NSMakeRect(MAX(0,b-60*scale),8*scale,52*scale,12*scale);
    self.clock.font = self.remaining.font = [NSFont monospacedDigitSystemFontOfSize:9*scale weight:NSFontWeightMedium];
    self.clock.textColor = self.remaining.textColor = [NSColor colorWithWhite:0.66 alpha:1];
    // Speaker circle, an 8pt gap, then the track pill at the right edge of the column.
    self.trackPanel.frame = NSMakeRect(MAX(0,b-132*scale),38*scale,132*scale,30*scale);
    self.trackPanel.cornerRadius = 15*scale;
    for (NSView *v in self.trackPanel.content.subviews) if (v.tag >= 1 && v.tag <= 4) {
        // Audio, Subtitles, Picture (tag 4), Playback info (tag 3).
        NSInteger slot = v.tag == 4 ? 2 : v.tag == 3 ? 3 : v.tag - 1;
        v.frame = NSMakeRect((3 + slot * 32)*scale,0,30*scale,30*scale);
        ((NSButton *)v).symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:18*scale weight:NSFontWeightRegular];
    }
    [self stepVolumePanel];
    self.volumePanel.cornerRadius = 15*scale;
    self.muteButton.symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:17*scale weight:NSFontWeightRegular];
    // The slider keeps its expanded frame; the collapsed circle simply clips it away.
    self.muteButton.frame = NSMakeRect(0,0,30*scale,30*scale);
    self.volumeSlider.frame = NSMakeRect(32*scale,3*scale,MAX(0,[self volumePanelFrame:YES].size.width-44*scale),24*scale);
    if (self.activeTrackButton) {
        self.trackHighlight.frame = [self.trackPanel.content convertRect:self.activeTrackButton.bounds fromView:self.activeTrackButton];
        self.trackHighlight.cornerRadius = self.trackHighlight.bounds.size.height/2;
    }
    CGFloat titleInset = (self.window.styleMask & NSWindowStyleMaskFullScreen) || self.player.mpvFullscreen ? 0 : 52;
    // Right-aligned with the centred bottom bar rather than the window edge.
    CGFloat barRight = NSMaxX(self.bottom.frame);
    CGFloat cardW = MIN(620, MAX(0, w - 2*inset));
    CGFloat maxCardH = MAX(0, h - titleInset - 2*inset);
    CGFloat cardH = MIN(406, maxCardH);
    self.inspector.frame = NSMakeRect(MAX(inset, barRight - cardW), MAX(inset, h - titleInset - inset - cardH), cardW, cardH);
    // The skip pill sits right-aligned just above the timeline column.
    CGFloat skipH = 38*scale;
    CGFloat skipW = MAX(132*scale, ceil(self.skipButton.attributedTitle.size.width) + 40*scale);
    self.skipPanel.frame = NSMakeRect(MAX(inset, barRight - skipW), NSMaxY(self.bottom.frame) + 12*scale, skipW, skipH);
    self.skipPanel.cornerRadius = skipH/2;
    self.skipButton.frame = NSMakeRect(0, 0, skipW, skipH);
    // Credits window: two round buttons in the top-right corner.
    CGFloat cb = 28, pad = 4;
    NSSize compactSize = NSMakeSize(2*cb + 2*pad + 4, cb + 2*pad);
    self.compactPanel.frame = NSMakeRect(MAX(0, w - compactSize.width - 10), MAX(0, h - compactSize.height - 10), compactSize.width, compactSize.height);
    self.compactPanel.cornerRadius = compactSize.height/2;
    self.expandButton.frame = NSMakeRect(pad, pad, cb, cb);
    self.closeButton.frame = NSMakeRect(pad + cb + 4, pad, cb, cb);
    for (NSButton *b in @[self.expandButton, self.closeButton])
        b.symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:13 weight:NSFontWeightSemibold];
    [CATransaction commit];
}
- (NSView *)hitTest:(NSPoint)point {
    NSView *hit = [super hitTest:point];
    return hit == self ? nil : hit;
}
/** Collapsed: a circle just left of the track pill. Expanded: a pill stretching right over it. */
- (NSRect)volumePanelFrame:(BOOL)expanded {
    CGFloat scale = self.hudScale > 0 ? self.hudScale : 1;
    CGFloat left = MAX(0,NSMinX(self.trackPanel.frame)-38*scale);
    return NSMakeRect(left,NSMinY(self.trackPanel.frame),expanded ? NSMaxX(self.trackPanel.frame)-left : 30*scale,30*scale);
}
/** Fades the track pill out of the way; glass sliding over its white icons smears them. */
- (void)fadeTrackPanel:(CGFloat)alpha duration:(NSTimeInterval)duration delay:(NSTimeInterval)delay {
    BOOL expanded = self.volumeExpanded;
    void (^fade)(void) = ^{
        if (self.volumeExpanded != expanded) return;   // reversed before the delay ran
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = duration; ctx.allowsImplicitAnimation = YES;
            self.trackPanel.animator.alphaValue = alpha;
        } completionHandler:nil];
    };
    if (delay <= 0) fade();
    else dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay*NSEC_PER_SEC)), dispatch_get_main_queue(), fade);
}
- (void)setVolumeExpanded:(BOOL)expanded animated:(BOOL)animated {
    if (expanded == self.volumeExpanded) return;
    self.volumeExpanded = expanded;
    NSRect target = [self volumePanelFrame:expanded];
    // Reduced motion: jump the size, keep a short crossfade.
    BOOL resize = animated && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    self.volumeSlider.hidden = NO;
    if (!resize) { [self.volumeTimer invalidate]; self.volumeTimer = nil; self.volumePanel.frame = target; }
    // The volume pill sits above the track pill, so it takes the clicks while open.
    if (!animated) {
        self.volumeSlider.alphaValue = expanded ? 1 : 0; self.trackPanel.alphaValue = expanded ? 0 : 1;
        self.volumeSlider.hidden = !expanded; return;
    }
    const NSTimeInterval slide = expanded ? 0.4 : 0.3;
    if (resize) {
        self.volumeFromWidth = self.volumePanel.frame.size.width;
        self.volumeSlideStart = NSProcessInfo.processInfo.systemUptime;
        self.volumeSlideDuration = slide;
        if (!self.volumeTimer) {
            __weak typeof(self) weakSelf = self;
            self.volumeTimer = [NSTimer timerWithTimeInterval:1.0/120 repeats:YES block:^(NSTimer *t) { [weakSelf stepVolumePanel]; }];
            [NSRunLoop.mainRunLoop addTimer:self.volumeTimer forMode:NSRunLoopCommonModes];
        }
        [self stepVolumePanel];
    }
    // Opening: the track pill is gone before the volume pill grows into its space.
    // Closing: it returns once the volume pill has mostly retracted.
    if (expanded) [self fadeTrackPanel:0 duration:0.12 delay:0];
    else [self fadeTrackPanel:1 duration:0.2 delay:slide*0.55];
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
        ctx.duration = slide;
        ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.25 :0.8 :0.25 :1];
        ctx.allowsImplicitAnimation = YES;
        self.volumeSlider.animator.alphaValue = expanded ? 1 : 0;
    } completionHandler:^{
        if (self.volumeExpanded == expanded) self.volumeSlider.hidden = !expanded;
    }];
}
/** Places the pill at its eased width between where the last slide started and the current target. */
- (void)stepVolumePanel {
    NSRect frame = [self volumePanelFrame:self.volumeExpanded];
    if (self.volumeTimer) {
        double t = self.volumeSlideDuration > 0 ? MIN(1,MAX(0,(NSProcessInfo.processInfo.systemUptime-self.volumeSlideStart)/self.volumeSlideDuration)) : 1;
        double eased = 1-pow(1-t,3);
        frame.size.width = self.volumeFromWidth + (frame.size.width-self.volumeFromWidth)*eased;
        if (t >= 1) { [self.volumeTimer invalidate]; self.volumeTimer = nil; }
    }
    [CATransaction begin]; [CATransaction setDisableActions:YES];
    self.volumePanel.frame = frame;
    [CATransaction commit];
}
/** Hovering the speaker opens the slider; it stays open while the pointer is on the pill or dragging. */
- (void)updateVolumeHoverAtPoint:(NSPoint)point now:(NSTimeInterval)now {
    if (self.bottom.hidden) { [self setVolumeExpanded:NO animated:NO]; return; }
    NSRect speaker = [self convertRect:self.muteButton.bounds fromView:self.muteButton];
    NSRect pill = [self convertRect:self.volumePanel.bounds fromView:self.volumePanel];
    BOOL hover = self.pointerActivity && (NSPointInRect(point,speaker) || (self.volumeExpanded && NSPointInRect(point,pill)));
    if (hover || self.volumeSlider.userTracking) self.volumeHoverAt = now;
    if (hover && !self.volumeExpanded) [self setVolumeExpanded:YES animated:YES];
    else if (self.volumeExpanded && !self.volumeSlider.userTracking && now - self.volumeHoverAt > 0.12) [self setVolumeExpanded:NO animated:YES];
}
- (void)setPlaybackCursorHidden:(BOOL)hidden {
    if (hidden == self.ownsHiddenCursor) return;
    self.ownsHiddenCursor = hidden;
    if (hidden) [NSCursor hide]; else [NSCursor unhide];
}
/** Covers at once; uncovers with a short fade into the movie. */
- (void)updateVideoCover {
    float target = self.player.videoCovered ? 1 : 0;
    if (self.videoCover.opacity == target) return;
    [CATransaction begin];
    if (target > 0) [CATransaction setDisableActions:YES];
    else [CATransaction setAnimationDuration:0.25];
    self.videoCover.opacity = target;
    [CATransaction commit];
}
- (void)setHUDOpacity:(CGFloat)opacity {
    self.transport.alphaValue = opacity; self.bottom.alphaValue = opacity; self.compactPanel.alphaValue = opacity;
    [CATransaction begin]; [CATransaction setDisableActions:YES]; self.fade.opacity = opacity; [CATransaction commit];
}
- (void)wake {
    [self resumeDisplay]; [self setPlaybackCursorHidden:NO]; [self setHUDOpacity:1];
    self.activity = NSProcessInfo.processInfo.systemUptime;
    // The credits window only offers Back to full screen and Close.
    BOOL compact = self.compact;
    self.transport.hidden = compact; self.bottom.hidden = compact; self.fade.hidden = compact;
    self.compactPanel.hidden = !compact;
}
- (NSString *)time:(double)t { NSInteger n = MAX(0,(NSInteger)t); return n >= 3600 ? [NSString stringWithFormat:@"%ld:%02ld:%02ld",(long)(n/3600),(long)(n/60%60),(long)(n%60)] : [NSString stringWithFormat:@"%ld:%02ld",(long)(n/60),(long)(n%60)]; }
- (void)updateVisibilityAtPoint:(NSPoint)point now:(NSTimeInterval)now {
    // Keep the loading ring visible throughout startup/refilling.
    Prototype *p = self.player;
    if (self.transportLoading || p.buffering || p.startupTransition || p.fullscreenTransition || p.seekLoading) { [self wake]; return; }
    // Opening the movie beneath a stationary pointer is not a hover interaction.
    BOOL hover = self.popover.shown || (self.pointerActivity && !self.bottom.hidden &&
        (NSPointInRect(point,self.bottom.frame) || NSPointInRect(point,self.transport.frame) || NSPointInRect(point,self.skipPanel.frame)))
        || (self.compact && !self.compactPanel.hidden && NSPointInRect(point,self.compactPanel.frame));
    NSTimeInterval idle = now-self.activity;
    CGFloat progress = hover ? 0 : MIN(1, MAX(0, (idle-2.25)/0.25));
    if (NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) progress = idle >= 2.5 && !hover ? 1 : 0;
    [self setHUDOpacity:1-progress*progress*(3-2*progress)];
    BOOL hide = !hover && idle >= 2.5;
    [self setPlaybackCursorHidden:hide && NSApp.isActive && self.window.keyWindow && NSPointInRect(point,self.bounds)];
    if (hide) {
        self.transport.hidden = YES; self.bottom.hidden = YES; self.fade.hidden = YES; self.compactPanel.hidden = YES;
    }
}
/** The pill shows for a few seconds after it appears, then only while the rest of the HUD does. */
- (void)updateSkipVisibility:(NSTimeInterval)now {
    BOOL notice = [self.skipKind isEqualToString:@"notice"];
    BOOL fresh = now - self.skipShownAt < 6;
    BOOL hudShown = !self.bottom.hidden;
    BOOL show = self.skipKind != nil && !self.compact && (notice || fresh || hudShown);
    if (self.skipPanel.hidden == !show) return;
    self.skipPanel.hidden = !show;
}
- (void)setSkipPrompt:(NSString *)kind label:(NSString *)label {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    BOOL changed = !(kind == self.skipKind || [kind isEqualToString:self.skipKind]) || ![label isEqualToString:self.skipLabel];
    self.skipKind = kind;
    self.skipLabel = label ?: @"";
    if (kind) {
        CGFloat scale = self.hudScale > 0 ? self.hudScale : 1;
        NSDictionary *attrs = @{ NSFontAttributeName: [NSFont systemFontOfSize:14*scale weight:NSFontWeightSemibold],
                                 NSForegroundColorAttributeName: [NSColor colorWithWhite:0.97 alpha:1] };
        self.skipButton.attributedTitle = [[NSAttributedString alloc] initWithString:self.skipLabel attributes:attrs];
        BOOL notice = [kind isEqualToString:@"notice"];
        self.skipButton.toolTip = notice ? nil : [self.skipLabel stringByAppendingString:@" (S)"];
        [self.skipButton setAccessibilityLabel:self.skipLabel];
        if (changed) self.skipShownAt = now;
        self.needsLayout = YES;
    }
    [self resumeDisplay];
    [self updateSkipVisibility:now];
}
- (BOOL)activateSkipPrompt {
    if (!self.skipKind || [self.skipKind isEqualToString:@"notice"] || self.compact) return NO;
    [self.player sendNotification:@"event" params:@{ @"type": @"skip", @"kind": self.skipKind }];
    return YES;
}
- (void)skipPressed:(id)sender { [self wake]; [self activateSkipPrompt]; }
- (void)compactExpand:(id)sender { [self.player sendNotification:@"event" params:@{ @"type": @"compact-expand" }]; }
- (void)compactClose:(id)sender { [self.player sendNotification:@"event" params:@{ @"type": @"compact-close" }]; }
- (void)setCompact:(BOOL)compact {
    if (compact == _compact) return;
    _compact = compact;
    if (compact) { [self.popover close]; self.inspector.hidden = YES; }
    [self wake];
    [self updateSkipVisibility:NSProcessInfo.processInfo.systemUptime];
}
- (void)refresh {
    Prototype *p = self.player;
    NSPoint point = [self convertPoint:self.window.mouseLocationOutsideOfEventStream fromView:nil];
    [self updateVisibilityAtPoint:point now:NSProcessInfo.processInfo.systemUptime];
    [self updateSkipVisibility:NSProcessInfo.processInfo.systemUptime];
    [self updateVolumeHoverAtPoint:point now:NSProcessInfo.processInfo.systemUptime];
    // While dragging the scrubber, preview the dragged clock; while a seek is pending, show where it is going.
    double position = self.scrub.userTracking && p.duration > 0
        ? MIN(MAX(0, self.scrub.doubleValue * p.duration), p.duration)
        : (p.seekPendingSince > 0 && isfinite(p.seekTarget) ? MIN(MAX(0, p.seekTarget), MAX(0, p.duration)) : p.position);
    if ([self.scrub acceptsPlaybackFeedback]) self.scrub.doubleValue = p.duration > 0 ? position/p.duration : 0;
    self.scrub.enabled = p.seekable && p.duration > 0;
    if ([self.volumeSlider acceptsPlaybackFeedback]) self.volumeSlider.doubleValue = p.muted ? 0 : 1-sqrt(1-MIN(1,MAX(0,p.volume/100)));
    self.clock.stringValue = [self time:position];
    self.remaining.stringValue = p.duration > 0 ? [@"-" stringByAppendingString:[self time:MAX(0,p.duration-position)]] : @"--:--";
    self.mediaLabel.stringValue = p.mediaTitle ?: @"";
    self.muteButton.image = [NSImage imageWithSystemSymbolName:p.muted ? @"speaker.slash" : @"speaker.wave.2" accessibilityDescription:p.muted ? @"Unmute" : @"Mute"];
    self.scrub.needsDisplay = YES; self.volumeSlider.needsDisplay = YES;
    self.play.image = [NSImage imageWithSystemSymbolName:p.paused ? @"play.fill" : @"pause.fill" accessibilityDescription:p.paused ? @"Play" : @"Pause"];
    // Short gaps (a seek landing just before paused-for-cache turns on) keep the merged state
    // instead of springing the buttons out and straight back in.
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    BOOL loading = p.buffering || p.startupTransition || p.fullscreenTransition || p.seekLoading;
    if (loading) self.loadingSeenAt = now;
    [self setTransportLoading:loading || (self.transportLoading && now - self.loadingSeenAt < 0.15) animated:YES];
    [self updateVideoCover];
    [self tickDrops];
    BOOL liveInspector = !self.inspector.hidden || (self.popover.shown && self.popoverInspector != nil);
    if (liveInspector && NSProcessInfo.processInfo.systemUptime - self.statsUpdated > 0.5) {
        self.statsUpdated = NSProcessInfo.processInfo.systemUptime;
        NSDictionary *stats = [p currentStatsDictionary];
        if (!self.inspector.hidden) [self.inspector updateWithStats:stats];
        if (self.popover.shown && self.popoverInspector) [self.popoverInspector updateWithStats:stats];
    }
    if (@available(macOS 14.0, *)) { if ([self displaySettled]) self.displayLink.paused = YES; }
}
- (void)toggleInspector {
    if (self.popover.shown && self.popoverInspector) {
        [self.popover close];
        return;
    }
    self.inspector.hidden = !self.inspector.hidden;
    if (!self.inspector.hidden) {
        self.statsUpdated = NSProcessInfo.processInfo.systemUptime;
        [self.inspector updateWithStats:[self.player currentStatsDictionary]];
    }
}
- (void)showInspectorPopover:(NSButton *)sender {
    [self wake];
    BOOL closeOnly = self.activeTrackButton == sender;
    [self.popover close];
    if (self.activeTrackButton) [self selectTrackButton:nil];
    if (closeOnly) return;
    self.inspector.hidden = YES;
    NSViewController *vc = [NSViewController new];
    CGFloat cardW = MIN(620, MAX(320, self.bounds.size.width - 48));
    CGFloat cardH = MIN(406, MAX(220, self.bounds.size.height - 100));
    PlaybackInspectorView *view = [[PlaybackInspectorView alloc] initWithFrame:NSMakeRect(0, 0, cardW, cardH)];
    view.appearance = self.appearance;
    [view updateWithStats:[self.player currentStatsDictionary]];
    self.popoverInspector = view;
    self.statsUpdated = NSProcessInfo.processInfo.systemUptime;
    vc.view = view;
    self.popover = [NSPopover new];
    self.popover.behavior = NSPopoverBehaviorTransient;
    self.popover.contentViewController = vc;
    self.popover.delegate = self;
    self.popover.contentSize = NSMakeSize(cardW, cardH);
    [self selectTrackButton:sender];
    [self.popover showRelativeToRect:sender.bounds ofView:sender preferredEdge:NSMaxYEdge];
}
- (void)pause:(id)s { [self wake]; [self.player pause:s]; }
- (void)back:(id)s { [self.player command:@[@"seek",@"-10",@"relative"]]; }
- (void)forward:(id)s { [self.player command:@[@"seek",@"10",@"relative"]]; }
- (void)mute:(id)s { [self.player command:@[@"cycle",@"mute"]]; }
- (void)volume:(CinemaSlider *)s { [self wake]; s.feedbackAfter = NSProcessInfo.processInfo.systemUptime + 0.5; [self.player command:@[@"set",@"volume",[NSString stringWithFormat:@"%f",s.doubleValue*(2-s.doubleValue)*100]]]; }
- (void)seek:(CinemaSlider *)s {
    [self wake];
    double target = s.doubleValue * self.player.duration;
    // Preview the clock while dragging; send one keyframe seek on mouse-up (or keyboard adjustment).
    if (s.userTracking) {
        self.clock.stringValue = [self time:target];
        self.remaining.stringValue = self.player.duration > 0 ? [@"-" stringByAppendingString:[self time:MAX(0, self.player.duration - target)]] : @"--:--";
        return;
    }
    s.feedbackAfter = NSProcessInfo.processInfo.systemUptime + 0.5;
    [self.player command:@[@"seek", [NSString stringWithFormat:@"%f", target], @"absolute+keyframes"]];
}
- (void)scale:(NSSlider *)s { [self.player command:@[@"set",@"sub-scale",s.stringValue]]; }
- (void)brightness:(NSSlider *)s {
    // mpv accepts integer nits; fractional slider strings are rejected.
    double nits = round(s.doubleValue);
    self.player.subBrightness = nits;
    NSString *value = [NSString stringWithFormat:@"%.0f", nits];
    for (NSString *property in @[@"sub-hdr-peak",@"image-subs-hdr-peak"]) [self.player command:@[@"set",property,value]];
}
- (void)showPicturePopover:(NSButton *)sender {
    [self wake];
    BOOL closeOnly = self.activeTrackButton == sender;
    [self.popover close];
    if (self.activeTrackButton) [self selectTrackButton:nil];
    if (closeOnly) return;
    NSViewController *vc = [NSViewController new];
    NSStackView *stack = [NSStackView new]; stack.orientation = NSUserInterfaceLayoutOrientationVertical; stack.alignment = NSLayoutAttributeLeading; stack.spacing = 10;
    CinemaMaterialPanel *container = [CinemaMaterialPanel new];
    container.cornerRadius = 16; container.appearance = self.appearance; vc.view = container;
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    [container.content addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.leadingAnchor constraintEqualToAnchor:container.content.leadingAnchor constant:12],
        [stack.trailingAnchor constraintEqualToAnchor:container.content.trailingAnchor constant:-12],
        [stack.topAnchor constraintEqualToAnchor:container.content.topAnchor constant:12],
        [stack.bottomAnchor constraintEqualToAnchor:container.content.bottomAnchor constant:-12]
    ]];
    NSStackView *header = [NSStackView new]; header.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    NSTextField *heading = [NSTextField labelWithString:@"Picture"];
    heading.font = [NSFont systemFontOfSize:14 weight:NSFontWeightSemibold];
    [heading setContentHuggingPriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
    NSButton *reset = [NSButton buttonWithTitle:@"Reset" target:self action:@selector(resetPicture:)];
    reset.bordered = NO; reset.font = [NSFont systemFontOfSize:13];
    [reset setAccessibilityLabel:@"Reset picture"];
    [header addArrangedSubview:heading]; [header addArrangedSubview:reset];
    [header.widthAnchor constraintEqualToConstant:256].active = YES;
    [stack addArrangedSubview:header];
    NSMutableArray *sliders = [NSMutableArray array], *labels = [NSMutableArray array];
    for (NSInteger i = 0; i < PictureCount; i++) {
        NSTextField *label = [NSTextField labelWithString:@""];
        [stack addArrangedSubview:label]; [labels addObject:label];
        NSInteger value = [self.player pictureValue:PictureProperties[i]];
        CinemaMaterialPanel *panel = [self subtitleSliderPanel:MAX(-PictureSliderLimit, MIN(PictureSliderLimit, value))
            min:-PictureSliderLimit max:PictureSliderLimit label:PictureLabels[i] action:@selector(pictureSlider:)];
        NSSlider *slider = (NSSlider *)panel.content.subviews.firstObject;
        slider.tag = i;
        [stack addArrangedSubview:panel]; [sliders addObject:slider];
    }
    self.pictureSliders = sliders; self.pictureLabels = labels;
    [self updatePictureLabels];
    self.popover = [NSPopover new];
    self.popover.behavior = NSPopoverBehaviorTransient;
    self.popover.delegate = self;
    self.popover.contentViewController = vc;
    self.popover.contentSize = NSMakeSize(280, MAX(100, stack.fittingSize.height + 24));
    [self selectTrackButton:sender];
    [self.popover showRelativeToRect:sender.bounds ofView:sender preferredEdge:NSMaxYEdge];
}
- (void)updatePictureLabels {
    for (NSInteger i = 0; i < (NSInteger)self.pictureLabels.count; i++) {
        NSInteger value = [self.player pictureValue:PictureProperties[i]];
        self.pictureLabels[i].stringValue = value ? [NSString stringWithFormat:@"%@  %+ld", PictureLabels[i], (long)value] : PictureLabels[i];
    }
}
- (void)pictureSlider:(NSSlider *)s {
    [self wake];
    NSInteger value = lround(s.doubleValue);
    if (labs(value) <= 1) value = 0; // Snap to neutral near the middle.
    if (s.tag < 0 || s.tag >= PictureCount) return;
    [self.player setPicture:PictureProperties[s.tag] value:value];
    [self updatePictureLabels];
    // Double-clicking a slider returns it to neutral.
    if (NSApp.currentEvent.type == NSEventTypeLeftMouseDown && NSApp.currentEvent.clickCount == 2) {
        s.doubleValue = 0;
        [self.player setPicture:PictureProperties[s.tag] value:0];
        [self updatePictureLabels];
    }
}
- (void)resetPicture:(id)sender {
    [self wake];
    for (NSSlider *slider in self.pictureSliders) {
        slider.doubleValue = 0;
        if (slider.tag >= 0 && slider.tag < PictureCount) [self.player setPicture:PictureProperties[slider.tag] value:0];
    }
    [self updatePictureLabels];
}
- (void)track:(NSButton *)s {
    NSArray *value = s.identifier ? [s.identifier componentsSeparatedByString:@":"] : @[];
    if (value.count == 2 && [value[0] isEqualToString:@"sid"]) [self.player selectSubtitle:value[1]];
    else if (value.count == 2) [self.player command:@[@"set",value[0],value[1]]];
    [self.popover close]; [self wake];
}
- (CinemaSlider *)subtitleSlider:(double)value min:(double)minimum max:(double)maximum label:(NSString *)label action:(SEL)action {
    CinemaSlider *slider = [CinemaSlider new];
    slider.cell = [CinemaSliderCell new];
    slider.target = self; slider.action = action;
    slider.minValue = minimum; slider.maxValue = maximum; slider.doubleValue = value;
    slider.continuous = YES;
    [slider setAccessibilityLabel:label];
    return slider;
}
- (CinemaMaterialPanel *)subtitleSliderPanel:(double)value min:(double)minimum max:(double)maximum label:(NSString *)label action:(SEL)action {
    CinemaMaterialPanel *panel = [[CinemaMaterialPanel alloc] initWithFrame:NSMakeRect(0,0,256,32)];
    panel.cornerRadius = 16;
    CinemaSlider *slider = [self subtitleSlider:value min:minimum max:maximum label:label action:action];
    slider.frame = NSMakeRect(16,4,224,24);
    slider.autoresizingMask = NSViewWidthSizable;
    [panel.content addSubview:slider];
    [panel.widthAnchor constraintEqualToConstant:256].active = YES;
    [panel.heightAnchor constraintEqualToConstant:32].active = YES;
    return panel;
}
- (void)selectTrackButton:(NSButton *)button {
    self.activeTrackButton.state = NSControlStateValueOff;
    self.activeTrackButton.bordered = NO;
    self.activeTrackButton = button;
    NSRect target = self.trackHighlight.frame;
    if (button) {
        button.bordered = NO;
        button.state = NSControlStateValueOn;
        target = [self.trackPanel.content convertRect:button.bounds fromView:button];
        self.trackHighlight.cornerRadius = target.size.height/2;
    }
    // Never animate frame geometry: rapid toggle/resize can overlap AppKit frame
    // animations. Only opacity transitions; every opening uses the button's bounds.
    [self.trackHighlight.layer removeAllAnimations];
    self.trackHighlight.frame = target;
    BOOL reducedMotion = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = reducedMotion ? 0 : 0.16;
        context.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
        self.trackHighlight.animator.alphaValue = button ? 1 : 0;
    } completionHandler:nil];
}
- (void)popoverWillClose:(NSNotification *)notification {
    if (notification.object == self.popover && self.activeTrackButton) [self selectTrackButton:nil];
}
- (void)popoverDidClose:(NSNotification *)notification {
    if (notification.object != self.popover) return;
    self.popoverInspector = nil;
    // Fallback only: don't restart the fade after the native closing animation.
    if (self.activeTrackButton) [self selectTrackButton:nil];
    [self wake];
}
- (void)tracks:(NSButton *)sender {
    [self wake];
    BOOL closeOnly = self.activeTrackButton == sender;
    [self.popover close];
    if (self.activeTrackButton) [self selectTrackButton:nil];
    if (closeOnly) return;
    [self rebuildTrackMenu:sender];
}
- (void)toggleTrackLanguages:(NSButton *)sender {
    BOOL sub = sender.tag == 2;
    if (sub) self.showAllSubtitleTracks = !self.showAllSubtitleTracks;
    else self.showAllAudioTracks = !self.showAllAudioTracks;
    [self wake];
    [self rebuildTrackMenu:self.activeTrackButton];
}
- (void)rebuildTrackMenu:(NSButton *)sender {
    if (!sender) return;
    BOOL updating = self.popover.shown && self.activeTrackButton == sender;
    BOOL sub = sender.tag == 2;
    BOOL showAll = sub ? self.showAllSubtitleTracks : self.showAllAudioTracks;
    NSStackView *stack = [NSStackView new]; stack.orientation = NSUserInterfaceLayoutOrientationVertical; stack.alignment = NSLayoutAttributeLeading; stack.spacing = 10;
    // When toggling, keep the shown panel and replace only its contents: swapping in a new view
    // controller re-hosts the glass and leaves it stretched or offset inside the popover.
    NSViewController *vc = updating ? self.popover.contentViewController : nil;
    CinemaMaterialPanel *container = (CinemaMaterialPanel *)vc.view;
    if (![container isKindOfClass:CinemaMaterialPanel.class]) {
        updating = NO;
        vc = [NSViewController new];
        container = [CinemaMaterialPanel new];
        container.cornerRadius = 16; container.appearance = self.appearance; vc.view = container;
    }
    for (NSView *old in container.content.subviews.copy) [old removeFromSuperview];
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    [container.content addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.leadingAnchor constraintEqualToAnchor:container.content.leadingAnchor constant:12],
        [stack.trailingAnchor constraintEqualToAnchor:container.content.trailingAnchor constant:-12],
        [stack.topAnchor constraintEqualToAnchor:container.content.topAnchor constant:12],
        [stack.bottomAnchor constraintEqualToAnchor:container.content.bottomAnchor constant:-12]
    ]];
    NSTextField *heading = [NSTextField labelWithString:sub ? @"Subtitles" : @"Audio tracks"];
    heading.font = [NSFont systemFontOfSize:14 weight:NSFontWeightSemibold]; [stack addArrangedSubview:heading];
    NSStackView *choices = [NSStackView new];
    choices.orientation = NSUserInterfaceLayoutOrientationVertical;
    choices.alignment = NSLayoutAttributeLeading; choices.spacing = 8;
    NSMutableArray *tracks = [NSMutableArray arrayWithObject:@{ @"id":@"no", @"title":@"Off", @"type":sub ? @"sub" : @"audio" }];
    // Stable partition: container-default subtitles first, without changing selection.
    if (sub) {
        for (NSDictionary *t in self.player.trackList)
            if ([t[@"default"] boolValue]) [tracks addObject:t];
        for (NSDictionary *t in self.player.trackList)
            if (![t[@"default"] boolValue]) [tracks addObject:t];
    } else {
        [tracks addObjectsFromArray:self.player.trackList];
    }
    BOOL hasOtherLanguages = NO;
    for (NSDictionary *t in tracks) {
        if (![t[@"type"] isEqual:sub ? @"sub" : @"audio"]) continue;
        BOOL preferred = TrackHasPreferredLanguage(t, self.player.originalLanguage);
        if (!preferred) hasOtherLanguages = YES;
        if (!showAll && !preferred) continue;
        NSButton *b = [NSButton buttonWithTitle:TrackLabel(t) target:self action:@selector(track:)];
        NSString *selected = sub ? self.player.subtitleTrack : self.player.audioTrack;
        b.bordered = NO; b.alignment = NSTextAlignmentLeft; b.font = [NSFont systemFontOfSize:13];
        b.lineBreakMode = NSLineBreakByTruncatingTail;
        b.toolTip = [t[@"title"] length] ? [NSString stringWithFormat:@"%@\n%@", b.title, t[@"title"]] : b.title;
        [b setAccessibilityLabel:b.title];
        [b setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
        if ([[t[@"id"] description] isEqual:selected]) {
            b.image = [NSImage imageWithSystemSymbolName:@"checkmark" accessibilityDescription:@"Selected"];
            b.imagePosition = NSImageLeading;
        }
        [b.widthAnchor constraintEqualToConstant:236].active = YES;
        b.identifier = [NSString stringWithFormat:@"%@:%@",sub ? @"sid" : @"aid",t[@"id"]]; [choices addArrangedSubview:b];
    }
    if (hasOtherLanguages) {
        NSButton *toggle = [NSButton buttonWithTitle:showAll ? TrackPreferredLanguagesLabel(self.player.originalLanguage) : @"Show all tracks"
            target:self action:@selector(toggleTrackLanguages:)];
        toggle.tag = sender.tag;
        toggle.bordered = NO; toggle.alignment = NSTextAlignmentLeft;
        toggle.font = [NSFont systemFontOfSize:13];
        toggle.lineBreakMode = NSLineBreakByTruncatingTail;
        [toggle setAccessibilityLabel:toggle.title];
        [toggle.widthAnchor constraintEqualToConstant:236].active = YES;
        [choices addArrangedSubview:toggle];
    }
    CGFloat listHeight = choices.fittingSize.height;
    CGFloat budget = MIN(420, MAX(180, self.bounds.size.height - 100));
    NSScrollView *scroll = [NSScrollView new];
    scroll.drawsBackground = NO; scroll.hasVerticalScroller = YES;
    scroll.autohidesScrollers = YES; scroll.scrollerStyle = NSScrollerStyleOverlay;
    choices.frame = NSMakeRect(0,0,256,listHeight);
    scroll.documentView = choices;
    [scroll.widthAnchor constraintEqualToConstant:256].active = YES;
    [scroll.heightAnchor constraintEqualToConstant:MIN(listHeight,MAX(40,budget - (sub ? 196 : 52)))].active = YES;
    [stack addArrangedSubview:scroll];
    if (sub) {
        [stack addArrangedSubview:[NSTextField labelWithString:@"Subtitle size"]];
        [stack addArrangedSubview:[self subtitleSliderPanel:self.player.subScale min:0.25 max:4 label:@"Subtitle size" action:@selector(scale:)]];
        [stack addArrangedSubview:[NSTextField labelWithString:@"HDR brightness (nits)"]];
        [stack addArrangedSubview:[self subtitleSliderPanel:self.player.subBrightness min:10 max:500 label:@"HDR brightness (nits)" action:@selector(brightness:)]];
    }
    // Replace the content in place when toggling; retain native popover and highlight.
    if (!updating) {
        self.popover = [NSPopover new];
        self.popover.behavior = NSPopoverBehaviorTransient;
        self.popover.delegate = self;
    }
    NSSize size = NSMakeSize(280,MAX(100,stack.fittingSize.height + 24));
    if (updating) {
        // Resize in place, without NSPopover's animated transition (it smears the glass).
        NSPopover *popover = self.popover;
        popover.animates = NO;
        popover.contentSize = size;
        [container layoutSubtreeIfNeeded];
        // Keep the native closing animation.
        dispatch_async(dispatch_get_main_queue(), ^{ popover.animates = YES; });
        return;
    }
    self.popover.contentViewController = vc;
    self.popover.contentSize = size;
    [self selectTrackButton:sender];
    [self.popover showRelativeToRect:sender.bounds ofView:sender preferredEdge:NSMaxYEdge];
}
@end

/** mpv calls this from its own threads; it only queues one drain on the main queue. */
static void mpvWakeup(void *ctx);

@implementation Prototype {
    atomic_bool _drainQueued;
}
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

// A seek queued during the startup hold brings a new first frame and buffer to wait for. Re-arm
// the hold now, before the SEEK event arrives, so a release that lands in between cannot start
// the movie early.
- (void)rearmStartupHold {
    if (!self.startupTransition) return;
    self.holdFrameReady = NO;
    self.hasCacheDuration = NO;
    self.cacheDuration = 0;
    self.cacheAtEOF = NO;
    [self cancelRenderSync:@"rearm"];
}

- (BOOL)isBuffered:(double)target {
    for (NSArray<NSNumber *> *range in self.cachedRanges)
        if (target >= range[0].doubleValue && target <= range[1].doubleValue - 0.5) return YES;
    return NO;
}
// Called as Lumex issues a seek, so the loading state can show before mpv even starts it.
// A target outside the buffered ranges, or a buffer drop, will need Drive: show it at once.
- (void)anticipateSeekTo:(double)target uncached:(BOOL)uncached {
    self.seekPendingSince = NSProcessInfo.processInfo.systemUptime;
    self.seekStarted = NO;
    self.seekTarget = target;
    self.seekUncached = uncached || (isfinite(target) && ![self isBuffered:target]);
}
// mpv stacks relative seeks on the one still in flight, so start from its target.
- (double)relativeSeekBase {
    if (self.seekPendingSince > 0) return self.seekTarget;
    return self.hasPosition ? self.position : NAN;
}
- (void)clearPendingSeek {
    self.seekPendingSince = 0; self.seekStarted = NO; self.seekUncached = NO; self.seekTarget = NAN;
}
- (BOOL)seekLoading {
    if (self.seekPendingSince <= 0) return NO;
    NSTimeInterval age = NSProcessInfo.processInfo.systemUptime - self.seekPendingSince;
    // A command mpv rejected or never started must not leave the ring spinning.
    if (!self.seekStarted && age > 1.5) { [self clearPendingSeek]; return NO; }
    // Seeks within the buffer usually land in well under 0.2 s; don't flash the ring for those.
    return self.seekUncached || age > 0.2;
}

- (void)refreshTrackBuffer {
    if (!self.mpv || self.stopping || !self.hasPosition || !isfinite(self.position) || self.position < 0) return;
    // Work around mpv#18869 / mpv#18365: on DV Profile 7 / TrueHD MKVs with a large demuxer
    // read-ahead, mpv's internal refresh seek fails and leaves audio silent until the read-ahead
    // drains. Dropping buffers and seeking to the current position forces the demuxer to deliver
    // packets for the newly selected audio track immediately.
    [self rearmStartupHold];
    [self anticipateSeekTo:self.position uncached:YES];
    const char *dropArgs[] = { "drop-buffers", NULL };
    mpv_command_async(self.mpv, 0, dropArgs);
    NSString *posStr = [NSString stringWithFormat:@"%.3f", self.position];
    const char *seekArgs[] = { "seek", posStr.UTF8String, "absolute+exact", NULL };
    mpv_command_async(self.mpv, 0, seekArgs);
}

// The embedded English and Swedish tracks to keep ready (@"no" when there is none): the full
// track, ahead of forced, commentary and hearing-impaired ones.
- (NSArray<NSString *> *)hotSubtitles {
    NSString *best[2] = { @"no", @"no" };
    NSInteger bestScore[2] = { -1, -1 };
    for (NSDictionary *t in self.trackList) {
        if (![t[@"type"] isEqual:@"sub"] || [t[@"external"] boolValue]) continue;
        NSString *language = SubtitleLanguage([t[@"lang"] isKindOfClass:NSString.class] ? t[@"lang"] : @"");
        if (!language) continue;
        NSInteger slot = [language isEqualToString:@"en"] ? 0 : 1;
        NSInteger score = ([t[@"forced"] boolValue] ? 0 : 8) + ([t[@"commentary"] boolValue] ? 0 : 4) +
            ([t[@"hearing-impaired"] boolValue] ? 0 : 2) + ([t[@"default"] boolValue] ? 1 : 0);
        if (score > bestScore[slot]) { bestScore[slot] = score; best[slot] = [t[@"id"] description]; }
    }
    return @[best[0], best[1]];
}

- (BOOL)isExternalSub:(NSString *)trackId {
    for (NSDictionary *t in self.trackList)
        if ([t[@"type"] isEqual:@"sub"] && [[t[@"id"] description] isEqualToString:trackId]) return [t[@"external"] boolValue];
    return NO;
}

- (void)setSubtitleSlot:(const char *)property track:(NSString *)trackId {
    const char *value = trackId.UTF8String;
    mpv_set_property_async(self.mpv, SubSlotCommand, property, MPV_FORMAT_STRING, &value);
    if (!strcmp(property, "sid")) self.primarySlot = trackId;
    else self.secondarySlot = trackId;
}

- (void)setSubtitleFlag:(const char *)property on:(BOOL)on {
    int flag = on ? 1 : 0;
    mpv_set_property_async(self.mpv, 0, property, MPV_FORMAT_FLAG, &flag);
}

- (void)publishSubtitle {
    self.subtitleTrack = self.visibleSub;
    [self sendStatusForce:YES];
}

// Puts the slots and their visibility in line with visibleSub. When a slot takes an embedded track
// that was in neither slot, mpv re-reads the movie from 10 s back (on a resumed movie too, if this
// happens at load). On Dolby Vision profile 7 / TrueHD MKVs it cannot (mpv#18869, "can't issue
// refresh seek"), and the new track only gets packets past the read-ahead; a plain seek is then
// served from the cache without them, so the subtitles stay blank for up to 50 s. Dropping the
// buffers and seeking to the current position works for both: one read from the keyframe before it
// plus the 4 s subtitle preroll, and the current line still shows.
- (void)syncSubtitles {
    if (!self.mpv || self.stopping || !self.subSlotsKnown) return;
    NSArray<NSString *> *hot = [self hotSubtitles];
    NSString *english = hot[0], *swedish = hot[1];
    BOOL initial = !self.hotAssigned;
    NSString *visible = self.visibleSub ?: @"no";
    NSString *wantPrimary;
    if (![visible isEqualToString:@"no"] && ![visible isEqualToString:swedish]) wantPrimary = visible;
    // Off or Swedish keep whatever the primary slot holds: replacing it would re-read the movie.
    else if (initial || [self.primarySlot isEqualToString:swedish]) wantPrimary = english;
    else wantPrimary = self.primarySlot;
    NSString *wantSecondary = ![swedish isEqualToString:wantPrimary] ? swedish : @"no";
    BOOL refresh = [self newlySelectedSubtitle:wantPrimary] || [self newlySelectedSubtitle:wantSecondary];
    // A track can be in only one slot, so free it before moving it to the other.
    if (![wantPrimary isEqualToString:@"no"] && [self.secondarySlot isEqualToString:wantPrimary])
        [self setSubtitleSlot:"secondary-sid" track:@"no"];
    if (![self.primarySlot isEqualToString:wantPrimary]) [self setSubtitleSlot:"sid" track:wantPrimary];
    if (![self.secondarySlot isEqualToString:wantSecondary]) [self setSubtitleSlot:"secondary-sid" track:wantSecondary];
    [self setSubtitleFlag:"sub-visibility" on:![visible isEqualToString:@"no"] && [visible isEqualToString:self.primarySlot]];
    [self setSubtitleFlag:"secondary-sub-visibility" on:![visible isEqualToString:@"no"] && [visible isEqualToString:self.secondarySlot]];
    if (self.trackList.count) self.hotAssigned = YES;
    [self publishSubtitle];
    if (refresh) {
        // During the startup hold the picture would otherwise wait on the subtitle packets after the start.
        [self rearmStartupHold];
        [self anticipateSeekTo:NAN uncached:YES];
        const char *dropArgs[] = { "drop-buffers", NULL };
        mpv_command_async(self.mpv, 0, dropArgs);
        // After drop-buffers a relative seek lands on 0 once playback has run, so seek to the
        // position; before this file has reported one (at load), a relative seek keeps the start.
        BOOL known = self.hasPosition && isfinite(self.position) && self.position >= 0;
        NSString *target = known ? [NSString stringWithFormat:@"%.3f", self.position] : @"0";
        const char *seekArgs[] = { "seek", target.UTF8String, known ? "absolute+exact" : "relative+exact", NULL };
        mpv_command_async(self.mpv, 0, seekArgs);
    }
}

- (BOOL)newlySelectedSubtitle:(NSString *)trackId {
    return ![trackId isEqualToString:@"no"] && ![trackId isEqualToString:self.primarySlot] &&
        ![trackId isEqualToString:self.secondarySlot] && ![self isExternalSub:trackId];
}

// The one way subtitles change: the HUD menu and Lumex's setSubtitleTrack.
// "auto" keeps what mpv picked when the file loaded.
- (void)selectSubtitle:(NSString *)trackId {
    if (!self.mpv || self.stopping || !trackId.length) return;
    if (!self.subSlotsKnown) {
        self.requestedSub = trackId;
        return;
    }
    if ([trackId isEqualToString:self.visibleSub]) return;
    if (![trackId isEqualToString:@"auto"]) self.visibleSub = trackId;
    [self syncSubtitles];
}

- (void)readSubtitleSlots {
    self.subSlotsKnown = NO;
    self.subSlotReads = 3;
    mpv_get_property_async(self.mpv, SubPrimaryReply, "sid", MPV_FORMAT_STRING);
    mpv_get_property_async(self.mpv, SubSecondaryReply, "secondary-sid", MPV_FORMAT_STRING);
    mpv_get_property_async(self.mpv, SubTracksReply, "track-list", MPV_FORMAT_NODE);
}

- (void)onSubtitleSlotRead:(mpv_event *)event {
    mpv_event_property *property = event->data;
    if (event->reply_userdata == SubTracksReply && event->error >= 0 && property && property->format == MPV_FORMAT_NODE && property->data) {
        self.trackList = [self parseTrackListNode:(const mpv_node *)property->data];
        [self sendStatusForce:YES];
    }
    NSString *value = @"no";
    if (event->error >= 0 && property && property->format == MPV_FORMAT_STRING && property->data && *(char **)property->data &&
        **(char **)property->data)
        value = [NSString stringWithUTF8String:*(char **)property->data];
    if (event->reply_userdata == SubPrimaryReply) self.primarySlot = value;
    else if (event->reply_userdata == SubSecondaryReply) self.secondarySlot = value;
    if (self.subSlotReads <= 0 || --self.subSlotReads > 0) return;
    self.subSlotsKnown = YES;
    if (self.subResync) {
        // A slot change was rejected: show what the primary slot holds rather than retry.
        self.subResync = NO;
        self.visibleSub = self.primarySlot;
        [self setSubtitleFlag:"sub-visibility" on:![self.visibleSub isEqualToString:@"no"]];
        [self setSubtitleFlag:"secondary-sub-visibility" on:NO];
        [self publishSubtitle];
        return;
    }
    // mpv's own pick at load, unless Lumex or the viewer chose before the slots were read.
    self.visibleSub = self.requestedSub.length && ![self.requestedSub isEqualToString:@"auto"] ? self.requestedSub : self.primarySlot;
    self.requestedSub = nil;
    [self syncSubtitles];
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

- (void)setTrackList:(NSArray<NSDictionary *> *)trackList {
    trackList = trackList ?: @[];
    if (_trackList == trackList || [_trackList isEqualToArray:trackList]) return;
    _trackList = [trackList copy];
    self.trackListRevision++;
}

/** RPC status replies always carry the track list; notifications only when it changed. */
- (NSDictionary *)currentStatusDictionary { return [self statusDictionaryWithTracks:YES]; }

- (NSDictionary *)statusDictionaryWithTracks:(BOOL)withTracks {
    NSWindow *win = [self activeWindow];
    NSMutableDictionary *status = [NSMutableDictionary dictionary];
    status[@"pid"] = @(getpid());
    status[@"volume"] = @(self.volume);
    status[@"mute"] = self.muted ? @YES : @NO;
    status[@"paused"] = self.paused ? @YES : @NO;
    status[@"seekable"] = self.seekable ? @YES : @NO;
    status[@"fullscreen"] = [self isWindowFullscreen:win] ? @YES : @NO;
    status[@"buffering"] = (self.buffering || self.fullscreenTransition || self.startupTransition || self.seekLoading) ? @YES : @NO;
    // Lumex shows the movie as opening, not paused, while the startup hold keeps it paused.
    status[@"starting"] = self.startupTransition ? @YES : @NO;
    if (self.bufferPercent >= 0) status[@"bufferPercent"] = @(self.bufferPercent);
    if (self.hasCacheDuration) status[@"cacheSeconds"] = @(self.cacheDuration);
    status[@"cacheEof"] = @(self.cacheAtEOF);
    if (isfinite(self.subScale) && self.subScale > 0) status[@"subScale"] = @(self.subScale);
    if (isfinite(self.subBrightness) && self.subBrightness > 0) status[@"subBrightness"] = @(self.subBrightness);
    for (NSString *property in self.picture) status[property] = self.picture[property];
    if (self.mediaTitle.length) status[@"mediaTitle"] = self.mediaTitle;
    if (self.hasPosition && isfinite(self.position) && self.position >= 0) {
        status[@"positionSec"] = @(self.position);
    }
    if (self.hasDuration && isfinite(self.duration) && self.duration > 0) {
        status[@"durationSec"] = @(self.duration);
    }
    if (self.audioTrack.length) status[@"audioTrack"] = self.audioTrack;
    if (self.subtitleTrack.length) status[@"subtitleTrack"] = self.subtitleTrack;
    if (withTracks && self.trackList.count > 0) status[@"tracks"] = self.trackList;
    if (withTracks && self.chapterList.count > 0) status[@"chapters"] = self.chapterList;
    return status;
}

- (void)sendStatusForce:(BOOL)force {
    if (!self.hosted || self.rpcFd < 0) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    // A throttled update is sent from tick: once the window passes. Dropping it would leave Lumex
    // with a stale position after a paused seek, when no later update follows.
    if (!force && (now - self.lastStatusSentAt) < 0.06) { self.statusPending = YES; [self updateTickRate]; return; }
    self.lastStatusSentAt = now;
    self.statusPending = NO;
    // Serializing every track each ~60 ms is wasted work; Lumex keeps the last list it was sent.
    BOOL tracksChanged = self.trackListRevision != self.sentTrackListRevision;
    self.sentTrackListRevision = self.trackListRevision;
    BOOL chaptersChanged = self.chapterListRevision != self.sentChapterListRevision;
    self.sentChapterListRevision = self.chapterListRevision;
    NSMutableDictionary *status = [[self statusDictionaryWithTracks:tracksChanged] mutableCopy];
    if (chaptersChanged) status[@"chapters"] = self.chapterList ?: @[];
    [self sendNotification:@"status" params:status];
}

- (NSWindow *)activeWindow {
    return self.window ?: NSApp.keyWindow ?: NSApp.mainWindow ?: NSApp.windows.firstObject;
}

- (NSDictionary *)currentWindowStateDictionary {
    NSWindow *win = [self activeWindow];
    BOOL fullscreen = [self isWindowFullscreen:win];
    if (win && !fullscreen && (win.styleMask & NSWindowStyleMaskTitled) && win.toolbar) {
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
        @"nativeHUD": (self.hud.window == win) ? @YES : @NO,
        @"keyWindow": @(win.isKeyWindow),
        @"applicationActive": @(NSApp.isActive),
        @"hudHidden": @(self.hud.bottom.hidden),
        @"cursorHiddenByHUD": @(self.hud.ownsHiddenCursor),
        @"nativeHUDMatchesContent": (self.hud && NSEqualRects(self.hud.frame, win.contentView.bounds)) ? @YES : @NO,
        @"nativeToolbar": win.toolbar ? @YES : @NO,
        @"fullscreenToolbarAutoHides": (fullscreen || (NSApp.currentSystemPresentationOptions & NSApplicationPresentationAutoHideToolbar)) ? @YES : @NO,
        @"contentTopInset": win ? @(NSMaxY(win.contentView.frame) - NSMaxY(win.contentLayoutRect)) : @0,
        @"fullscreen": fullscreen ? @YES : @NO,
        @"borderlessFullscreen": (fullscreen && !nativeFs) ? @YES : @NO,
        @"transitioning": self.fullscreenTransition ? @YES : @NO,
        @"visible": visible ? @YES : @NO,
        @"miniaturized": miniaturized ? @YES : @NO,
        @"focused": focused ? @YES : @NO,
        @"moving": self.windowMoving ? @YES : @NO,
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
    BOOL isStartMove = [notification.name isEqualToString:NSWindowWillMoveNotification] ||
                       [notification.name isEqualToString:NSWindowWillStartLiveResizeNotification];
    BOOL isEndMove = [notification.name isEqualToString:NSWindowDidEndLiveResizeNotification];
    if (isStartMove) self.windowMoving = YES;
    else if (isEndMove) self.windowMoving = NO;
    if ([notification.name isEqualToString:NSWindowWillStartLiveResizeNotification] && win && ![self isWindowFullscreen:win])
        beginAspectResize(win);
    else if (isEndMove) endAspectResize();
    if (win && ![self isWindowFullscreen:win] && (win.styleMask & NSWindowStyleMaskTitled) && win.toolbar) {
        [self styleWindow:win];
    }
    BOOL force = isStartMove || isEndMove ||
                 (![notification.name isEqualToString:NSWindowDidMoveNotification] &&
                  ![notification.name isEqualToString:NSWindowDidResizeNotification]);
    [self sendWindowStateForce:force];
    if (isStartMove) self.windowMoving = NO;
}

- (void)attachWindowObservers:(NSWindow *)win {
    if (!self.hosted || !win || win == self.observedWindow) return;
    installAspectResize(win);
    if (playbackAspect > 0) win.contentAspectRatio = NSMakeSize(playbackAspect, 1);
    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    if (self.observedWindow) {
        [nc removeObserver:self name:nil object:self.observedWindow];
    }
    self.observedWindow = win;
    for (NSNotificationName name in @[
        NSWindowWillMoveNotification,
        NSWindowDidMoveNotification,
        NSWindowWillStartLiveResizeNotification,
        NSWindowDidEndLiveResizeNotification,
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

/** Chapter titles and start times, for Lumex's intro/credits detection. */
- (NSArray<NSDictionary *> *)parseChapterListNode:(const mpv_node *)node {
    if (!node || node->format != MPV_FORMAT_NODE_ARRAY || !node->u.list) return @[];
    NSMutableArray<NSDictionary *> *chapters = [NSMutableArray array];
    int count = MIN(node->u.list->num, 256);
    for (int i = 0; i < count; i++) {
        const mpv_node *item = &node->u.list->values[i];
        if (item->format != MPV_FORMAT_NODE_MAP || !item->u.list) continue;
        NSString *title = @"";
        double time = -1;
        for (int j = 0; j < item->u.list->num; j++) {
            const char *k = item->u.list->keys[j];
            const mpv_node *v = &item->u.list->values[j];
            if (!k) continue;
            if (!strcmp(k, "title") && v->format == MPV_FORMAT_STRING && v->u.string)
                title = [NSString stringWithUTF8String:v->u.string] ?: @"";
            else if (!strcmp(k, "time") && v->format == MPV_FORMAT_DOUBLE)
                time = v->u.double_;
            else if (!strcmp(k, "time") && v->format == MPV_FORMAT_INT64)
                time = (double)v->u.int64;
        }
        if (!isfinite(time) || time < 0) continue;
        if (title.length > 200) title = [title substringToIndex:200];
        [chapters addObject:@{ @"title": title, @"time": @(time) }];
    }
    return chapters;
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
        NSMutableDictionary *details = [NSMutableDictionary dictionary];
        for (int j = 0; j < item->u.list->num; j++) {
            const char *k = item->u.list->keys[j];
            const mpv_node *v = &item->u.list->values[j];
            if (!k) continue;
            if ((!strcmp(k, "hearing-impaired") || !strcmp(k, "visual-impaired") || !strcmp(k, "commentary") || !strcmp(k, "external")) && v->format == MPV_FORMAT_FLAG)
                details[[NSString stringWithUTF8String:k]] = @(v->u.flag != 0);
            if (!strcmp(k, "codec-profile") && v->format == MPV_FORMAT_STRING && v->u.string)
                details[@"codec-profile"] = [NSString stringWithUTF8String:v->u.string];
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
        NSMutableDictionary *entry = [details mutableCopy];
        entry[@"id"] = @(trackId);
        entry[@"type"] = type;
        entry[@"selected"] = @(selected);
        entry[@"default"] = @(isDefault);
        entry[@"forced"] = @(forced);
        if (title.length) entry[@"title"] = title.length > 4096 ? [title substringToIndex:4096] : title;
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
        self.window.title = title;
        // Lumex restores the remembered tracks once the file loads, then calls startupSettingsReady.
        self.settingsPending = YES;
        self.hasPosition = NO;
        self.hasDuration = NO;
        self.position = start;
        self.duration = 0;
        // "none" reads from the beginning; an explicit 0 makes mpv seek right after file-loaded.
        NSString *startStr = start > 0 ? [NSString stringWithFormat:@"%g", start] : @"none";
        setStringPropertyAsync(self.mpv, "options/start", startStr.UTF8String);
        setStringPropertyAsync(self.mpv, "options/force-media-title", title.UTF8String);
        // Hosted mode uses borderless fullscreen (native-fs=no) owned by mpv; ask for it before
        // loadfile so the VO creates the window at fullscreen size instead of resizing after load.
        setStringPropertyAsync(self.mpv, "options/fullscreen", "yes");
        NSString *audioLanguage = [params[@"audioLanguage"] isKindOfClass:NSString.class] ? params[@"audioLanguage"] : nil;
        if (!audioLanguage || [audioLanguage rangeOfString:@"^[a-z]{2,3}$" options:NSRegularExpressionSearch].location == NSNotFound) {
            audioLanguage = @"en";
        }
        self.originalLanguage = audioLanguage;
        setStringPropertyAsync(self.mpv, "options/alang", audioLanguage.UTF8String);
        setStringPropertyAsync(self.mpv, "options/aid", "auto");
        // The subtitle slots are options that would carry into the next movie. Free the secondary
        // slot first: with it still holding a track, sid=auto may pick that track and fail.
        setStringPropertyAsync(self.mpv, "options/secondary-sid", "no");
        setStringPropertyAsync(self.mpv, "options/sid", "auto");
        int subVisible = 1, secondaryVisible = 0;
        mpv_set_property_async(self.mpv, 0, "options/sub-visibility", MPV_FORMAT_FLAG, &subVisible);
        mpv_set_property_async(self.mpv, 0, "options/secondary-sub-visibility", MPV_FORMAT_FLAG, &secondaryVisible);
        // Cover the current picture now; START_FILE only arrives after loadfile is processed.
        self.videoCovered = YES;
        [self.hud updateVideoCover];
        [self.hud resumeDisplay];
        // Pause before loading so no audio/video can escape the startup gate.
        int flag = 1;
        mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &flag);
        const char *loadArgs[] = { "loadfile", url.UTF8String, "replace", NULL };
        int loadRes = mpv_command_async(self.mpv, 0, loadArgs);
        if (loadRes < 0) {
            [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(loadRes)]];
            return;
        }
        [self.window deminiaturize:nil];
        [[self activeWindow] makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
        self.desiredFullscreen = YES;
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"startupSettingsReady"]) {
        self.settingsPending = NO;
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"play"]) {
        int flag = 0;
        int res = mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &flag);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"pause"]) {
        if ([params[@"paused"] isKindOfClass:NSNumber.class]) {
            int flag = [params[@"paused"] boolValue] ? 1 : 0;
            int res = mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &flag);
            if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
            else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        } else {
            const char *args[] = { "cycle", "pause", NULL };
            int res = mpv_command_async(self.mpv, 0, args);
            if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
            else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        }
        return;
    }

    if ([method isEqualToString:@"togglePause"]) {
        const char *args[] = { "cycle", "pause", NULL };
        int res = mpv_command_async(self.mpv, 0, args);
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
        [self anticipateSeekTo:target uncached:NO];
        const char *args[] = { "seek", posStr.UTF8String, "absolute", NULL };
        int res = mpv_command_async(self.mpv, 0, args);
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
        int res = setStringPropertyAsync(self.mpv, "aid", val.UTF8String);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else {
            if (![val isEqualToString:@"no"] && ![val isEqualToString:@"auto"]) [self refreshTrackBuffer];
            [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        }
        return;
    }

    if ([method isEqualToString:@"setSubtitleTrack"]) {
        NSString *val = [self validatedTrackValue:params[@"trackId"]];
        if (!val) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid subtitle trackId"];
            return;
        }
        [self selectSubtitle:val];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"addSubtitle"]) {
        // Sidecar subtitles come only from Lumex's loopback stream; nothing is read from disk.
        NSString *url = [params[@"url"] isKindOfClass:NSString.class] ? params[@"url"] : nil;
        NSString *title = [params[@"title"] isKindOfClass:NSString.class] ? params[@"title"] : @"External";
        NSString *lang = [params[@"lang"] isKindOfClass:NSString.class] ? params[@"lang"] : nil;
        if (!url || url.length > 4096 ||
            [url rangeOfString:@"^http://127\\.0\\.0\\.1:[0-9]{1,5}/stream/[A-Za-z0-9_-]+/[^/?#]+$" options:NSRegularExpressionSearch].location == NSNotFound) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid subtitle url"];
            return;
        }
        if (title.length > 160) title = [title substringToIndex:160];
        if (lang && [lang rangeOfString:@"^[a-z]{2,3}$" options:NSRegularExpressionSearch].location == NSNotFound) lang = nil;
        // "auto" adds the track without selecting it; Lumex selects the remembered track afterwards.
        const char *args[] = { "sub-add", url.UTF8String, "auto", title.UTF8String, lang ? lang.UTF8String : NULL, NULL };
        int res = mpv_command_async(self.mpv, 0, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setSkipPrompt"]) {
        NSString *kind = [params[@"kind"] isKindOfClass:NSString.class] ? params[@"kind"] : nil;
        NSString *label = [params[@"label"] isKindOfClass:NSString.class] ? params[@"label"] : @"";
        NSSet *kinds = [NSSet setWithObjects:@"intro", @"credits", @"up-next", @"notice", @"none", nil];
        if (!kind || ![kinds containsObject:kind]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid skip prompt"];
            return;
        }
        if (label.length > 80) label = [label substringToIndex:80];
        [self.hud setSkipPrompt:[kind isEqualToString:@"none"] ? nil : kind label:label];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setCompact"]) {
        if (![params[@"compact"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid compact"];
            return;
        }
        [self applyCompact:[params[@"compact"] boolValue]];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setFullscreen"]) {
        if (![params[@"fullscreen"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid fullscreen"];
            return;
        }
        int flag = [params[@"fullscreen"] boolValue] ? 1 : 0;
        if (self.hosted) self.fullscreenTransition = YES;
        int res = mpv_set_property_async(self.mpv, 0, "fullscreen", MPV_FORMAT_FLAG, &flag);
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
        int res = mpv_set_property_async(self.mpv, 0, "volume", MPV_FORMAT_DOUBLE, &v);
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
        int res = mpv_set_property_async(self.mpv, 0, "mute", MPV_FORMAT_FLAG, &flag);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"toggleMute"]) {
        const char *args[] = { "cycle", "mute", NULL };
        int res = mpv_command_async(self.mpv, 0, args);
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
        [self anticipateSeekTo:[self relativeSeekBase] + delta uncached:NO];
        const char *args[] = { "seek", deltaStr.UTF8String, "relative", NULL };
        int res = mpv_command_async(self.mpv, 0, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setPicture"]) {
        // All four values are required, as integers in mpv's -100..100 range.
        for (NSInteger i = 0; i < PictureCount; i++) {
            NSNumber *value = params[PictureProperties[i]];
            if (![value isKindOfClass:NSNumber.class] || value.doubleValue != floor(value.doubleValue) ||
                value.doubleValue < -100 || value.doubleValue > 100) {
                [self sendRpcError:requestId code:-32602 message:@"Invalid picture"];
                return;
            }
        }
        for (NSInteger i = 0; i < PictureCount; i++) {
            NSInteger value = [params[PictureProperties[i]] integerValue];
            // Setting a value, even an unchanged one, makes mpv rebuild its renderer. Unknown
            // values are mpv's neutral 0.
            if ([self pictureValue:PictureProperties[i]] != value) [self setPicture:PictureProperties[i] value:value];
        }
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setVideoQuality"]) {
        if (![params[@"high"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid quality"];
            return;
        }
        applyVideoQuality(self.mpv, [params[@"high"] boolValue], NO);
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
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
        const char *args[] = { "set", "sub-scale", valStr.UTF8String, NULL };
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
        {
            [self command:@[@"set", @"sub-hdr-peak", valStr]];
            [self command:@[@"set", @"image-subs-hdr-peak", valStr]];
        }
        const char *args[] = { "set", "sub-hdr-peak", valStr.UTF8String, NULL };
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
        int res = mpv_command_async(self.mpv, 0, args);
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
- (void)finishFullscreenExit {
    [self finishFullscreenExit:nil];
}
/** Ends the fullscreen-exit hold; `reason` names why when the hold was waiting for a draw. */
- (void)finishFullscreenExit:(NSString *)reason {
    if (self.fsExitAwaitingRender && reason) {
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        double syncWaitMs = self.renderSyncStartedAt >= self.fsExitStartedAt
            ? (self.renderSyncStartedAt - self.fsExitStartedAt) * 1000.0 : -1.0;
        NSString *steps = self.renderSyncSteps.count ? [self.renderSyncSteps componentsJoinedByString:@","] : @"";
        [self reportHold:[NSString stringWithFormat:
            @"fullscreen exit released (%@) after %.0fms; syncWait %.0fms; vo-passes [%@]ms; cancels %ld (%@)%@",
            reason, (now - self.fsExitStartedAt) * 1000, syncWaitMs, steps,
            (long)self.renderSyncCancels, self.renderSyncCancelReason ?: @"none",
            self.renderSyncUnavailable ? @"; render sync unavailable" : @""]];
    }
    if (self.fsExitAwaitingRender && !self.startupTransition) [self cancelRenderSync:nil];
    self.fsExitAwaitingRender = NO;
    self.fullscreenTransition = NO;
    if (self.resumeAfterFsTransition) {
        self.resumeAfterFsTransition = NO;
        int pauseFlag = 0;
        if (self.mpv) mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &pauseFlag);
    }
    [self sendStatusForce:YES];
    [self sendWindowStateForce:YES];
}
/**
 * Draws a near-invisible subtitle-style glyph while the startup hold has the movie paused behind
 * the spinner. That compiles the text-overlay pipeline, which would otherwise be built mid-playback
 * the first time subtitles appear. Runs per file: a reused core may rebuild its video output.
 * The glyph stays until the hold ends; the render sync confirms it has been drawn.
 * (A gamma warm-up was tried here too: changing gamma while paused in the hold wedged the core.)
 */
- (void)showRenderWarmup {
    if (self.renderWarmup != 0 || !self.mpv) return;
    self.renderWarmup = 1;
    // Alpha FE, not FF: libass skips fully transparent glyphs, and nothing would be drawn.
    const char *overlay[] = { "osd-overlay", WarmupOverlayId, "ass-events",
        "{\\an5\\fnInter\\fs48\\alpha&HFE&}Lumex", NULL };
    mpv_command_async(self.mpv, 0, overlay);
}
- (void)startRenderSync {
    if (!self.mpv) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    self.renderSynced = NO;
    self.renderSyncUnavailable = NO;
    self.renderSyncLeft = RenderSyncReads;
    self.renderSyncStartedAt = now;
    self.renderSyncLastSentAt = now;
    self.renderSyncSteps = [NSMutableArray array];
    self.renderSyncGeneration++;
    mpv_get_property_async(self.mpv, RenderSyncReply + self.renderSyncGeneration, "vo-passes", MPV_FORMAT_NODE);
}
- (void)renderSyncReplied:(uint64_t)generation error:(int)error {
    if (generation != self.renderSyncGeneration || self.renderSyncLeft <= 0) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (error < 0) {
        // Without a video output answering, fall back to a fixed wait (checked in -tick:).
        self.renderSyncLeft = 0;
        self.renderSyncUnavailable = YES;
        return;
    }
    [self.renderSyncSteps addObject:[NSString stringWithFormat:@"%.0f", (now - self.renderSyncLastSentAt) * 1000.0]];
    self.renderSyncLastSentAt = now;
    if (--self.renderSyncLeft > 0) {
        mpv_get_property_async(self.mpv, RenderSyncReply + self.renderSyncGeneration, "vo-passes", MPV_FORMAT_NODE);
        return;
    }
    self.renderSynced = YES;
    self.renderSyncedAt = now;
}
/** Applies the fixed-wait fallback; call from each tick while a hold is waiting on a draw. */
- (void)advanceRenderSyncFallback {
    if (!self.renderSyncUnavailable || self.renderSynced) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (now - self.renderSyncStartedAt < RenderSyncFallbackSeconds) return;
    self.renderSynced = YES;
    self.renderSyncedAt = now;
}
- (void)cancelRenderSync:(NSString *)reason {
    if (reason && (self.renderSyncLeft > 0 || self.renderSynced)) {
        self.renderSyncCancels++;
        self.renderSyncCancelReason = reason;
    }
    self.renderSyncGeneration++;
    self.renderSyncLeft = 0;
    self.renderSynced = NO;
    self.renderSyncUnavailable = NO;
}
- (void)cancelRenderSync {
    [self cancelRenderSync:nil];
}
/** Sends a line for Lumex's --trace-playback timeline (and stderr). */
- (void)reportTrace:(NSString *)text {
    fprintf(stderr, "[lumex] %s\n", text.UTF8String);
    if (self.hosted) [self sendNotification:@"event" params:@{ @"type": @"trace", @"detail": text }];
}
- (void)reportHold:(NSString *)text {
    [self reportTrace:[@"player hold: " stringByAppendingString:text]];
}
/** Reports dropped and late frames at most every 2 s, only when they change. */
- (void)reportFrameHealth {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (now - self.lastFrameReportAt < 2) return;
    self.lastFrameReportAt = now;
    NSString *line = [NSString stringWithFormat:@"frames dropped=%lld decoder-dropped=%lld delayed=%lld",
        (long long)self.frameDrops, (long long)self.decoderFrameDrops, (long long)self.delayedFrames];
    if ([line isEqualToString:self.lastFrameReport ?: @""]) return;
    BOOL first = self.lastFrameReport == nil;
    self.lastFrameReport = line;
    if (!first || self.frameDrops || self.decoderFrameDrops || self.delayedFrames) [self reportTrace:line];
}
/**
 * Holds each movie paused behind the spinner until it can play smoothly: its first frame has been
 * drawn at the settled output size (including any shader compile), about 3 s of media is buffered,
 * and Lumex has restored the remembered tracks. Upper bounds keep a missing signal from blocking it.
 */
- (void)advanceStartupHold {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    NSTimeInterval sinceLoaded = now - self.startupLoadedAt;
    if (!self.videoReady || !self.holdFrameReady) {
        if (!self.videoReady && sinceLoaded >= 30) {
            [self sendNotification:@"event" params:@{ @"type": @"end-file", @"reason": @"error",
                @"error": @"Timed out waiting for the initial playback buffer" }];
            self.failureCode = 1;
            [self finish];
            return;
        }
        if (self.videoReady && now - self.holdStartedAt >= STARTUP_HOLD_MAX_SECONDS) [self endStartupHold:@"timeout"];
        return;
    }
    BOOL sizeSettled = !self.fullscreenTransition && (self.mpvFullscreen || self.startupLeftFullscreen) &&
        now - MAX(self.lastResizeAt, self.fullscreenChangedAt) >= ResizeQuietSeconds;
    if (sizeSettled && !self.renderSynced && self.renderSyncLeft == 0 && !self.renderSyncUnavailable) {
        [self showRenderWarmup];
        [self startRenderSync];
    }
    [self advanceRenderSyncFallback];
    BOOL drawn = sizeSettled && self.renderSynced;
    if (startupBufferReady(drawn, self.settingsPending, sinceLoaded, self.hasCacheDuration, self.cacheDuration, self.cacheAtEOF)) {
        [self endStartupHold:@"ready"];
    } else if (now - self.holdStartedAt >= STARTUP_HOLD_MAX_SECONDS) {
        [self endStartupHold:@"timeout"];
    }
}
- (void)endStartupHold:(NSString *)reason {
    if (!self.startupTransition) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    double syncWaitMs = self.firstFrameAt > 0 && self.renderSyncStartedAt >= self.firstFrameAt
        ? (self.renderSyncStartedAt - self.firstFrameAt) * 1000.0 : -1.0;
    NSString *steps = self.renderSyncSteps.count ? [self.renderSyncSteps componentsJoinedByString:@","] : @"";
    NSString *text = [NSString stringWithFormat:
        @"startup released (%@) after %.0fms; file loaded at %.0fms; frame drawn %.0fms after first playback-restart; syncWait %.0fms; vo-passes [%@]ms; cancels %ld (%@); buffer %.1fs%@%@%@",
        reason, (now - self.holdStartedAt) * 1000,
        self.startupLoadedAt > 0 ? (self.startupLoadedAt - self.holdStartedAt) * 1000 : -1.0,
        self.firstFrameAt > 0 && self.renderSyncedAt >= self.firstFrameAt ? (self.renderSyncedAt - self.firstFrameAt) * 1000 : 0.0,
        syncWaitMs, steps, (long)self.renderSyncCancels, self.renderSyncCancelReason ?: @"none",
        self.hasCacheDuration ? self.cacheDuration : 0.0, self.cacheAtEOF ? @" (eof)" : @"",
        self.settingsPending ? @"; settings still pending" : @"",
        self.renderSyncUnavailable ? @"; render sync unavailable" : @""];
    [self cancelRenderSync];
    [self completeRenderWarmup];
    self.startupTransition = NO;
    self.startupLoadedAt = 0;
    self.videoCovered = NO;
    [self.hud updateVideoCover];
    int unpauseFlag = 0;
    if (self.mpv) mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &unpauseFlag);
    // Report the unpause now so Lumex doesn't flash "Paused" before mpv confirms it.
    if (self.mpv) self.paused = NO;
    [self reportHold:text];
    [self sendStatusForce:YES];
}
/** Removes the warm-up glyph; also used when a file ends before the warm-up finished. */
- (void)completeRenderWarmup {
    if (self.renderWarmup == 1 && self.mpv) {
        const char *clear[] = { "osd-overlay", WarmupOverlayId, "none", "", NULL };
        mpv_command_async(self.mpv, 0, clear);
    }
    self.renderWarmup = 2;
}
- (NSInteger)pictureValue:(NSString *)property {
    return self.picture[property].integerValue;
}
- (void)setPicture:(NSString *)property value:(NSInteger)value {
    value = MAX(-100, MIN(100, value));
    if (!self.picture) self.picture = [NSMutableDictionary dictionary];
    self.picture[property] = @(value); // The observer confirms it; this keeps the HUD labels current.
    [self command:@[@"set", property, [NSString stringWithFormat:@"%ld", (long)value]]];
}
- (void)command:(NSArray<NSString *> *)arguments {
    if (!self.mpv || self.stopping) return;
    if (arguments.count >= 2 && [arguments[0] isEqualToString:@"seek"]) {
        BOOL relative = arguments.count < 3 || [arguments[2] hasPrefix:@"relative"];
        double base = relative ? [self relativeSeekBase] : 0;
        [self anticipateSeekTo:base + arguments[1].doubleValue uncached:NO];
    }
    const char **args = calloc(arguments.count + 1, sizeof(char *));
    for (NSUInteger i = 0; i < arguments.count; i++) args[i] = arguments[i].UTF8String;
    int result = mpv_command_async(self.mpv, 0, args);
    free(args);
    if (result < 0) [self playbackFailed:[NSString stringWithUTF8String:mpv_error_string(result)]];
    else if (arguments.count == 3 && [arguments[0] isEqualToString:@"set"] && [arguments[1] isEqualToString:@"aid"] &&
             ![arguments[2] isEqualToString:@"no"]) {
        [self refreshTrackBuffer];
    }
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
- (void)pause:(id)sender {
    if (self.startupTransition) return; // The startup hold owns pause until the movie starts.
    [self command:@[@"cycle", @"pause"]];
}
- (void)fullscreen:(id)sender { [self command:@[@"cycle", @"fullscreen"]]; }
- (void)windowDidChangeScreen:(NSNotification *)notification {
    if (self.hosted && !self.fullscreenTransition && !(self.window.styleMask & NSWindowStyleMaskFullScreen))
        [self.window setFrame:[self windowedFrameForScreen:self.window.screen] display:YES];
}
/** Where the window goes when it leaves fullscreen: the usual windowed frame, or the credits corner. */
- (NSRect)windowedFrameForScreen:(NSScreen *)screen {
    screen = screen ?: NSScreen.mainScreen;
    if (!self.compactMode) return windowedPlaybackFrame(screen);
    NSRect visible = screen.visibleFrame;
    CGFloat boxWidth = round(MIN(560, MAX(360, visible.size.width * 0.28)));
    NSSize size = fitAspect(NSMakeSize(boxWidth, round(boxWidth * 9 / 16)), effectivePlaybackAspect());
    CGFloat margin = 24;
    return NSMakeRect(NSMaxX(visible) - size.width - margin, NSMinY(visible) + margin, size.width, size.height);
}
/** Records the movie's display aspect from video-out-params and reshapes a windowed player to it. */
- (void)updateVideoAspect:(const mpv_node *)node {
    if (!self.hosted || !node || node->format != MPV_FORMAT_NODE_MAP || !node->u.list) return;
    int64_t dw = 0, dh = 0, rotate = 0;
    for (int i = 0; i < node->u.list->num; i++) {
        const char *key = node->u.list->keys[i];
        const mpv_node *value = &node->u.list->values[i];
        if (value->format != MPV_FORMAT_INT64) continue;
        if (strcmp(key, "dw") == 0) dw = value->u.int64;
        else if (strcmp(key, "dh") == 0) dh = value->u.int64;
        else if (strcmp(key, "rotate") == 0) rotate = value->u.int64;
    }
    if (dw <= 0 || dh <= 0) return;
    CGFloat aspect = rotate % 180 == 90 ? (CGFloat)dh / dw : (CGFloat)dw / dh;
    if (fabs(aspect - playbackAspect) < 0.001) return;
    playbackAspect = aspect;
    NSWindow *win = self.observedWindow;
    // Locks user resizes even if the setFrame:display: hook never sees them; the hook overrides its anchoring.
    win.contentAspectRatio = NSMakeSize(aspect, 1);
    if (!win || win.inLiveResize || self.fullscreenTransition || self.fsExitAwaitingRender || [self isWindowFullscreen:win]) return;
    NSRect target;
    if (self.compactMode) {
        target = [self windowedFrameForScreen:win.screen];
    } else {
        // Keep the window's area and center, within the display and above the minimum size.
        NSRect frame = win.frame;
        NSRect visible = (win.screen ?: NSScreen.mainScreen).visibleFrame;
        CGFloat width = sqrt(frame.size.width * frame.size.height * aspect);
        width = MIN(width, MIN(visible.size.width, visible.size.height * aspect));
        width = round(MAX(width, minimumPlaybackSize(aspect).width));
        CGFloat height = round(width / aspect);
        target = NSMakeRect(round(NSMidX(frame) - width / 2), round(NSMidY(frame) - height / 2), width, height);
    }
    if (!NSEqualRects(target, win.frame)) [win setFrame:target display:YES];
}
/** The credits window floats above the library and hides the traffic lights; Close goes through Lumex. */
- (void)applyCompactChrome:(NSWindow *)win {
    if (!win) return;
    win.level = self.compactMode ? NSFloatingWindowLevel : NSNormalWindowLevel;
    for (NSNumber *kind in @[@(NSWindowCloseButton), @(NSWindowMiniaturizeButton), @(NSWindowZoomButton)])
        [win standardWindowButton:(NSWindowButton)kind.integerValue].hidden = self.compactMode;
}
/**
 * Shrinks into the credits window, or goes back to fullscreen. Leaving fullscreen lands straight on
 * the corner frame (windowedFrameForScreen), so the video is resized once, under the usual
 * fullscreen-exit hold.
 */
- (void)applyCompact:(BOOL)compact {
    if (!self.hosted || compact == self.compactMode) return;
    NSWindow *win = [self activeWindow];
    self.compactMode = compact;
    [self applyCompactChrome:win];
    [self.hud setCompact:compact];
    BOOL fullscreen = [self isWindowFullscreen:win];
    if (compact && !fullscreen) {
        if (win) [win setFrame:[self windowedFrameForScreen:win.screen] display:YES];
    } else if (compact != !fullscreen) {
        int flag = compact ? 0 : 1;
        self.fullscreenTransition = YES;
        if (mpv_set_property_async(self.mpv, 0, "fullscreen", MPV_FORMAT_FLAG, &flag) < 0) self.fullscreenTransition = NO;
    }
    [self sendStatusForce:YES];
    [self sendWindowStateForce:YES];
}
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

    self.video = [[VideoView alloc] initWithFrame:NSZeroRect];
    self.video.snapshotPath = snapshot;
    self.mpv = mpv_create();
    if (!self.mpv) { fprintf(stderr, "Could not create libmpv\n"); exit(1); }
    check(mpv_set_option_string(self.mpv, "config", "no"), "disable user config");
    // Untrusted movies must not load scripts, sidecars, playlists or external references.
    disableScriptOption(self.mpv, "load-scripts", "restrict media loading");
    disableScriptOption(self.mpv, "ytdl", "restrict media loading");
    for (NSString *option in @[@"access-references", @"load-unsafe-playlists", @"sub-auto", @"audio-file-auto", @"cover-art-auto"]) {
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
    if (self.hosted) {
        // Borderless fullscreen keeps the video on the current macOS Space so
        // the native HUD stays in the same window above HDR video.
        check(mpv_set_option_string(self.mpv, "native-fs", "no"), "enable borderless fullscreen");
        check(mpv_set_option_string(self.mpv, "window-dragging", "no"), "disable body window dragging");
        check(mpv_set_option_string(self.mpv, "keepaspect-window", "no"), "allow free window aspect");
    }
    check(mpv_set_option_string(self.mpv, "cursor-autohide", "no"), "auto-hide cursor");
    check(mpv_set_option_string(self.mpv, "input-vo-keyboard", "yes"), "enable VO keyboard input");
    check(mpv_set_option_string(self.mpv, "title", " "), "blank window title");
    check(mpv_set_option_string(self.mpv, "hwdec", "auto-safe"), "hardware decoder");
    // Set before the first load: changing these while video shows makes mpv rebuild its shaders.
    const char *highQuality = self.hosted ? getenv("LUMEX_HIGH_QUALITY_VIDEO") : NULL;
    if (highQuality && strcmp(highQuality, "1") == 0) applyVideoQuality(self.mpv, YES, YES);
    __weak typeof(self) weakKeySelf = self;
    [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^NSEvent *(NSEvent *event) {
        if (event.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagControl)) return event;
        NSDictionary *keys = @{@123:@"LEFT", @124:@"RIGHT", @125:@"DOWN", @126:@"UP", @53:@"ESC", @36:@"ENTER", @49:@"SPACE"};
        NSString *key = keys[@(event.keyCode)] ?: event.characters;
        // The startup hold owns pause until the movie starts.
        if ([key isEqualToString:@"SPACE"] && weakKeySelf.startupTransition) return nil;
        if (weakKeySelf.hosted && [key isEqualToString:@"I"]) {
            [weakKeySelf.hud toggleInspector];
            return nil;
        }
        // S presses Skip Intro / Skip Credits / Up Next while one is offered (shown or not).
        if (weakKeySelf.hosted && ([key isEqualToString:@"s"] || [key isEqualToString:@"S"]) && [weakKeySelf.hud activateSkipPrompt]) {
            [weakKeySelf.hud wake];
            return nil;
        }
        // [ and ] mark where the intro ends and the credits start; Lumex saves them and confirms.
        if (weakKeySelf.hosted && ([key isEqualToString:@"["] || [key isEqualToString:@"]"])) {
            [weakKeySelf sendNotification:@"event" params:@{ @"type": @"mark",
                @"kind": [key isEqualToString:@"["] ? @"intro-end" : @"credits-start" }];
            return nil;
        }
        if ([key isEqualToString:@"UP"] || [key isEqualToString:@"DOWN"]) {
            [weakKeySelf command:@[@"add", @"volume", [key isEqualToString:@"UP"] ? @"5" : @"-5"]];
            if (weakKeySelf.hosted) [weakKeySelf.hud wake];
            return nil;
        }
        if (key.length) {
            [weakKeySelf command:@[@"keypress", key]];
            return nil;
        }
        return event;
    }];
    if (self.hosted) {
        [NSEvent addLocalMonitorForEventsMatchingMask:(NSEventMaskMouseMoved | NSEventMaskLeftMouseDown) handler:^NSEvent *(NSEvent *event) {
            weakKeySelf.hud.pointerActivity = YES;
            [weakKeySelf.hud wake];
            NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
            if (event.type == NSEventTypeLeftMouseDown || (now - weakKeySelf.lastActivitySentAt) >= 0.1) {
                weakKeySelf.lastActivitySentAt = now;
                [weakKeySelf sendNotification:@"event" params:@{ @"type": @"user-activity" }];
            }
            return event;
        }];
    }
    check(mpv_set_option_string(self.mpv, "keep-open", "yes"), "keep the last frame visible");
    const char *savedVolume = self.hosted ? getenv("GW_PLAYBACK_VOLUME") : NULL;
    const char *volume = self.testing ? "3" : (savedVolume ?: "15");
    self.volume = strtod(volume, NULL);
    check(mpv_set_option_string(self.mpv, "volume", volume), "volume");
    check(mpv_set_option_string(self.mpv, "volume-max", "100"), "cap volume at the slider range");
    NSString *resources = self.resourcesPath ?: NSBundle.mainBundle.resourcePath;
    check(mpv_set_option_string(self.mpv, "sub-font", "Inter"), "subtitle font");
    if (resources.length) {
        NSString *fonts = [resources stringByAppendingPathComponent:@"fonts"];
        check(mpv_set_option_string(self.mpv, "sub-fonts-dir", fonts.UTF8String), "bundled subtitle fonts");
    }
    disableScriptOption(self.mpv, "osc", "disable native OSC");
    // Swedish is shown from the secondary subtitle slot; draw it like the primary one
    // (mpv puts it at the top and strips its styling by default).
    check(mpv_set_option_string(self.mpv, "secondary-sub-pos", "100"), "secondary subtitle position");
    check(mpv_set_option_string(self.mpv, "secondary-sub-ass-override", "scale"), "secondary subtitle style");
    check(mpv_set_option_string(self.mpv, "osd-bar", "no"), "disable native bars");
    check(mpv_set_option_string(self.mpv, "video-osd", "yes"), "enable video OSD");
    check(mpv_set_option_string(self.mpv, "input-default-bindings", "yes"), "keyboard bindings");
    // mpv limits rewind by bytes. Keep the in-player buffer lean so total RAM stays steady near ~1 GiB.
    char forwardBytes[24], backBytes[24], readaheadSecs[24];
    snprintf(forwardBytes, sizeof forwardBytes, "%ldMiB", bufferSetting(self.hosted, "LUMEX_BUFFER_FORWARD_MIB", 192, 1024));
    snprintf(backBytes, sizeof backBytes, "%ldMiB", bufferSetting(self.hosted, "LUMEX_BUFFER_BACK_MIB", 96, 1024));
    snprintf(readaheadSecs, sizeof readaheadSecs, "%ld", bufferSetting(self.hosted, "LUMEX_BUFFER_READAHEAD_SECS", 30, 120));
    check(mpv_set_option_string(self.mpv, "demuxer-max-bytes", forwardBytes), "demuxer forward buffer");
    check(mpv_set_option_string(self.mpv, "demuxer-max-back-bytes", backBytes), "demuxer back buffer");
    check(mpv_set_option_string(self.mpv, "demuxer-donate-buffer", "no"), "keep buffer limits separate");
    check(mpv_set_option_string(self.mpv, "demuxer-readahead-secs", readaheadSecs), "demuxer readahead");
    check(mpv_set_option_string(self.mpv, "cache", "yes"), "enable buffering for local and remote media");
    check(mpv_set_option_string(self.mpv, "cache-secs", readaheadSecs), "cache readahead");
    check(mpv_set_option_string(self.mpv, "cache-on-disk", "no"), "keep the demuxer buffer in memory");
    if (self.hosted) check(mpv_set_option_string(self.mpv, "pause", "yes"), "hold initial load");
    // No cache-pause-initial/cache-pause-wait: like Windows, the startup hold (startupBufferReady)
    // already waits for ~3 s of buffer at launch, and mpv's own initial pause would add a second
    // multi-second stall to every cold seek.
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
    check(mpv_observe_property(self.mpv, 19, "demuxer-cache-state", MPV_FORMAT_NODE), "observe cache EOF");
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
        check(mpv_observe_property(self.mpv, 10, "mute", MPV_FORMAT_FLAG), "observe mute");
        check(mpv_observe_property(self.mpv, 11, "seekable", MPV_FORMAT_FLAG), "observe seekable");
        check(mpv_observe_property(self.mpv, 12, "media-title", MPV_FORMAT_STRING), "observe media title");
        check(mpv_observe_property(self.mpv, 13, "sub-scale", MPV_FORMAT_DOUBLE), "observe sub scale");
        check(mpv_observe_property(self.mpv, 14, "track-list", MPV_FORMAT_NODE), "observe track list");
        check(mpv_observe_property(self.mpv, 34, "chapter-list", MPV_FORMAT_NODE), "observe chapters");
        check(mpv_observe_property(self.mpv, 15, "paused-for-cache", MPV_FORMAT_FLAG), "observe buffering");
        check(mpv_observe_property(self.mpv, 16, "cache-buffering-state", MPV_FORMAT_INT64), "observe buffer percent");
        check(mpv_observe_property(self.mpv, 17, "user-data/lumex-sub-brightness", MPV_FORMAT_DOUBLE), "observe sub brightness");
        check(mpv_observe_property(self.mpv, 18, "demuxer-cache-duration", MPV_FORMAT_DOUBLE), "observe cache duration");
        check(mpv_observe_property(self.mpv, 19, "demuxer-cache-state", MPV_FORMAT_NODE), "observe cache state");
        check(mpv_observe_property(self.mpv, 30, "osd-dimensions", MPV_FORMAT_NODE), "observe render size");
        check(mpv_observe_property(self.mpv, 31, "frame-drop-count", MPV_FORMAT_INT64), "observe dropped frames");
        check(mpv_observe_property(self.mpv, 32, "decoder-frame-drop-count", MPV_FORMAT_INT64), "observe decoder drops");
        check(mpv_observe_property(self.mpv, 33, "vo-delayed-frame-count", MPV_FORMAT_INT64), "observe late frames");
        for (NSInteger i = 0; i < PictureCount; i++)
            check(mpv_observe_property(self.mpv, 20 + i, PictureProperties[i].UTF8String, MPV_FORMAT_INT64), "observe picture");
        NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
        [nc addObserver:self selector:@selector(onObservedWindowChanged:) name:NSApplicationDidBecomeActiveNotification object:NSApp];
        [nc addObserver:self selector:@selector(onObservedWindowChanged:) name:NSApplicationDidResignActiveNotification object:NSApp];
    }
    self.started = NSDate.date;
    // Events are drained when mpv signals them; the timer only runs time-based holds and checks.
    mpv_set_wakeup_callback(self.mpv, mpvWakeup, (__bridge void *)self);
    [self updateTickRate];
    if (self.hosted) {
        [self sendNotification:@"ready" params:@{ @"pid": @(getpid()) }];
    }
    if (media) [self command:@[@"loadfile", media]];
    else if (!self.hosted) [self openFile:nil];
}
- (void)hideTitlebarBackdropIn:(NSView *)root {
    // Only strip titlebar chrome; materials in the playback content belong to the HUD.
    if (root == root.window.contentView) return;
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
    if (self.hud.window != win) {
        [self.hud removeFromSuperview];
        self.hud = [[NativeHUD alloc] initWithFrame:win.contentView.bounds]; self.hud.player = self;
        [win.contentView addSubview:self.hud positioned:NSWindowAbove relativeTo:nil];
        win.acceptsMouseMovedEvents = YES;
    }
    BOOL fullscreen = [self isWindowFullscreen:win];
    win.movable = !fullscreen;
    win.movableByWindowBackground = NO;
    if (!fullscreen) {
        NSWindowStyleMask needed = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
            NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView;
        if ((win.styleMask & needed) != needed) win.styleMask |= needed;
    }
    if (win.titleVisibility != NSWindowTitleHidden) win.titleVisibility = NSWindowTitleHidden;
    if (!win.titlebarAppearsTransparent) win.titlebarAppearsTransparent = YES;
    if (!(win.styleMask & NSWindowStyleMaskFullSizeContentView)) win.styleMask |= NSWindowStyleMaskFullSizeContentView;
    if (win.titlebarSeparatorStyle != NSTitlebarSeparatorStyleNone) win.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    // An empty toolbar still paints a gray strip above the video.
    if (win.toolbar) win.toolbar = nil;
    win.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    if (win.contentView.superview) [self hideTitlebarBackdropIn:win.contentView.superview];
    // mpv's TitleBar is a direct NSVisualEffectView child of contentView.
    // Do not descend into the HUD: its glass/material panels must stay visible.
    for (NSView *view in win.contentView.subviews) {
        if ([view isKindOfClass:NSVisualEffectView.class]) {
            [view removeFromSuperview];
        }
    }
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
    if (self.hosted) [self.window setFrame:[self windowedFrameForScreen:self.window.screen] display:YES];
    [self command:@[@"set", @"fullscreen", @"no"]];
    [self sendStatusForce:YES];
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender { return YES; }
- (void)mpvDidWakeUp {
    if (atomic_exchange(&_drainQueued, true)) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        atomic_store(&self->_drainQueued, false);
        [self pump];
        [self afterPump];
    });
}
/**
 * Startup and fullscreen holds, an owed status update, the self-test and the pre-macOS 14 HUD
 * need ~30 Hz checks; otherwise a slow timer is enough for frame-health reports.
 */
- (BOOL)needsFastTick {
    if (self.statusPending || self.fsExitAwaitingRender || self.testing || self.video.snapshotPath.length) return YES;
    if (self.hosted && self.startupTransition) return YES;
    if (@available(macOS 14.0, *)) return NO;
    return self.hud != nil;
}
- (void)updateTickRate {
    if (self.stopping) return;
    NSTimeInterval interval = [self needsFastTick] ? 0.03 : 0.25;
    if (self.timer && self.timerInterval == interval) return;
    [self.timer invalidate];
    self.timerInterval = interval;
    self.timer = [NSTimer timerWithTimeInterval:interval target:self selector:@selector(tick:) userInfo:nil repeats:YES];
    self.timer.tolerance = interval * 0.1;
    [NSRunLoop.mainRunLoop addTimer:self.timer forMode:NSRunLoopCommonModes];
}
- (void)tick:(NSTimer *)timer {
    [self pump];
    [self afterPump];
}
- (void)afterPump {
    [self updateTickRate];
    // The HUD stops redrawing while hidden; loading must bring back the spinner.
    if (self.hud && (self.buffering || self.startupTransition || self.fullscreenTransition || self.seekLoading)) [self.hud resumeDisplay];
}
- (void)pump {
    if (@available(macOS 14.0, *)) { } else [self.hud refresh];
    if (self.stopping) return;
    if (self.statusPending && NSProcessInfo.processInfo.systemUptime - self.lastStatusSentAt >= 0.06) [self sendStatusForce:YES];
    for (;;) {
        mpv_event *event = mpv_wait_event(self.mpv, 0);
        if (event->event_id == MPV_EVENT_NONE) break;
        if (event->event_id == MPV_EVENT_LOG_MESSAGE) {
            mpv_event_log_message *log = event->data;
            fprintf(stderr, "[%s] %s", log->prefix, log->text);
        }
        if (self.hosted && event->event_id == MPV_EVENT_START_FILE) {
            [self clearPendingSeek];
            self.cachedRanges = @[];
            self.hasPosition = NO;
            self.hasDuration = NO;
            self.hasCacheDuration = NO;
            self.cacheDuration = 0;
            self.cacheAtEOF = NO;
            self.videoReady = NO;
            // A read still in flight belongs to the previous file.
            self.videoParamsPending = NO;
            [self completeRenderWarmup];
            self.renderWarmup = 0;
            int startupPause = 1;
            mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &startupPause);
            // A fullscreen-exit hold from the previous movie must not resume this one.
            self.resumeAfterFsTransition = NO;
            if (self.fsExitAwaitingRender) [self finishFullscreenExit];
            [self cancelRenderSync];
            self.renderSyncCancels = 0;
            self.renderSyncCancelReason = nil;
            self.renderSyncSteps = nil;
            self.holdStartedAt = NSProcessInfo.processInfo.systemUptime;
            self.holdFrameReady = NO;
            self.firstFrameAt = 0;
            self.renderSyncedAt = 0;
            self.startupLeftFullscreen = NO;
            self.startupLoadedAt = 0;
            self.startupTransition = YES;
            self.videoCovered = YES;
            [self.hud updateVideoCover];
            self.subSlotsKnown = NO;
            self.subSlotReads = 0;
            self.subResync = NO;
            self.hotAssigned = NO;
            self.requestedSub = nil;
            self.visibleSub = @"no";
            [self sendNotification:@"event" params:@{ @"type": @"start-file" }];
            [self sendStatusForce:YES];
        }
        if (self.hosted && event->event_id == MPV_EVENT_FILE_LOADED) {
            [self applicationShouldHandleReopen:NSApp hasVisibleWindows:YES];
            self.desiredFullscreen = YES;
            [self applyFullscreen];
            if (!self.fullscreenTransition) {
                [self command:@[@"set", @"fullscreen", @"yes"]];
            }
            {
                NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
                if (!self.startupTransition) self.holdStartedAt = now;
                self.startupTransition = YES;
                self.startupLoadedAt = now;
                if (!self.mpvFullscreen || self.fullscreenChangedAt <= 0) self.fullscreenChangedAt = now;
                int pauseFlag = 1;
                mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &pauseFlag);
            }
            [self readSubtitleSlots];
            [self sendNotification:@"event" params:@{ @"type": @"file-loaded" }];
            [self sendStatusForce:YES];
            [self sendWindowStateForce:YES];
        }
        // A reused core can load a file whose video-out-params equal the previous
        // file's, and observers only fire on change, so START_FILE's videoReady
        // reset would never be cleared. PLAYBACK_RESTART fires per file once the
        // first frame is ready (also while paused); read the params then. Never synchronously: the
        // VO can be waiting on the main queue (window setup, teardown) while mpv holds its core lock.
        if (self.hosted && event->event_id == MPV_EVENT_PLAYBACK_RESTART && !self.videoReady && !self.videoParamsPending) {
            self.videoParamsPending = YES;
            mpv_get_property_async(self.mpv, VideoParamsReply, "video-out-params", MPV_FORMAT_NODE);
        }
        if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY && event->reply_userdata == VideoParamsReply) {
            if (self.videoParamsPending && event->error >= 0) self.videoReady = YES;
            self.videoParamsPending = NO;
            mpv_event_property *reply = event->data;
            if (event->error >= 0 && reply && reply->format == MPV_FORMAT_NODE) [self updateVideoAspect:(const mpv_node *)reply->data];
        }
        if (self.hosted && event->event_id == MPV_EVENT_PLAYBACK_RESTART && self.startupTransition) {
            if (self.firstFrameAt <= 0) self.firstFrameAt = NSProcessInfo.processInfo.systemUptime;
            self.holdFrameReady = YES;
        }
        // Seeks Lumex didn't announce (mpv's own key bindings) start the pending state here.
        if (self.hosted && event->event_id == MPV_EVENT_SEEK) {
            if (self.seekPendingSince <= 0) [self anticipateSeekTo:NAN uncached:NO];
            self.seekStarted = YES;
        }
        if (self.hosted && event->event_id == MPV_EVENT_PLAYBACK_RESTART && self.seekPendingSince > 0) {
            [self clearPendingSeek];
            [self sendStatusForce:YES];
        }
        // A seek during the hold (restoring an audio track) brings a new first frame to draw.
        if (self.hosted && event->event_id == MPV_EVENT_SEEK && self.startupTransition) {
            self.holdFrameReady = NO;
            [self cancelRenderSync:@"seek"];
        }
        // A changed video filter or format can need new shaders; draw again before starting.
        if (self.hosted && event->event_id == MPV_EVENT_VIDEO_RECONFIG && self.startupTransition) [self cancelRenderSync:@"reconfig"];
        if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY && event->reply_userdata == FrameNumberReply) {
            self.video.frameQueryPending = NO;
            mpv_event_property *property = event->data;
            if (event->error >= 0 && property && property->format == MPV_FORMAT_INT64 && property->data) {
                int64_t frameNo = *(int64_t *)property->data;
                if (frameNo > 0 && (NSUInteger)frameNo > self.video.colorfulFrames) {
                    if (self.video.colorfulFrames > 0) self.video.moving = YES;
                    self.video.colorfulFrames = (NSUInteger)frameNo;
                    self.video.frames = (NSUInteger)frameNo;
                }
            }
        }
        if (event->event_id == MPV_EVENT_COMMAND_REPLY && event->reply_userdata == SnapshotCommand) {
            self.video.snapshotPending = NO;
            if (event->error >= 0 && [[NSFileManager defaultManager] fileExistsAtPath:self.video.snapshotPath]) {
                self.video.captured = YES;
            }
        }
        if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY && event->reply_userdata > RenderSyncReply) {
            [self renderSyncReplied:event->reply_userdata - RenderSyncReply error:event->error];
        }
        if (event->event_id == MPV_EVENT_SHUTDOWN) { [self finish]; return; }
        if (self.hosted && event->event_id == MPV_EVENT_GET_PROPERTY_REPLY &&
            (event->reply_userdata == SubPrimaryReply || event->reply_userdata == SubSecondaryReply ||
             event->reply_userdata == SubTracksReply)) {
            [self onSubtitleSlotRead:event];
        }
        if (self.hosted && event->event_id == MPV_EVENT_SET_PROPERTY_REPLY && event->reply_userdata == SubSlotCommand &&
            event->error < 0 && self.subSlotsKnown && self.subSlotReads == 0) {
            self.subResync = YES;
            [self readSubtitleSlots];
        }
        if (event->event_id == MPV_EVENT_PROPERTY_CHANGE) {
            mpv_event_property *property = event->data;
            if (event->reply_userdata == 1 && property->format == MPV_FORMAT_DOUBLE) {
                self.position = *(double *)property->data;
                self.hasPosition = YES;
                [self sendStatusForce:NO];
            }
            if (event->reply_userdata == 2 && property->format == MPV_FORMAT_NODE) self.audioReady = YES;
            if (event->reply_userdata == 3 && property->format == MPV_FORMAT_NODE) {
                self.videoReady = YES;
                [self updateVideoAspect:(const mpv_node *)property->data];
            }
            if (event->reply_userdata == 4 && property->format == MPV_FORMAT_FLAG) {
                self.paused = *(int *)property->data;
                [self sendStatusForce:YES];
            }
            if (event->reply_userdata == 5 && property->format == MPV_FORMAT_FLAG) {
                BOOL wasFs = self.mpvFullscreen;
                BOOL nextFs = (*(int *)property->data) != 0;
                self.mpvFullscreen = nextFs;
                self.desiredFullscreen = nextFs;
                self.fullscreenChangedAt = NSProcessInfo.processInfo.systemUptime;
                if (self.startupTransition) {
                    self.startupLeftFullscreen = !nextFs;
                    [self cancelRenderSync:@"fs"];
                }
                [self applyFullscreen];
                NSWindow *win = [self activeWindow];
                if (self.hosted && nextFs && self.compactMode) {
                    // The viewer went fullscreen from the credits window; tell Lumex it was left.
                    self.compactMode = NO;
                    [self applyCompactChrome:win];
                    [self.hud setCompact:NO];
                    [self sendNotification:@"event" params:@{ @"type": @"compact-expand" }];
                }
                if (self.hosted && wasFs && !nextFs) {
                    self.fullscreenTransition = YES;
                    // The startup hold keeps the movie paused and redraws at the new size itself.
                    if (!self.paused && !self.startupTransition) {
                        self.resumeAfterFsTransition = YES;
                        int pauseFlag = 1;
                        mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &pauseFlag);
                    }
                    [self sendStatusForce:YES];
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.12 * NSEC_PER_SEC)),
                        dispatch_get_main_queue(), ^{
                        NSWindow *w = [self activeWindow];
                        if (w && !self.mpvFullscreen) {
                            [self styleWindow:w];
                            NSRect target = [self windowedFrameForScreen:w.screen];
                            [w setFrame:target display:YES];
                            if (self.startupTransition) {
                                self.fullscreenTransition = NO;
                                self.lastResizeAt = NSProcessInfo.processInfo.systemUptime;
                                [self cancelRenderSync];
                                [self sendStatusForce:YES];
                                [self sendWindowStateForce:YES];
                                return;
                            }
                            // Stay paused behind the spinner until mpv has redrawn at the new size.
                            NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
                            [self cancelRenderSync];
                            self.renderSyncCancels = 0;
                            self.renderSyncCancelReason = nil;
                            self.renderSyncSteps = nil;
                            self.fsExitAwaitingRender = YES;
                            self.fsExitSawResize = NO;
                            self.fsExitStartedAt = now;
                            self.fsExitLastResizeAt = now;
                        } else {
                            [self finishFullscreenExit];
                        }
                    });
                } else if (self.hosted) {
                    if (win) [self styleWindow:win];
                    if (self.fsExitAwaitingRender) [self finishFullscreenExit];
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
                // Swedish is drawn from the secondary slot, which has its own size.
                double secondaryScale = self.subScale;
                mpv_set_property_async(self.mpv, 0, "secondary-sub-scale", MPV_FORMAT_DOUBLE, &secondaryScale);
                [self sendStatusForce:NO];
            }
            if (event->reply_userdata == 34 && property->format == MPV_FORMAT_NODE) {
                NSArray<NSDictionary *> *chapters = [self parseChapterListNode:(const mpv_node *)property->data];
                if (![chapters isEqualToArray:self.chapterList ?: @[]]) {
                    self.chapterList = chapters;
                    self.chapterListRevision++;
                    [self sendStatusForce:YES];
                }
            }
            if (event->reply_userdata == 14 && property->format == MPV_FORMAT_NODE) {
                self.trackList = [self parseTrackListNode:(const mpv_node *)property->data];
                if (self.subSlotsKnown) [self syncSubtitles];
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
            if (event->reply_userdata >= 20 && event->reply_userdata < 20 + (uint64_t)PictureCount && property->format == MPV_FORMAT_INT64) {
                if (!self.picture) self.picture = [NSMutableDictionary dictionary];
                self.picture[PictureProperties[event->reply_userdata - 20]] = @(*(int64_t *)property->data);
                [self sendStatusForce:NO];
            }
            if (event->reply_userdata >= 31 && event->reply_userdata <= 33 && property->format == MPV_FORMAT_INT64) {
                int64_t count = *(int64_t *)property->data;
                if (event->reply_userdata == 31) self.frameDrops = count;
                else if (event->reply_userdata == 32) self.decoderFrameDrops = count;
                else self.delayedFrames = count;
            }
            if (event->reply_userdata == 30) {
                NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
                self.lastResizeAt = now;
                // A draw at the old size says nothing about the new one.
                if (self.startupTransition || self.fsExitAwaitingRender) [self cancelRenderSync:@"resize"];
                if (self.fsExitAwaitingRender) {
                    self.fsExitSawResize = YES;
                    self.fsExitLastResizeAt = now;
                }
            }
            if (event->reply_userdata == 19 && property->format == MPV_FORMAT_NODE) {
                const mpv_node *node = property->data;
                self.cacheAtEOF = NO;
                if (node->format == MPV_FORMAT_NODE_MAP && node->u.list) {
                    for (int i = 0; i < node->u.list->num; i++) {
                        const mpv_node *value = &node->u.list->values[i];
                        if (strcmp(node->u.list->keys[i], "eof") == 0 && value->format == MPV_FORMAT_FLAG)
                            self.cacheAtEOF = value->u.flag != 0;
                        if (strcmp(node->u.list->keys[i], "seekable-ranges") == 0 && value->format == MPV_FORMAT_NODE_ARRAY && value->u.list) {
                            NSMutableArray *ranges = [NSMutableArray new];
                            for (int r = 0; r < value->u.list->num; r++) {
                                const mpv_node *range = &value->u.list->values[r];
                                if (range->format != MPV_FORMAT_NODE_MAP || !range->u.list) continue;
                                double start = NAN, end = NAN;
                                for (int k = 0; k < range->u.list->num; k++) {
                                    const mpv_node *v = &range->u.list->values[k];
                                    if (v->format != MPV_FORMAT_DOUBLE) continue;
                                    if (!strcmp(range->u.list->keys[k], "start")) start = v->u.double_;
                                    if (!strcmp(range->u.list->keys[k], "end")) end = v->u.double_;
                                }
                                if (isfinite(start) && isfinite(end)) [ranges addObject:@[@(start), @(end)]];
                            }
                            self.cachedRanges = ranges;
                        }
                    }
                }
            }
            if (event->reply_userdata == 18) {
                double val = property->format == MPV_FORMAT_DOUBLE ? *(double *)property->data : -1;
                self.hasCacheDuration = isfinite(val) && val >= 0;
                self.cacheDuration = val;
                [self sendStatusForce:NO];
            }
        }
        if (event->event_id == MPV_EVENT_END_FILE) {
            mpv_event_end_file *end = (mpv_event_end_file *)event->data;
            // Not released: the player stays paused, and the next file holds again.
            if (self.startupTransition) [self cancelRenderSync];
            [self completeRenderWarmup];
            [self clearPendingSeek];
            self.startupTransition = NO;
            self.subSlotsKnown = NO;
            self.subSlotReads = 0;
            self.startupLoadedAt = 0;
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
    if (self.fsExitAwaitingRender && !self.startupTransition) {
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        // Each resize rebuilds the swapchain and can compile size-dependent passes. Once resizes
        // have stopped for a moment (or none arrive), wait for a real draw at the new size; never hang.
        NSTimeInterval quietSince = self.fsExitSawResize ? self.fsExitLastResizeAt : self.fsExitStartedAt;
        NSTimeInterval quiet = self.fsExitSawResize ? ResizeQuietSeconds : 0.5;
        [self advanceRenderSyncFallback];
        if (self.renderSynced) [self finishFullscreenExit:@"drawn"];
        else if (now - self.fsExitStartedAt >= FullscreenExitHoldMaxSeconds) [self finishFullscreenExit:@"timeout"];
        else if (self.renderSyncLeft == 0 && !self.renderSyncUnavailable && now - quietSince >= quiet) [self startRenderSync];
    }
    if (self.hosted && self.startupTransition && self.startupLoadedAt > 0 && self.mpv) {
        [self advanceStartupHold];
        if (self.stopping) return;
    }
    if (self.hosted) [self reportFrameHealth];
    if (self.mpv && self.videoReady) {
        NSWindow *win = [self activeWindow];
        if (win && win != self.styledWindow) {
            [self styleWindow:win];
            self.styledWindow = win;
            [self attachWindowObservers:win];
        }
        if (self.testing || self.video.snapshotPath.length) {
            // Async only: on stop, mpv tears the video output down holding its core lock while the
            // VO waits on the main queue, so a synchronous call here would deadlock the helper.
            if (!self.video.frameQueryPending) {
                self.video.frameQueryPending = YES;
                mpv_get_property_async(self.mpv, FrameNumberReply, "estimated-frame-number", MPV_FORMAT_INT64);
            }
            if (self.video.snapshotPath.length && !self.video.captured && !self.video.snapshotPending &&
                self.video.colorfulFrames > 2) {
                self.video.snapshotPending = YES;
                const char *cmd[] = { "screenshot-to-file", self.video.snapshotPath.UTF8String, "video", NULL };
                mpv_command_async(self.mpv, SnapshotCommand, cmd);
            }
        }
    }
    if (!self.testing) return;
    // HUD startup is outside the interaction test timeline.
    if (!self.testReady) {
        if (!self.hud || self.position < 0.6 || self.video.colorfulFrames < 15) return;
        self.testReady = YES;
        self.started = NSDate.date;
    }
    double elapsed = -self.started.timeIntervalSinceNow;
    if (self.phase == 0 && elapsed > 2) {
        self.results[@"nativeControlsLoaded"] = @(self.hud != nil);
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
    [self.hud removeFromSuperview];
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
        mpv_set_wakeup_callback(mpv, NULL, NULL);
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

static void mpvWakeup(void *ctx) { [(__bridge Prototype *)ctx mpvDidWakeUp]; }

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
