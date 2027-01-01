#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreVideo/CoreVideo.h>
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
#import <mpv/client.h>
#import "text-bounds.h"
#import "startup-buffer.h"
#import "../skip-join.h"

extern NSString * const kCAContextIgnoresHitTest;

@interface CAContext : NSObject
+ (CAContext *)remoteContextWithOptions:(NSDictionary *)options;
@property (readonly) uint32_t contextId;
@property (strong) CALayer *layer;
@property BOOL colorMatchUntaggedContent;
@end

static CAMetalLayer *findMetalLayerInLayer(CALayer *layer) {
    if (!layer) return nil;
    if ([layer isKindOfClass:[CAMetalLayer class]]) return (CAMetalLayer *)layer;
    for (CALayer *sub in layer.sublayers) {
        CAMetalLayer *found = findMetalLayerInLayer(sub);
        if (found) return found;
    }
    return nil;
}

static CAMetalLayer *findMetalLayerInView(NSView *view) {
    if (!view) return nil;
    CAMetalLayer *found = findMetalLayerInLayer(view.layer);
    if (found) return found;
    for (NSView *sub in view.subviews) {
        found = findMetalLayerInView(sub);
        if (found) return found;
    }
    return nil;
}

// Cocoa's video output dispatches window/layer work to the main queue. Never wait for
// the mpv core from that queue: it may itself be waiting for Cocoa.
static int setStringPropertyAsync(mpv_handle *mpv, const char *name, const char *value) {
    return mpv_set_property_async(mpv, 0, name, MPV_FORMAT_STRING, &value);
}

static NSString *initialTrack(id value) {
    if (![value isKindOfClass:NSString.class]) return @"auto";
    if ([value isEqualToString:@"no"]) return value;
    return [value rangeOfString:@"^[1-9][0-9]{0,5}$" options:NSRegularExpressionSearch].location == NSNotFound ? @"auto" : value;
}

// osd-overlay id for the startup subtitle warm-up glyph.
static const char *const WarmupOverlayId = "4242";
// Subtitle slots: reads of sid and secondary-sid after a file loads, and the writes that set them.
static const uint64_t SubPrimaryReply = 50;
static const uint64_t SubSecondaryReply = 51;
static const uint64_t SubSlotCommand = 52;
// The track list is read with the slots: observers only report changes, so replaying the same
// movie may never deliver it.
static const uint64_t SubTracksReply = 53;
// Test-only frame counting and snapshot (--snapshot).
static const uint64_t FrameNumberReply = 60;
static const uint64_t SnapshotCommand = 61;
static const uint64_t VideoParamsReply = 62;
static const uint64_t StatsReply = 63;
static const uint64_t LoadCommand = 64;
static const uint64_t AddSubtitleCommand = 65;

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

// "High quality video": separable spline36 luma scaling + antiring, HDR peak/contrast recovery,
// and debanding. Avoids non-separable 2D polar ewa_lanczossharp over MoltenVK on Apple Silicon.
// The defaults are fixed because reading option-info here would wait on the mpv core.
static const char *const HighQualityOptions[][3] = {
    { "scale", "spline36", "lanczos" },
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

// Lumex sizes the in-memory playback buffers from installed RAM (playback-memory.ts) and passes
// them in the environment. Missing or out-of-range values keep the smallest (default) sizes.
static long bufferSetting(const char *name, long minValue, long maxValue) {
    const char *raw = getenv(name);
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

@interface Prototype : NSObject <NSApplicationDelegate>
@property BOOL hosted;
// The movie is a quality the remote host converts. If it fails, Lumex loads the original instead.
@property BOOL converted;
// That happened, and the next load has not been sent yet.
@property BOOL conversionFailed;
// Loads mpv has not run yet: until then its events belong to the previous movie.
@property NSUInteger pendingLoads;
// Subtitles that came with a converted movie: [url, title, lang], added one at a time so they stay in order.
@property NSMutableArray<NSArray<NSString *> *> *subtitleQueue;
@property BOOL addingSubtitle;
@property NSString *ipcSocketPath;
@property NSString *resourcesPath;
@property int rpcFd;
@property dispatch_source_t rpcReadSource;
@property dispatch_source_t termSignalSource;
@property NSMutableData *rpcReadBuffer;
@property NSTimeInterval lastStatusSentAt;
@property BOOL statusPending;
@property mpv_handle *mpv;
@property NSTimer *timer;
@property NSTimeInterval timerInterval;

// Headless CoreAnimation surface export (CAContext -> CALayerHost in Lumex.app).
@property (strong) CAContext *remoteContext;
@property (strong) CALayer *rootLayer;
@property (weak) CAMetalLayer *metalLayer;
@property (weak) NSWindow *mpvWindow;
@property BOOL surfaceExported;
@property BOOL hasSurfaceGeometry;
@property CGFloat targetWidth;
@property CGFloat targetHeight;
@property CGFloat targetScale;
@property CGFloat targetScreenX;
@property CGFloat targetScreenY;
@property CGFloat videoAspect;
// The movie uses an HDR transfer (PQ or HLG).
@property BOOL videoHDR;
// How far above SDR white the host window's screen can go right now (1 = no HDR headroom, 0 = unknown).
@property double displayHeadroom;
// The last target-peak sent to mpv, in nits (0 = auto).
@property int targetPeak;

// --snapshot, for the windowed integration test: one screenshot once frames are advancing.
@property NSString *snapshotPath;
@property int64_t snapshotFrame;
@property BOOL frameQueryPending;
@property BOOL snapshotPending;
@property BOOL snapshotWritten;
@property BOOL videoReady;
@property BOOL videoParamsPending;
@property double position;
@property BOOL hasPosition;
@property double duration;
@property BOOL hasDuration;
@property BOOL paused;
@property double volume;
@property NSString *audioTrack;
@property NSString *subtitleTrack;
@property BOOL stopping;
@property BOOL fullscreenTransition;
@property BOOL startupTransition;
@property BOOL videoCovered;
@property NSTimeInterval startupLoadedAt;
@property double cacheDuration;
@property BOOL hasCacheDuration;
@property BOOL cacheAtEOF;
@property BOOL resumeAfterFsTransition;
@property BOOL fsExitAwaitingRender;
@property BOOL fsExitSawResize;
@property NSTimeInterval fsExitStartedAt;
@property NSTimeInterval fsExitLastResizeAt;
@property NSInteger renderWarmup; // 0 pending, 1 drawing, 2 done
@property BOOL settingsPending;
@property NSTimeInterval holdStartedAt;
@property NSTimeInterval firstFrameAt;
@property NSTimeInterval lastResizeAt;
@property NSTimeInterval fullscreenChangedAt;
@property BOOL startupLeftFullscreen;
@property BOOL holdFrameReady;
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
@property BOOL mpvFullscreen;
@property BOOL muted;
@property BOOL seekable;
@property BOOL buffering;
@property NSTimeInterval seekPendingSince;
@property BOOL seekStarted;
@property BOOL seekUncached;
@property double seekTarget;
@property NSArray<NSArray<NSNumber *> *> *cachedRanges;
@property SkipJoin skipJoin;
@property (readonly) BOOL seekLoading;
@property NSInteger bufferPercent;
@property double subScale;
@property double subBrightness;
@property double subPos;
@property BOOL subYellow;
@property BOOL subBackground;
@property NSString *mediaTitle;
@property (nonatomic) NSArray<NSDictionary *> *trackList;
@property NSUInteger trackListRevision;
@property NSUInteger sentTrackListRevision;
@property (nonatomic) NSArray<NSDictionary *> *chapterList;
@property NSUInteger chapterListRevision;
@property NSUInteger sentChapterListRevision;
@property NSString *visibleSub;
@property NSString *requestedSub;
@property NSString *primarySlot;
@property NSString *secondarySlot;
@property NSInteger subSlotReads;
@property BOOL subSlotsKnown;
@property BOOL subResync;
@property NSString *originalLanguage;
@property int64_t frameDrops;
@property int64_t decoderFrameDrops;
@property int64_t delayedFrames;
@property NSString *lastFrameReport;
@property NSUInteger statsPending;
@property NSMutableDictionary *collectingStats;
@property NSDictionary *lastStats;
@property id statsRequestId;
@property NSTimeInterval lastFrameReportAt;

- (void)setSubtitleYellow:(BOOL)yellow background:(BOOL)background;
- (void)command:(NSArray<NSString *> *)arguments;
- (void)selectSubtitle:(NSString *)trackId;
- (void)sendNotification:(NSString *)method params:(NSDictionary *)params;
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
        _subPos = 100.0;
        _seekable = YES;
        _bufferPercent = -1;
        _trackList = @[];
        _targetWidth = 1280;
        _targetHeight = 720;
        _targetScale = 2.0;
        _mpvFullscreen = YES;
        _seekTarget = NAN;
    }
    return self;
}

- (void)applySurfaceGeometry {
    CGFloat w = MAX(1, round(self.targetWidth));
    CGFloat h = MAX(1, round(self.targetHeight));
    CGFloat s = self.targetScale > 0 ? self.targetScale : 2.0;
    if (self.mpvWindow) {
        // Position the hidden offscreen window on the host window's target NSScreen so mpv's
        // CVDisplayLink and ICC profile match the display where Lumex.app shows the video.
        NSRect frame = NSMakeRect(self.targetScreenX, self.targetScreenY, w, h);
        [self.mpvWindow setFrame:frame display:NO];
    }
    if (self.metalLayer && self.rootLayer) {
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        if (self.metalLayer.superlayer != self.rootLayer) {
            [self.metalLayer removeFromSuperlayer];
            [self.rootLayer addSublayer:self.metalLayer];
        }
        self.rootLayer.bounds = CGRectMake(0, 0, w, h);
        self.rootLayer.contentsScale = s;
        self.metalLayer.frame = CGRectMake(0, 0, w, h);
        self.metalLayer.contentsScale = s;
        self.metalLayer.drawableSize = CGSizeMake(round(w * s), round(h * s));
        [CATransaction commit];
        [CATransaction flush];
    }
}

- (void)emitSurfaceReady {
    if (!self.surfaceExported || !self.remoteContext || self.remoteContext.contextId == 0) return;
    [self sendNotification:@"surface-ready" params:@{
        @"contextId": @(self.remoteContext.contextId),
        @"width": @(MAX(1, round(self.targetWidth))),
        @"height": @(MAX(1, round(self.targetHeight))),
        @"scale": @(self.targetScale > 0 ? self.targetScale : 2.0),
    }];
}

- (void)detachMetalLayerFromView:(CAMetalLayer *)ml {
    // mpv's swift.View owns ml via view.layer = ml and ml.delegate = view. If we leave
    // view.layer pointing at ml, AppKit reclaims ml back into the hidden mpvWindow's
    // NSViewBackingLayer on the next layout/setFrame pass, emptying our CAContext.
    NSView *ownerView = [ml.delegate isKindOfClass:NSView.class] ? (NSView *)ml.delegate : nil;
    ml.delegate = nil;
    if (ownerView && ownerView.layer == ml) {
        ownerView.layer = [CALayer layer];
    }
}

- (void)scanForMetalLayer {
    // Always scan NSApp.windows for a newly created CAMetalLayer (e.g. when mpv recreates its
    // VO for a subsequent movie on a reused worker) before assuming the existing layer is current.
    CAMetalLayer *foundMl = nil;
    NSWindow *foundWin = nil;
    for (NSWindow *win in NSApp.windows) {
        CAMetalLayer *ml = findMetalLayerInView(win.contentView);
        if (ml) {
            foundMl = ml;
            foundWin = win;
            break;
        }
    }

    if (!foundMl) {
        // Still holding our detached current layer on a live mpvWindow: verify it stays attached.
        if (self.surfaceExported && self.metalLayer && self.remoteContext.contextId > 0 &&
            self.mpvWindow && [NSApp.windows containsObject:self.mpvWindow]) {
            if (self.metalLayer.superlayer != self.rootLayer && self.rootLayer) {
                [self applySurfaceGeometry];
            }
        }
        return;
    }

    if (foundMl == self.metalLayer && self.surfaceExported && self.remoteContext.contextId > 0) {
        [self detachMetalLayerFromView:foundMl];
        if (foundMl.superlayer != self.rootLayer) [self applySurfaceGeometry];
        return;
    }

    self.mpvWindow = foundWin;
    [foundWin orderOut:nil];
    [self detachMetalLayerFromView:foundMl];

    if (!self.remoteContext) {
        self.remoteContext = [CAContext remoteContextWithOptions:@{
            kCAContextIgnoresHitTest: @YES,
        }];
        self.remoteContext.colorMatchUntaggedContent = YES;
    }
    if (!self.rootLayer) {
        self.rootLayer = [CALayer layer];
        self.rootLayer.backgroundColor = CGColorGetConstantColor(kCGColorBlack);
        self.rootLayer.geometryFlipped = NO;
        self.rootLayer.anchorPoint = CGPointMake(0, 0);
        self.rootLayer.position = CGPointMake(0, 0);
    }

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    for (CALayer *stale in [self.rootLayer.sublayers copy]) {
        if (stale != foundMl) [stale removeFromSuperlayer];
    }
    if (foundMl.superlayer != self.rootLayer) {
        [foundMl removeFromSuperlayer];
        foundMl.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
        [self.rootLayer addSublayer:foundMl];
    }
    if (self.remoteContext.layer != self.rootLayer) {
        self.remoteContext.layer = self.rootLayer;
    }
    [CATransaction commit];
    [CATransaction flush];

    self.metalLayer = foundMl;
    self.surfaceExported = (self.remoteContext.contextId > 0);
    [self applySurfaceGeometry];
    [self emitSurfaceReady];
}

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

- (void)anticipateSeekTo:(double)target uncached:(BOOL)uncached {
    self.seekPendingSince = NSProcessInfo.processInfo.systemUptime;
    self.seekStarted = NO;
    self.seekTarget = target;
    self.seekUncached = uncached || (isfinite(target) && ![self isBuffered:target]);
}

- (double)relativeSeekBase {
    if (self.seekPendingSince > 0) return self.seekTarget;
    return self.hasPosition ? self.position : NAN;
}

- (void)clearPendingSeek {
    self.seekPendingSince = 0; self.seekStarted = NO; self.seekUncached = NO; self.seekTarget = NAN;
}

- (void)dropWaitingSkip {
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(sendJoinedSkip) object:nil];
    _skipJoin.waiting = false;
}

- (BOOL)joinSkip:(double)delta {
    double base = [self relativeSeekBase];
    if (!self.hosted || self.startupTransition) {
        [self anticipateSeekTo:base + delta uncached:NO];
        return NO;
    }
    double target = skipJoinTarget(&_skipJoin, base, delta, self.duration);
    BOOL loading = self.seekPendingSince > 0 && self.seekUncached;
    SkipAction action = skipJoinPress(&_skipJoin, NSProcessInfo.processInfo.systemUptime, target, [self isBuffered:target], loading);
    [self anticipateSeekTo:target uncached:NO];
    [self sendStatusForce:YES];
    if (action == SkipWait) {
        [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(sendJoinedSkip) object:nil];
        [self performSelector:@selector(sendJoinedSkip) withObject:nil afterDelay:SKIP_JOIN_SECONDS inModes:@[NSRunLoopCommonModes]];
    } else if (action == SkipSendTarget) [self sendJoinedSkip];
    return action != SkipSendRelative;
}

- (void)sendJoinedSkip {
    [self dropWaitingSkip];
    if (!self.mpv || self.stopping || !isfinite(_skipJoin.target)) return;
    [self anticipateSeekTo:_skipJoin.target uncached:NO];
    NSString *target = [NSString stringWithFormat:@"%.3f", _skipJoin.target];
    const char *args[] = { "seek", target.UTF8String, "absolute+keyframes", NULL };
    if (mpv_command_async(self.mpv, 0, args) < 0) [self clearPendingSeek];
}

- (void)seekFinished {
    if (_skipJoin.waiting || (isfinite(self.seekTarget) && !self.seekStarted)) return;
    if (isfinite(self.seekTarget)) self.position = self.seekTarget;
    [self clearPendingSeek];
    [self sendStatusForce:YES];
}

- (BOOL)seekLoading {
    if (self.seekPendingSince <= 0) return NO;
    NSTimeInterval age = NSProcessInfo.processInfo.systemUptime - self.seekPendingSince;
    if (!self.seekStarted && age > 1.5) { [self clearPendingSeek]; return NO; }
    return self.seekUncached || age > 0.2;
}

- (int)addSubtitle:(NSArray<NSString *> *)subtitle reply:(uint64_t)reply {
    const char *args[] = { "sub-add", subtitle[0].UTF8String, "auto", subtitle[1].UTF8String, subtitle[2].length ? subtitle[2].UTF8String : NULL, NULL };
    return mpv_command_async(self.mpv, reply, args);
}

- (void)addNextSubtitle {
    while (!self.addingSubtitle && self.subtitleQueue.count) {
        NSArray<NSString *> *next = self.subtitleQueue.firstObject;
        [self.subtitleQueue removeObjectAtIndex:0];
        self.addingSubtitle = [self addSubtitle:next reply:AddSubtitleCommand] >= 0;
    }
}

- (void)refreshTrackBuffer {
    if (!self.mpv || self.stopping || !self.hasPosition || !isfinite(self.position) || self.position < 0) return;
    [self rearmStartupHold];
    [self anticipateSeekTo:self.position uncached:YES];
    const char *dropArgs[] = { "drop-buffers", NULL };
    mpv_command_async(self.mpv, 0, dropArgs);
    NSString *posStr = [NSString stringWithFormat:@"%.3f", self.position];
    const char *seekArgs[] = { "seek", posStr.UTF8String, "absolute+exact", NULL };
    mpv_command_async(self.mpv, 0, seekArgs);
}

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

- (BOOL)newlySelectedSubtitle:(NSString *)trackId {
    return ![trackId isEqualToString:@"no"] && ![trackId isEqualToString:self.primarySlot] &&
        ![trackId isEqualToString:self.secondarySlot] && ![self isExternalSub:trackId];
}

- (void)syncSubtitles {
    if (!self.mpv || self.stopping || !self.subSlotsKnown) return;
    NSArray<NSString *> *hot = [self hotSubtitles];
    NSString *english = hot[0], *swedish = hot[1];
    NSString *visible = self.visibleSub ?: @"no";
    NSString *wantPrimary = self.primarySlot ?: @"no";
    NSString *wantSecondary = self.secondarySlot ?: @"no";
    if ([visible isEqualToString:@"no"]) {
    } else if ([visible isEqualToString:self.primarySlot] || [visible isEqualToString:self.secondarySlot]) {
    } else if ([visible isEqualToString:swedish]) {
        if ([wantPrimary isEqualToString:@"no"] || [wantPrimary isEqualToString:swedish]) wantPrimary = english;
        wantSecondary = ![swedish isEqualToString:wantPrimary] ? swedish : @"no";
    } else {
        wantPrimary = visible;
        if ([wantSecondary isEqualToString:wantPrimary]) wantSecondary = @"no";
    }
    BOOL refresh = [self newlySelectedSubtitle:wantPrimary] || [self newlySelectedSubtitle:wantSecondary];
    if (![wantPrimary isEqualToString:@"no"] && [self.secondarySlot isEqualToString:wantPrimary])
        [self setSubtitleSlot:"secondary-sid" track:@"no"];
    if (![self.primarySlot isEqualToString:wantPrimary]) [self setSubtitleSlot:"sid" track:wantPrimary];
    if (![self.secondarySlot isEqualToString:wantSecondary]) [self setSubtitleSlot:"secondary-sid" track:wantSecondary];
    [self setSubtitleFlag:"sub-visibility" on:![visible isEqualToString:@"no"] && [visible isEqualToString:self.primarySlot]];
    [self setSubtitleFlag:"secondary-sub-visibility" on:![visible isEqualToString:@"no"] && [visible isEqualToString:self.secondarySlot]];
    [self publishSubtitle];
    if (refresh) {
        [self rearmStartupHold];
        [self anticipateSeekTo:NAN uncached:YES];
        const char *dropArgs[] = { "drop-buffers", NULL };
        mpv_command_async(self.mpv, 0, dropArgs);
        BOOL known = (self.hasPosition || self.position > 0) && isfinite(self.position) && self.position >= 0;
        NSString *target = known ? [NSString stringWithFormat:@"%.3f", self.position] : @"0";
        const char *seekArgs[] = { "seek", target.UTF8String, known ? "absolute+exact" : "relative+exact", NULL };
        mpv_command_async(self.mpv, 0, seekArgs);
    }
}

- (void)selectSubtitle:(NSString *)trackId {
    if (!self.mpv || self.stopping || !trackId.length) return;
    if (!self.subSlotsKnown) {
        self.requestedSub = trackId;
        return;
    }
    if ([trackId isEqualToString:@"auto"] || [trackId isEqualToString:self.visibleSub]) return;
    self.visibleSub = trackId;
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
        self.subResync = NO;
        self.visibleSub = self.primarySlot;
        [self setSubtitleFlag:"sub-visibility" on:![self.visibleSub isEqualToString:@"no"]];
        [self setSubtitleFlag:"secondary-sub-visibility" on:NO];
        [self publishSubtitle];
        return;
    }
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

- (void)setTrackList:(NSArray<NSDictionary *> *)trackList {
    trackList = trackList ?: @[];
    if (_trackList == trackList || [_trackList isEqualToArray:trackList]) return;
    _trackList = [trackList copy];
    self.trackListRevision++;
}

- (NSDictionary *)currentStatusDictionary { return [self statusDictionaryWithTracks:YES]; }

- (NSDictionary *)statusDictionaryWithTracks:(BOOL)withTracks {
    NSMutableDictionary *status = [NSMutableDictionary dictionary];
    status[@"pid"] = @(getpid());
    status[@"volume"] = @(self.volume);
    status[@"mute"] = self.muted ? @YES : @NO;
    status[@"paused"] = self.paused ? @YES : @NO;
    status[@"seekable"] = self.seekable ? @YES : @NO;
    status[@"fullscreen"] = self.mpvFullscreen ? @YES : @NO;
    status[@"fullscreenTransition"] = self.fullscreenTransition ? @YES : @NO;
    status[@"videoCovered"] = self.videoCovered ? @YES : @NO;
    status[@"seekLoading"] = self.seekLoading ? @YES : @NO;
    status[@"seekPending"] = (self.seekPendingSince > 0) ? @YES : @NO;
    if (self.seekPendingSince > 0 && isfinite(self.seekTarget) && self.seekTarget >= 0) {
        status[@"seekTarget"] = @(self.seekTarget);
    }
    if (self.videoAspect > 0 && isfinite(self.videoAspect)) {
        status[@"videoAspect"] = @(self.videoAspect);
        status[@"videoHDR"] = self.videoHDR ? @YES : @NO;
    }
    if (self.remoteContext && self.remoteContext.contextId > 0) {
        status[@"contextId"] = @(self.remoteContext.contextId);
    }
    status[@"buffering"] = (self.buffering || self.fullscreenTransition || self.startupTransition || self.seekLoading) ? @YES : @NO;
    status[@"starting"] = self.startupTransition ? @YES : @NO;
    if (self.bufferPercent >= 0) status[@"bufferPercent"] = @(self.bufferPercent);
    if (self.hasCacheDuration) status[@"cacheSeconds"] = @(self.cacheDuration);
    status[@"cacheEof"] = @(self.cacheAtEOF);
    if (isfinite(self.subScale) && self.subScale > 0) status[@"subScale"] = @(self.subScale);
    if (isfinite(self.subBrightness) && self.subBrightness > 0) status[@"subBrightness"] = @(self.subBrightness);
    if (isfinite(self.subPos) && self.subPos >= 20 && self.subPos <= 100) status[@"subPos"] = @(self.subPos);
    status[@"subYellow"] = self.subYellow ? @YES : @NO;
    status[@"subBackground"] = self.subBackground ? @YES : @NO;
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

- (NSTimeInterval)statusThrottleInterval {
    return self.paused ? 0.2 : 0.5;
}

- (void)sendStatusForce:(BOOL)force {
    if (!self.hosted || self.rpcFd < 0) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (!force && (now - self.lastStatusSentAt) < [self statusThrottleInterval]) {
        self.statusPending = YES;
        return;
    }
    self.lastStatusSentAt = now;
    self.statusPending = NO;
    BOOL tracksChanged = self.trackListRevision != self.sentTrackListRevision;
    self.sentTrackListRevision = self.trackListRevision;
    BOOL chaptersChanged = self.chapterListRevision != self.sentChapterListRevision;
    self.sentChapterListRevision = self.chapterListRevision;
    NSMutableDictionary *status = [[self statusDictionaryWithTracks:tracksChanged] mutableCopy];
    if (chaptersChanged) status[@"chapters"] = self.chapterList ?: @[];
    [self sendNotification:@"status" params:status];
}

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
        [chapters addObject:@{ @"title": BoundedText(title, 160), @"time": @(time) }];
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
                details[[NSString stringWithUTF8String:k]] = v->u.flag ? @YES : @NO; // A boxed comparison would reach Lumex as a number.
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
        if (title.length) entry[@"title"] = BoundedText(title, 160);
        if (lang.length) entry[@"lang"] = BoundedText(lang, 32);
        if (codec.length) entry[@"codec"] = BoundedText(codec, 48);
        if (channels.length) entry[@"channels"] = BoundedText(channels, 32);
        [tracks addObject:entry];
    }
    return tracks;
}

- (void)completeStats {
    self.lastStats = self.collectingStats;
    self.collectingStats = nil;
    if (self.statsRequestId) {
        [self sendRpcResult:self.statsRequestId result:self.lastStats ?: @{}];
        self.statsRequestId = nil;
    }
}

- (void)parseVoPassesNode:(const mpv_node *)node into:(NSMutableDictionary *)target {
    if (!node || node->format != MPV_FORMAT_NODE_MAP || !node->u.list) return;
    const mpv_node *listNode = NULL;
    for (int i = 0; i < node->u.list->num; i++) {
        const char *k = node->u.list->keys[i];
        if (!k) continue;
        if (!strcmp(k, "fresh") && node->u.list->values[i].format == MPV_FORMAT_NODE_ARRAY) {
            listNode = &node->u.list->values[i];
            break;
        }
        if (!strcmp(k, "frame") && node->u.list->values[i].format == MPV_FORMAT_NODE_ARRAY) {
            listNode = &node->u.list->values[i];
        }
    }
    if (!listNode || !listNode->u.list || listNode->u.list->num <= 0) return;
    double totalNs = 0;
    NSMutableArray<NSDictionary *> *passes = [NSMutableArray array];
    for (int i = 0; i < listNode->u.list->num; i++) {
        const mpv_node *pass = &listNode->u.list->values[i];
        if (pass->format != MPV_FORMAT_NODE_MAP || !pass->u.list) continue;
        NSString *desc = nil;
        double avgNs = -1, lastNs = -1;
        for (int j = 0; j < pass->u.list->num; j++) {
            const char *k = pass->u.list->keys[j];
            const mpv_node *v = &pass->u.list->values[j];
            if (!k) continue;
            if (!strcmp(k, "desc") && v->format == MPV_FORMAT_STRING && v->u.string)
                desc = [NSString stringWithUTF8String:v->u.string];
            else if (!strcmp(k, "avg") && v->format == MPV_FORMAT_INT64)
                avgNs = (double)v->u.int64;
            else if (!strcmp(k, "last") && v->format == MPV_FORMAT_INT64)
                lastNs = (double)v->u.int64;
        }
        double ns = avgNs >= 0 ? avgNs : lastNs;
        if (ns < 0) continue;
        totalNs += ns;
        if (desc.length) [passes addObject:@{ @"desc": desc, @"ns": @(ns) }];
    }
    target[@"vo-passes-avg-ms"] = @(round(totalNs / 1e4) / 100.0);
    [passes sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        return [b[@"ns"] compare:a[@"ns"]];
    }];
    NSMutableArray<NSString *> *parts = [NSMutableArray array];
    NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:
        @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 _.:()-+%,"];
    for (NSUInteger i = 0; i < MIN((NSUInteger)6, passes.count); i++) {
        NSString *raw = passes[i][@"desc"];
        NSString *clean = [[raw componentsSeparatedByCharactersInSet:allowed.invertedSet] componentsJoinedByString:@""];
        if (clean.length > 28) clean = [clean substringToIndex:28];
        if (!clean.length) continue;
        double ms = [passes[i][@"ns"] doubleValue] / 1e6;
        [parts addObject:[NSString stringWithFormat:@"%@:%.2fms", clean, ms]];
    }
    if (parts.count) {
        NSString *summary = [parts componentsJoinedByString:@", "];
        if (summary.length > 240) summary = [summary substringToIndex:240];
        target[@"vo-passes-summary"] = summary;
    }
}

- (void)receiveStat:(mpv_event *)event {
    if (!self.statsPending) return;
    mpv_event_property *p = event->data;
    if (self.collectingStats && event->error >= 0 && p && p->data && p->name) {
        NSString *key = [NSString stringWithUTF8String:p->name];
        if (p->format == MPV_FORMAT_STRING) {
            const char *value = *(char **)p->data;
            if (value && *value) self.collectingStats[key] = [NSString stringWithUTF8String:value];
        } else if (p->format == MPV_FORMAT_DOUBLE) {
            double value = *(double *)p->data;
            if (isfinite(value)) self.collectingStats[key] = @(value);
        } else if (p->format == MPV_FORMAT_NODE && [key isEqualToString:@"vo-passes"]) {
            [self parseVoPassesNode:(const mpv_node *)p->data into:self.collectingStats];
        }
    }
    self.statsPending--;
    if (!self.statsPending) [self completeStats];
}

- (void)requestStats {
    if (self.statsPending) return;
    if (!self.mpv || self.stopping) { [self completeStats]; return; }
    self.collectingStats = [NSMutableDictionary dictionary];
    NSArray<NSString *> *strProps = @[
        @"video-format", @"video-params/pixelformat", @"hwdec-current",
        @"video-params/gamma", @"video-params/primaries",
        @"video-target-params/primaries", @"video-target-params/gamma",
        @"tone-mapping", @"audio-codec-name", @"audio-params/hr-channels",
        @"current-tracks/audio/lang", @"audio-out-params/hr-channels",
        @"paused-for-cache",
    ];
    for (NSString *prop in strProps) {
        if (mpv_get_property_async(self.mpv, StatsReply, prop.UTF8String, MPV_FORMAT_STRING) >= 0)
            self.statsPending++;
    }
    NSArray<NSString *> *numProps = @[
        @"video-params/w", @"video-params/h", @"osd-width", @"osd-height", @"container-fps", @"video-bitrate",
        @"current-tracks/video/dolby-vision-profile", @"video-params/max-cll",
        @"video-params/max-fall", @"video-params/sig-peak",
        @"video-target-params/max-luma", @"video-target-params/sig-peak",
        @"audio-params/samplerate", @"audio-bitrate", @"demuxer-cache-duration",
        @"demuxer-cache-state/total-bytes", @"demuxer-cache-state/raw-input-rate",
        @"frame-drop-count", @"decoder-frame-drop-count", @"avsync", @"display-fps",
        @"sub-hdr-peak", @"image-subs-hdr-peak",
    ];
    for (NSString *prop in numProps) {
        if (mpv_get_property_async(self.mpv, StatsReply, prop.UTF8String, MPV_FORMAT_DOUBLE) >= 0)
            self.statsPending++;
    }
    if (mpv_get_property_async(self.mpv, StatsReply, "vo-passes", MPV_FORMAT_NODE) >= 0)
        self.statsPending++;
    if (!self.statsPending) [self completeStats];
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
                [self finish];
                return;
            }
        } else if (n == 0) {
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

    if ([method isEqualToString:@"setSurfaceGeometry"]) {
        if (![params[@"width"] isKindOfClass:NSNumber.class] ||
            ![params[@"height"] isKindOfClass:NSNumber.class] ||
            ![params[@"scale"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid surface geometry"];
            return;
        }
        double w = [params[@"width"] doubleValue];
        double h = [params[@"height"] doubleValue];
        double s = [params[@"scale"] doubleValue];
        if (!isfinite(w) || !isfinite(h) || !isfinite(s) || w < 1 || w > 16384 || h < 1 || h > 16384 || s < 0.5 || s > 4.0) {
            [self sendRpcError:requestId code:-32602 message:@"Out-of-range surface geometry"];
            return;
        }
        double sx = [params[@"screenX"] isKindOfClass:NSNumber.class] ? [params[@"screenX"] doubleValue] : self.targetScreenX;
        double sy = [params[@"screenY"] isKindOfClass:NSNumber.class] ? [params[@"screenY"] doubleValue] : self.targetScreenY;
        if (!isfinite(sx) || fabs(sx) > 65536) sx = 0;
        if (!isfinite(sy) || fabs(sy) > 65536) sy = 0;

        BOOL wasFs = self.mpvFullscreen;
        BOOL hasFs = [params[@"fullscreen"] isKindOfClass:NSNumber.class];
        BOOL nextFs = hasFs ? [params[@"fullscreen"] boolValue] : wasFs;
        BOOL sizeChanged = fabs(w - self.targetWidth) >= 0.5 || fabs(h - self.targetHeight) >= 0.5 || fabs(s - self.targetScale) >= 0.01;
        BOOL fsChanged = hasFs && (nextFs != wasFs);

        self.targetWidth = w;
        self.targetHeight = h;
        self.targetScale = s;
        self.targetScreenX = sx;
        self.targetScreenY = sy;
        self.hasSurfaceGeometry = YES;
        double headroom = [params[@"headroom"] isKindOfClass:NSNumber.class] ? [params[@"headroom"] doubleValue] : 0;
        self.displayHeadroom = isfinite(headroom) && headroom >= 1 && headroom <= 100 ? headroom : 0;
        [self applyTargetPeak];

        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        if (sizeChanged) {
            self.lastResizeAt = now;
            if (self.startupTransition || self.fsExitAwaitingRender) [self cancelRenderSync:@"resize"];
            if (self.fsExitAwaitingRender) {
                self.fsExitSawResize = YES;
                self.fsExitLastResizeAt = now;
            }
        }
        if (fsChanged) {
            self.mpvFullscreen = nextFs;
            self.fullscreenChangedAt = now;
            if (self.startupTransition) {
                self.startupLeftFullscreen = !nextFs;
                [self cancelRenderSync:@"fs"];
            }
            if (wasFs && !nextFs) {
                if (self.startupTransition) {
                    self.fullscreenTransition = NO;
                    self.lastResizeAt = now;
                } else {
                    self.fullscreenTransition = YES;
                    if (!self.paused) {
                        self.resumeAfterFsTransition = YES;
                        int pauseFlag = 1;
                        mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &pauseFlag);
                    }
                    [self cancelRenderSync];
                    self.renderSyncCancels = 0;
                    self.renderSyncCancelReason = nil;
                    self.renderSyncSteps = nil;
                    self.fsExitAwaitingRender = YES;
                    self.fsExitSawResize = sizeChanged;
                    self.fsExitStartedAt = now;
                    self.fsExitLastResizeAt = now;
                }
            } else {
                if (self.fsExitAwaitingRender) [self finishFullscreenExit];
                self.fullscreenTransition = NO;
            }
        }

        [self applySurfaceGeometry];
        [self updateTickRate];
        if (fsChanged) [self sendStatusForce:YES];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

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
        self.settingsPending = YES;
        self.hasPosition = NO;
        self.hasDuration = NO;
        self.position = start;
        self.duration = 0;
        NSString *startStr = start > 0 ? [NSString stringWithFormat:@"%g", start] : @"none";
        setStringPropertyAsync(self.mpv, "options/start", startStr.UTF8String);
        setStringPropertyAsync(self.mpv, "options/force-media-title", title.UTF8String);
        NSString *audioLanguage = [params[@"audioLanguage"] isKindOfClass:NSString.class] ? params[@"audioLanguage"] : nil;
        if (!audioLanguage || [audioLanguage rangeOfString:@"^[a-z]{2,3}$" options:NSRegularExpressionSearch].location == NSNotFound) {
            audioLanguage = @"en";
        }
        self.originalLanguage = audioLanguage;
        setStringPropertyAsync(self.mpv, "options/alang", audioLanguage.UTF8String);
        setStringPropertyAsync(self.mpv, "options/aid", initialTrack(params[@"aid"]).UTF8String);
        setStringPropertyAsync(self.mpv, "options/secondary-sid", "no");
        setStringPropertyAsync(self.mpv, "options/sid", initialTrack(params[@"sid"]).UTF8String);
        int subVisible = 1, secondaryVisible = 0;
        mpv_set_property_async(self.mpv, 0, "options/sub-visibility", MPV_FORMAT_FLAG, &subVisible);
        mpv_set_property_async(self.mpv, 0, "options/secondary-sub-visibility", MPV_FORMAT_FLAG, &secondaryVisible);
        self.videoCovered = YES;
        BOOL isLoopbackHls = [url hasPrefix:@"http://127.0.0.1:"] && [url containsString:@"/hls/master.m3u8"];
        setStringPropertyAsync(self.mpv, "options/access-references", isLoopbackHls ? "yes" : "no");
        setStringPropertyAsync(self.mpv, "options/load-unsafe-playlists", isLoopbackHls ? "yes" : "no");
        int flag = 1;
        mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &flag);
        const char *loadArgs[] = { "loadfile", url.UTF8String, "replace", NULL };
        int loadRes = mpv_command_async(self.mpv, LoadCommand, loadArgs);
        if (loadRes < 0) {
            [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(loadRes)]];
            return;
        }
        self.pendingLoads++;
        [self.subtitleQueue removeAllObjects];
        self.converted = isLoopbackHls;
        self.conversionFailed = NO;
        if (self.surfaceExported) {
            [self applySurfaceGeometry];
            [self emitSurfaceReady];
        }
        [self sendStatusForce:YES];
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
        if (self.startupTransition) {
            [self sendRpcResult:requestId result:@{ @"ok": @YES }];
            return;
        }
        const char *args[] = { "cycle", "pause", NULL };
        int res = mpv_command_async(self.mpv, 0, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"seek"] || [method isEqualToString:@"seekKeyframes"]) {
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
        [self dropWaitingSkip];
        [self anticipateSeekTo:target uncached:NO];
        const char *mode = [method isEqualToString:@"seekKeyframes"] ? "absolute+keyframes" : "absolute";
        const char *args[] = { "seek", posStr.UTF8String, mode, NULL };
        int res = mpv_command_async(self.mpv, 0, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else {
            [self sendStatusForce:YES];
            [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        }
        return;
    }

    if ([method isEqualToString:@"seekRelative"]) {
        if (![params[@"deltaSec"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid deltaSec"];
            return;
        }
        double delta = [params[@"deltaSec"] doubleValue];
        if (!isfinite(delta) || fabs(delta) > 36000) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid deltaSec"];
            return;
        }
        if (![self joinSkip:delta]) {
            NSString *deltaStr = [NSString stringWithFormat:@"%g", delta];
            const char *args[] = { "seek", deltaStr.UTF8String, "relative", NULL };
            int res = mpv_command_async(self.mpv, 0, args);
            if (res < 0) {
                [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
                return;
            }
        }
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setVolume"]) {
        if (![params[@"volume"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid volume"];
            return;
        }
        double vol = [params[@"volume"] doubleValue];
        if (!isfinite(vol) || vol < 0 || vol > 100) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid volume"];
            return;
        }
        NSString *valStr = [NSString stringWithFormat:@"%.2f", vol];
        const char *args[] = { "set", "volume", valStr.UTF8String, NULL };
        int res = mpv_command_async(self.mpv, 0, args);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"addVolume"]) {
        if (![params[@"delta"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid delta"];
            return;
        }
        double delta = [params[@"delta"] doubleValue];
        if (!isfinite(delta) || fabs(delta) > 100) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid delta"];
            return;
        }
        NSString *valStr = [NSString stringWithFormat:@"%g", delta];
        const char *args[] = { "add", "volume", valStr.UTF8String, NULL };
        int res = mpv_command_async(self.mpv, 0, args);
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

    if ([method isEqualToString:@"keypress"]) {
        NSString *key = [params[@"key"] isKindOfClass:NSString.class] ? params[@"key"] : nil;
        if (!key.length || key.length > 32) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid key"];
            return;
        }
        if (key.length == 1 && [key characterAtIndex:0] >= '1' && [key characterAtIndex:0] <= '8') {
            [self sendRpcResult:requestId result:@{ @"ok": @YES }];
            return;
        }
        const char *args[] = { "keypress", key.UTF8String, NULL };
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
        NSArray<NSString *> *subtitle = @[url, title, lang ?: @""];
        int res = 0;
        if ([url hasSuffix:@".mks"]) {
            if (!self.subtitleQueue) self.subtitleQueue = [NSMutableArray array];
            if (self.subtitleQueue.count < 128) [self.subtitleQueue addObject:subtitle];
            [self addNextSubtitle];
        } else res = [self addSubtitle:subtitle reply:0];
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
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

    if ([method isEqualToString:@"setSubtitleAppearance"]) {
        id yellow = params[@"yellow"];
        id background = params[@"background"];
        if ((![yellow isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)yellow) != CFBooleanGetTypeID()) ||
            (![background isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)background) != CFBooleanGetTypeID())) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid subtitle appearance"];
            return;
        }
        [self setSubtitleYellow:[yellow boolValue] background:[background boolValue]];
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

    if ([method isEqualToString:@"setSubPos"]) {
        if (![params[@"position"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid position"];
            return;
        }
        double position = [params[@"position"] doubleValue];
        if (!isfinite(position) || position < 20 || position > 100) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid position"];
            return;
        }
        NSString *valStr = [NSString stringWithFormat:@"%.0f", position];
        const char *args[] = { "set", "sub-pos", valStr.UTF8String, NULL };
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
        const char *textArgs[] = { "set", "sub-hdr-peak", valStr.UTF8String, NULL };
        const char *imgArgs[] = { "set", "image-subs-hdr-peak", valStr.UTF8String, NULL };
        int res = mpv_command_async(self.mpv, 0, textArgs);
        if (res >= 0) res = mpv_command_async(self.mpv, 0, imgArgs);
        if (res < 0) [self sendRpcError:requestId code:-32000 message:[NSString stringWithUTF8String:mpv_error_string(res)]];
        else [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"getStats"]) {
        if (self.statsRequestId) {
            [self sendRpcError:requestId code:-32000 message:@"Stats request already pending"];
            return;
        }
        self.statsRequestId = requestId;
        [self requestStats];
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

    if ([method isEqualToString:@"quit"]) {
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        dispatch_async(dispatch_get_main_queue(), ^{ [self finish]; });
        return;
    }

    [self sendRpcError:requestId code:-32601 message:@"Method not found"];
}

- (void)playbackFailed:(NSString *)message {
    fprintf(stderr, "Native playback failed: %s\n", message.UTF8String);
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
}

- (void)showRenderWarmup {
    if (self.renderWarmup != 0 || !self.mpv) return;
    self.renderWarmup = 1;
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

- (void)reportTrace:(NSString *)text {
    fprintf(stderr, "[lumex] %s\n", text.UTF8String);
    if (self.hosted) [self sendNotification:@"event" params:@{ @"type": @"trace", @"detail": text }];
}

- (void)reportHold:(NSString *)text {
    [self reportTrace:[@"player hold: " stringByAppendingString:text]];
}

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

- (void)advanceStartupHold {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    NSTimeInterval sinceLoaded = now - self.startupLoadedAt;
    if (!self.videoReady || !self.holdFrameReady) {
        if (!self.videoReady && sinceLoaded >= 30) {
            [self sendNotification:@"event" params:@{ @"type": @"end-file", @"reason": @"error",
                @"error": @"Timed out waiting for the initial playback buffer" }];
            [self finish];
            return;
        }
        if (self.videoReady && now - self.holdStartedAt >= STARTUP_HOLD_MAX_SECONDS) [self endStartupHold:@"timeout"];
        return;
    }
    BOOL sizeSettled = !self.fullscreenTransition &&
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

// MoltenVK sets the layer's HDR flag on mpv's render thread, where macOS can miss it and keep the screen near
// SDR brightness until the swapchain is rebuilt. Commit it again from the main thread. The flag may already
// read as on, so switch it off first; keep both flushes, as only this sequence is tested.
- (void)commitDynamicRange {
    CAMetalLayer *layer = self.metalLayer;
    if (!layer) return;
    layer.wantsExtendedDynamicRangeContent = !self.videoHDR;
    [CATransaction flush];
    layer.wantsExtendedDynamicRangeContent = self.videoHDR;
    [CATransaction flush];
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
    [self commitDynamicRange];
    self.startupTransition = NO;
    self.startupLoadedAt = 0;
    self.videoCovered = NO;
    int unpauseFlag = 0;
    if (self.mpv) mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &unpauseFlag);
    if (self.mpv) self.paused = NO;
    [self reportHold:text];
    [self sendStatusForce:YES];
}

- (void)completeRenderWarmup {
    if (self.renderWarmup == 1 && self.mpv) {
        const char *clear[] = { "osd-overlay", WarmupOverlayId, "none", "", NULL };
        mpv_command_async(self.mpv, 0, clear);
    }
    self.renderWarmup = 2;
}

- (void)setSubtitleYellow:(BOOL)yellow background:(BOOL)background {
    self.subYellow = yellow;
    self.subBackground = background;
    [self command:@[@"set", @"sub-color", yellow ? @"#FFE680" : @"#FFFFFF"]];
    [self command:@[@"set", @"sub-border-style", background ? @"background-box" : @"outline-and-shadow"]];
    [self command:@[@"set", @"sub-back-color", background ? @"#8C000000" : @"#E6000000"]];
    [self command:@[@"set", @"sub-outline-size", background ? @"5" : @"0.05"]];
    [self sendStatusForce:NO];
}

- (void)command:(NSArray<NSString *> *)arguments {
    if (!self.mpv || self.stopping) return;
    if (arguments.count >= 2 && [arguments[0] isEqualToString:@"seek"]) {
        BOOL relative = arguments.count < 3 || [arguments[2] hasPrefix:@"relative"];
        double value = arguments[1].doubleValue;
        if (relative) {
            if ([self joinSkip:value]) return;
        } else {
            [self dropWaitingSkip];
            [self anticipateSeekTo:value uncached:NO];
        }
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

// mpv cannot see the screen's limits on macOS, and macOS clips everything above the headroom to flat white.
// Tone map HDR movies to what the screen can show now. SDR stays on auto.
- (void)applyTargetPeak {
    if (!self.mpv || self.stopping) return;
    // CoreGraphics places SDR white at 203 nits in a PQ color space.
    int peak = self.videoHDR && self.displayHeadroom >= 1 ? (int)lround(MIN(10000, 203 * self.displayHeadroom)) : 0;
    if (peak == self.targetPeak) return;
    self.targetPeak = peak;
    NSString *value = peak ? [NSString stringWithFormat:@"%d", peak] : @"auto";
    setStringPropertyAsync(self.mpv, "options/target-peak", value.UTF8String);
    [self reportTrace:[NSString stringWithFormat:@"player hdr: target-peak=%@ headroom=%.2f", value, self.displayHeadroom]];
}

- (void)updateVideoParams:(const mpv_node *)node {
    if (!self.hosted || !node || node->format != MPV_FORMAT_NODE_MAP || !node->u.list) return;
    int64_t dw = 0, dh = 0, rotate = 0;
    BOOL hdr = NO;
    for (int i = 0; i < node->u.list->num; i++) {
        const char *key = node->u.list->keys[i];
        const mpv_node *value = &node->u.list->values[i];
        if (value->format == MPV_FORMAT_STRING && value->u.string && strcmp(key, "gamma") == 0)
            hdr = strcmp(value->u.string, "pq") == 0 || strcmp(value->u.string, "hlg") == 0;
        if (value->format != MPV_FORMAT_INT64) continue;
        if (strcmp(key, "dw") == 0) dw = value->u.int64;
        else if (strcmp(key, "dh") == 0) dh = value->u.int64;
        else if (strcmp(key, "rotate") == 0) rotate = value->u.int64;
    }
    if (dw <= 0 || dh <= 0) return;
    CGFloat aspect = rotate % 180 == 90 ? (CGFloat)dh / dw : (CGFloat)dw / dh;
    if (fabs(aspect - self.videoAspect) < 0.001 && hdr == self.videoHDR) return;
    self.videoAspect = aspect;
    self.videoHDR = hdr;
    [self applyTargetPeak];
    [self sendStatusForce:YES];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSArray *args = NSProcessInfo.processInfo.arguments;
    for (NSUInteger i = 1; i < args.count; i++) {
        if ([args[i] isEqual:@"--snapshot"] && i+1 < args.count) self.snapshotPath = args[++i];
        else if ([args[i] isEqual:@"--ipc-socket"] && i+1 < args.count) self.ipcSocketPath = args[++i];
        else if ([args[i] isEqual:@"--resources"] && i+1 < args.count) self.resourcesPath = args[++i];
    }
    if (![self connectRpcSocket:self.ipcSocketPath]) {
        exitStatus = 1;
        [NSApp terminate:nil];
        return;
    }
    self.hosted = YES;
    signal(SIGTERM, SIG_IGN);
    __weak typeof(self) weakSelf = self;
    self.termSignalSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.termSignalSource, ^{ [weakSelf finish]; });
    dispatch_resume(self.termSignalSource);

    self.mpv = mpv_create();
    if (!self.mpv) { fprintf(stderr, "Could not create libmpv\n"); exit(1); }
    check(mpv_set_option_string(self.mpv, "config", "no"), "disable user config");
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
    // Pure headless worker: never appear in Dock, Cmd+Tab, or menu bar.
    check(mpv_set_option_string(self.mpv, "macos-app-activation-policy", "prohibited"), "prohibit worker activation");
    // Render continuously into the exported CAContext even though mpv's offscreen window is ordered out.
    check(mpv_set_option_string(self.mpv, "force-render", "yes"), "enable headless force-render");
    // If no active display is awake (e.g. display asleep), CVDisplayLink fails and mpv's default
    // callback render timer would wait forever in swapBuffer. Fall back to system timer in that case.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    CVDisplayLinkRef probeLink = NULL;
    if (CVDisplayLinkCreateWithActiveCGDisplays(&probeLink) == kCVReturnSuccess && probeLink != NULL) {
        CVDisplayLinkRelease(probeLink);
    } else {
        check(mpv_set_option_string(self.mpv, "macos-render-timer", "system"), "fallback render timer");
    }
#pragma clang diagnostic pop
    check(mpv_set_option_string(self.mpv, "native-fs", "no"), "disable native fullscreen");
    check(mpv_set_option_string(self.mpv, "window-dragging", "no"), "disable body window dragging");
    check(mpv_set_option_string(self.mpv, "keepaspect-window", "no"), "allow free window aspect");
    check(mpv_set_option_string(self.mpv, "cursor-autohide", "no"), "disable worker cursor autohide");
    check(mpv_set_option_string(self.mpv, "input-vo-keyboard", "no"), "disable worker keyboard input");
    check(mpv_set_option_string(self.mpv, "title", " "), "blank window title");
    check(mpv_set_option_string(self.mpv, "hwdec", "auto-safe"), "hardware decoder");
    check(mpv_set_option_string(self.mpv, "cscale", "bilinear"), "chroma scaler");
    const char *highQuality = getenv("LUMEX_HIGH_QUALITY_VIDEO");
    if (highQuality && strcmp(highQuality, "1") == 0) applyVideoQuality(self.mpv, YES, YES);

    const char *savedVolume = getenv("GW_PLAYBACK_VOLUME");
    const char *volume = savedVolume ?: "15";
    self.volume = strtod(volume, NULL);
    check(mpv_set_option_string(self.mpv, "volume", volume), "volume");
    check(mpv_set_option_string(self.mpv, "volume-max", "100"), "cap volume at the slider range");
    NSString *resources = self.resourcesPath ?: NSBundle.mainBundle.resourcePath;
    static const char *const subtitleStyle[][2] = {
        {"sub-font", "Lumex Subtitles"}, {"sub-font-size", "30.19"}, {"sub-line-spacing", "12"},
        {"sub-margin-x", "83"}, {"sub-margin-y", "68"}, {"sub-outline-size", "0.05"},
        {"sub-outline-color", "#00000000"}, {"sub-blur", "1"}, {"sub-shadow-offset", "0.4"},
        {"sub-back-color", "#E6000000"},
    };
    for (size_t i = 0; i < sizeof(subtitleStyle) / sizeof(subtitleStyle[0]); i++) {
        check(mpv_set_option_string(self.mpv, subtitleStyle[i][0], subtitleStyle[i][1]), "subtitle style");
    }
    if (resources.length) {
        NSString *fonts = [resources stringByAppendingPathComponent:@"fonts"];
        check(mpv_set_option_string(self.mpv, "sub-fonts-dir", fonts.UTF8String), "bundled subtitle fonts");
    }
    disableScriptOption(self.mpv, "osc", "disable native OSC");
    check(mpv_set_option_string(self.mpv, "secondary-sub-pos", "100"), "secondary subtitle position");
    check(mpv_set_option_string(self.mpv, "secondary-sub-ass-override", "scale"), "secondary subtitle style");
    check(mpv_set_option_string(self.mpv, "osd-bar", "no"), "disable native bars");
    check(mpv_set_option_string(self.mpv, "video-osd", "yes"), "enable video OSD");
    check(mpv_set_option_string(self.mpv, "input-default-bindings", "yes"), "keyboard bindings");

    char forwardBytes[24], backBytes[24], readaheadSecs[24];
    snprintf(forwardBytes, sizeof forwardBytes, "%ldMiB", bufferSetting("LUMEX_BUFFER_FORWARD_MIB", 192, 1024));
    snprintf(backBytes, sizeof backBytes, "%ldMiB", bufferSetting("LUMEX_BUFFER_BACK_MIB", 96, 1024));
    snprintf(readaheadSecs, sizeof readaheadSecs, "%ld", bufferSetting("LUMEX_BUFFER_READAHEAD_SECS", 30, 120));
    check(mpv_set_option_string(self.mpv, "demuxer-max-bytes", forwardBytes), "demuxer forward buffer");
    check(mpv_set_option_string(self.mpv, "demuxer-max-back-bytes", backBytes), "demuxer back buffer");
    check(mpv_set_option_string(self.mpv, "demuxer-donate-buffer", "no"), "keep buffer limits separate");
    check(mpv_set_option_string(self.mpv, "demuxer-readahead-secs", readaheadSecs), "demuxer readahead");
    check(mpv_set_option_string(self.mpv, "cache", "yes"), "enable buffering for local and remote media");
    check(mpv_set_option_string(self.mpv, "cache-secs", readaheadSecs), "cache readahead");
    check(mpv_set_option_string(self.mpv, "cache-on-disk", "no"), "keep the demuxer buffer in memory");
    check(mpv_set_option_string(self.mpv, "pause", "yes"), "hold initial load");
    check(mpv_set_option_string(self.mpv, "demuxer-mkv-subtitle-preroll", "yes"), "subtitle preroll");
    check(mpv_set_option_string(self.mpv, "demuxer-mkv-subtitle-preroll-secs", "4"), "subtitle preroll secs");
    check(mpv_set_option_string(self.mpv, "demuxer-mkv-subtitle-preroll-secs-index", "4"), "subtitle preroll secs index");
    check(mpv_set_option_string(self.mpv, "idle", "yes"), "reuse core");
    check(mpv_set_option_string(self.mpv, "keep-open", "no"), "report EOF");
    check(mpv_initialize(self.mpv), "initialize libmpv");
    mpv_request_log_messages(self.mpv, "warn");

    check(mpv_observe_property(self.mpv, 19, "demuxer-cache-state", MPV_FORMAT_NODE), "observe cache EOF");
    check(mpv_observe_property(self.mpv, 1, "playback-time", MPV_FORMAT_DOUBLE), "observe time");
    check(mpv_observe_property(self.mpv, 3, "video-out-params", MPV_FORMAT_NODE), "observe video");
    check(mpv_observe_property(self.mpv, 4, "pause", MPV_FORMAT_FLAG), "observe pause");
    check(mpv_observe_property(self.mpv, 6, "duration", MPV_FORMAT_DOUBLE), "observe duration");
    check(mpv_observe_property(self.mpv, 7, "aid", MPV_FORMAT_STRING), "observe audio track");
    check(mpv_observe_property(self.mpv, 9, "volume", MPV_FORMAT_DOUBLE), "observe volume");
    check(mpv_observe_property(self.mpv, 10, "mute", MPV_FORMAT_FLAG), "observe mute");
    check(mpv_observe_property(self.mpv, 11, "seekable", MPV_FORMAT_FLAG), "observe seekable");
    check(mpv_observe_property(self.mpv, 12, "media-title", MPV_FORMAT_STRING), "observe media title");
    check(mpv_observe_property(self.mpv, 13, "sub-scale", MPV_FORMAT_DOUBLE), "observe sub scale");
    check(mpv_observe_property(self.mpv, 8, "sub-pos", MPV_FORMAT_DOUBLE), "observe sub position");
    check(mpv_observe_property(self.mpv, 14, "track-list", MPV_FORMAT_NODE), "observe track list");
    check(mpv_observe_property(self.mpv, 34, "chapter-list", MPV_FORMAT_NODE), "observe chapters");
    check(mpv_observe_property(self.mpv, 15, "paused-for-cache", MPV_FORMAT_FLAG), "observe buffering");
    check(mpv_observe_property(self.mpv, 16, "cache-buffering-state", MPV_FORMAT_INT64), "observe buffer percent");
    check(mpv_observe_property(self.mpv, 17, "user-data/lumex-sub-brightness", MPV_FORMAT_DOUBLE), "observe sub brightness");
    check(mpv_observe_property(self.mpv, 18, "demuxer-cache-duration", MPV_FORMAT_DOUBLE), "observe cache duration");
    check(mpv_observe_property(self.mpv, 30, "osd-dimensions", MPV_FORMAT_NODE), "observe render size");
    check(mpv_observe_property(self.mpv, 31, "frame-drop-count", MPV_FORMAT_INT64), "observe dropped frames");
    check(mpv_observe_property(self.mpv, 32, "decoder-frame-drop-count", MPV_FORMAT_INT64), "observe decoder drops");
    check(mpv_observe_property(self.mpv, 33, "vo-delayed-frame-count", MPV_FORMAT_INT64), "observe late frames");

    mpv_set_wakeup_callback(self.mpv, mpvWakeup, (__bridge void *)self);
    [self updateTickRate];
    [self sendNotification:@"ready" params:@{ @"pid": @(getpid()) }];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender { return NO; }

- (void)mpvDidWakeUp {
    if (atomic_exchange(&_drainQueued, true)) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        atomic_store(&self->_drainQueued, false);
        [self pump];
        [self afterPump];
    });
}

- (BOOL)needsFastTick {
    if (!self.surfaceExported || self.fsExitAwaitingRender || self.snapshotPath.length) return YES;
    if (self.hosted && self.startupTransition) return YES;
    return NO;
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
}

- (void)pump {
    if (self.stopping) return;
    if (self.statusPending && NSProcessInfo.processInfo.systemUptime - self.lastStatusSentAt >= [self statusThrottleInterval]) [self sendStatusForce:YES];
    for (;;) {
        mpv_event *event = mpv_wait_event(self.mpv, 0);
        if (event->event_id == MPV_EVENT_NONE) break;
        if (event->event_id == MPV_EVENT_LOG_MESSAGE) {
            mpv_event_log_message *log = event->data;
            fprintf(stderr, "[%s] %s", log->prefix, log->text);
        }
        if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY && event->reply_userdata == StatsReply) {
            [self receiveStat:event];
            continue;
        }
        if (event->event_id == MPV_EVENT_COMMAND_REPLY && event->reply_userdata == LoadCommand) {
            if (self.pendingLoads > 0) self.pendingLoads--;
            continue;
        }
        if (event->event_id == MPV_EVENT_COMMAND_REPLY && event->reply_userdata == AddSubtitleCommand) {
            self.addingSubtitle = NO;
            [self addNextSubtitle];
            continue;
        }
        BOOL staleFile = self.pendingLoads > 0 || self.conversionFailed;
        if (event->event_id == MPV_EVENT_START_FILE && staleFile) continue;
        if (event->event_id == MPV_EVENT_START_FILE || event->event_id == MPV_EVENT_END_FILE) {
            self.lastStats = nil;
            self.collectingStats = nil;
        }
        if (self.hosted && event->event_id == MPV_EVENT_START_FILE) {
            [self dropWaitingSkip];
            [self clearPendingSeek];
            self.cachedRanges = @[];
            self.hasPosition = NO;
            self.hasDuration = NO;
            self.hasCacheDuration = NO;
            self.cacheDuration = 0;
            self.cacheAtEOF = NO;
            self.videoReady = NO;
            self.videoParamsPending = NO;
            [self completeRenderWarmup];
            self.renderWarmup = 0;
            int startupPause = 1;
            mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &startupPause);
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
            self.subSlotsKnown = NO;
            self.subSlotReads = 0;
            self.subResync = NO;
            self.requestedSub = nil;
            self.visibleSub = @"no";
            [self sendNotification:@"event" params:@{ @"type": @"start-file" }];
            [self sendStatusForce:YES];
        }
        if (self.hosted && event->event_id == MPV_EVENT_FILE_LOADED) {
            NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
            if (!self.startupTransition) self.holdStartedAt = now;
            self.startupTransition = YES;
            self.startupLoadedAt = now;
            if (self.fullscreenChangedAt <= 0) self.fullscreenChangedAt = now;
            int pauseFlag = 1;
            mpv_set_property_async(self.mpv, 0, "pause", MPV_FORMAT_FLAG, &pauseFlag);
            [self readSubtitleSlots];
            [self sendNotification:@"event" params:@{ @"type": @"file-loaded" }];
            [self sendStatusForce:YES];
        }
        if (self.hosted && event->event_id == MPV_EVENT_PLAYBACK_RESTART && !self.videoReady && !self.videoParamsPending) {
            self.videoParamsPending = YES;
            mpv_get_property_async(self.mpv, VideoParamsReply, "video-out-params", MPV_FORMAT_NODE);
        }
        if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY && event->reply_userdata == VideoParamsReply) {
            if (self.videoParamsPending && event->error >= 0) self.videoReady = YES;
            self.videoParamsPending = NO;
            mpv_event_property *reply = event->data;
            if (event->error >= 0 && reply && reply->format == MPV_FORMAT_NODE) [self updateVideoParams:(const mpv_node *)reply->data];
        }
        if (self.hosted && event->event_id == MPV_EVENT_PLAYBACK_RESTART && self.startupTransition) {
            if (self.firstFrameAt <= 0) self.firstFrameAt = NSProcessInfo.processInfo.systemUptime;
            self.holdFrameReady = YES;
        }
        if (self.hosted && event->event_id == MPV_EVENT_SEEK) {
            if (self.seekPendingSince <= 0) [self anticipateSeekTo:NAN uncached:NO];
            self.seekStarted = YES;
        }
        if (self.hosted && event->event_id == MPV_EVENT_PLAYBACK_RESTART && self.seekPendingSince > 0) [self seekFinished];
        if (self.hosted && event->event_id == MPV_EVENT_SEEK && self.startupTransition) {
            self.holdFrameReady = NO;
            [self cancelRenderSync:@"seek"];
        }
        if (event->event_id == MPV_EVENT_VIDEO_RECONFIG) {
            [self scanForMetalLayer];
            if (self.surfaceExported) [self applySurfaceGeometry];
            if (self.hosted && self.startupTransition) [self cancelRenderSync:@"reconfig"];
        }
        if (event->event_id == MPV_EVENT_GET_PROPERTY_REPLY && event->reply_userdata == FrameNumberReply) {
            self.frameQueryPending = NO;
            mpv_event_property *property = event->data;
            if (event->error >= 0 && property && property->format == MPV_FORMAT_INT64 && property->data) {
                self.snapshotFrame = MAX(self.snapshotFrame, *(int64_t *)property->data);
            }
        }
        if (event->event_id == MPV_EVENT_COMMAND_REPLY && event->reply_userdata == SnapshotCommand) {
            self.snapshotPending = NO;
            if (event->error >= 0 && [NSFileManager.defaultManager fileExistsAtPath:self.snapshotPath]) self.snapshotWritten = YES;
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
            if (event->reply_userdata == 3 && property->format == MPV_FORMAT_NODE) {
                self.videoReady = YES;
                [self updateVideoParams:(const mpv_node *)property->data];
            }
            if (event->reply_userdata == 4 && property->format == MPV_FORMAT_FLAG) {
                self.paused = *(int *)property->data;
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
                double secondaryScale = self.subScale;
                mpv_set_property_async(self.mpv, 0, "secondary-sub-scale", MPV_FORMAT_DOUBLE, &secondaryScale);
                [self sendStatusForce:NO];
            }
            if (event->reply_userdata == 8 && property->format == MPV_FORMAT_DOUBLE) {
                self.subPos = *(double *)property->data;
                double secondaryPos = self.subPos;
                mpv_set_property_async(self.mpv, 0, "secondary-sub-pos", MPV_FORMAT_DOUBLE, &secondaryPos);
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
            if (event->reply_userdata >= 31 && event->reply_userdata <= 33 && property->format == MPV_FORMAT_INT64) {
                int64_t count = *(int64_t *)property->data;
                if (event->reply_userdata == 31) self.frameDrops = count;
                else if (event->reply_userdata == 32) self.decoderFrameDrops = count;
                else self.delayedFrames = count;
            }
            if (event->reply_userdata == 30) {
                NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
                self.lastResizeAt = now;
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
            if (self.startupTransition) [self cancelRenderSync];
            [self completeRenderWarmup];
            [self clearPendingSeek];
            self.startupTransition = NO;
            self.subSlotsKnown = NO;
            self.subSlotReads = 0;
            self.startupLoadedAt = 0;
            // Release any sublayer from a torn-down VO so a reused worker picks up the next VO's layer cleanly.
            if (self.rootLayer && (!self.mpvWindow || ![NSApp.windows containsObject:self.mpvWindow])) {
                [CATransaction begin];
                [CATransaction setDisableActions:YES];
                for (CALayer *sub in [self.rootLayer.sublayers copy]) [sub removeFromSuperlayer];
                [CATransaction commit];
                [CATransaction flush];
                self.metalLayer = nil;
                self.mpvWindow = nil;
            }
            if (staleFile) continue;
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
            if (end->error < 0) {
                fprintf(stderr, "Playback failed: %s\n", mpv_error_string(end->error));
                if (self.converted) {
                    self.conversionFailed = YES;
                    const char *stopArgs[] = { "stop", NULL };
                    mpv_command_async(self.mpv, 0, stopArgs);
                    continue;
                }
                exitStatus = 1;
                [self finish];
                return;
            }
        }
    }
    [self scanForMetalLayer];
    if (self.fsExitAwaitingRender && !self.startupTransition) {
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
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
    if (self.mpv && self.videoReady && self.snapshotPath.length) {
        if (!self.frameQueryPending) {
            self.frameQueryPending = YES;
            mpv_get_property_async(self.mpv, FrameNumberReply, "estimated-frame-number", MPV_FORMAT_INT64);
        }
        if (!self.snapshotWritten && !self.snapshotPending && self.snapshotFrame > 2) {
            self.snapshotPending = YES;
            const char *cmd[] = { "screenshot-to-file", self.snapshotPath.UTF8String, "video", NULL };
            mpv_command_async(self.mpv, SnapshotCommand, cmd);
        }
    }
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
    if (self.remoteContext) {
        self.remoteContext.layer = nil;
        self.remoteContext = nil;
    }
    self.rootLayer = nil;
    if (self.mpv) {
        mpv_handle *mpv = self.mpv;
        mpv_set_wakeup_callback(mpv, NULL, NULL);
        self.mpv = NULL;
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
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--verify-sandbox-deny") == 0 && i + 1 < argc) {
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
    }
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyProhibited];
        Prototype *delegate = [Prototype new];
        app.delegate = delegate;
        [app run];
    }
    return exitStatus;
}
