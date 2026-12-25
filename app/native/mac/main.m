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
#import "../skip-join.h"
#import "../remote-connection.h"

// Cocoa's video output dispatches window work to the main queue. Never wait for
// the mpv core from that queue: it may itself be waiting for Cocoa.
static int setStringPropertyAsync(mpv_handle *mpv, const char *name, const char *value) {
    return mpv_set_property_async(mpv, 0, name, MPV_FORMAT_STRING, &value);
}

static NSString *initialTrack(id value) {
    if (![value isKindOfClass:NSString.class]) return @"auto";
    if ([value isEqualToString:@"no"]) return value;
    return [value rangeOfString:@"^[1-9][0-9]{0,5}$" options:NSRegularExpressionSearch].location == NSNotFound ? @"auto" : value;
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
static const uint64_t StatsReply = 63;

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

#import "playback-window.h"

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
@property SkipJoin skipJoin;                 // quick repeated skips (native/skip-join.h)
@property (readonly) BOOL seekLoading;
@property NSInteger bufferPercent;
@property double subScale;
@property double subBrightness;
@property double subPos;
@property BOOL subYellow;
@property BOOL subBackground;
@property NSMutableDictionary<NSString *, NSNumber *> *picture;
@property NSString *mediaTitle;
@property (nonatomic) NSArray<NSDictionary *> *trackList;
// Names the viewer gave tracks, by "audio:<id>" or "sub:<id>". Lumex stores them and sends them here.
@property NSDictionary<NSString *, NSString *> *trackNames;
- (void)renameTrack:(NSString *)key to:(NSString *)name;
@property NSUInteger trackListRevision;     // bumped when the parsed track list changes
@property NSUInteger sentTrackListRevision; // the revision last pushed to Lumex in a status notification
// mpv's chapter-list, sent to Lumex when it changes; Lumex finds intro and credits markers in it.
@property (nonatomic) NSArray<NSDictionary *> *chapterList;
@property NSUInteger chapterListRevision;
@property NSUInteger sentChapterListRevision;
// Keep the window open on EOF when Lumex has Up Next suggestions ready to display.
@property BOOL upNextArmedForEof;
// Subtitle chooser. Selecting an embedded subtitle track makes mpv's demuxer drop its whole
// read-ahead and re-read the movie from 10 s back, a stall of seconds on Drive. At load we keep
// mpv's chosen primary slot untouched so the warm start/resume buffer is never discarded; if the
// viewer picks Swedish, it goes into secondary-sid while English stays hot in sid, so switching
// between English, Swedish and Off only changes visibility from then on. Any other track still
// goes through the primary slot, with an exact seek.
@property NSString *visibleSub;        // what the viewer sees; reported as subtitleTrack
@property NSString *requestedSub;      // a choice that arrived before the slots were read
@property NSString *primarySlot;       // sid, as last read or set
@property NSString *secondarySlot;     // secondary-sid, as last read or set
@property NSInteger subSlotReads;
@property BOOL subSlotsKnown;
@property BOOL subResync;              // re-reading the slots after a rejected change
@property NSString *originalLanguage;
@property NSTimeInterval lastWindowStateSentAt;
// Dropped and late frames, observed (never read synchronously) and reported when they change.
@property int64_t frameDrops;
@property int64_t decoderFrameDrops;
@property int64_t delayedFrames;
@property NSString *lastFrameReport;
// The inspector and the profiler share one batch. Only the main queue handles replies.
@property NSUInteger statsPending;
@property NSMutableDictionary *collectingStats;
@property NSDictionary *lastStats;
@property id statsRequestId;
@property NSTimeInterval lastFrameReportAt;
@property BOOL windowMoving;
@property (weak) NSWindow *observedWindow;
@property BOOL remoteQualityEnabled;
@property NSString *remoteQuality;
// Set only while a movie streams from another Lumex machine; shown in Playback info.
@property NSString *remoteHost;
@property NSString *remoteConnection;
- (NSDictionary *)currentStatsDictionary;
- (NSInteger)pictureValue:(NSString *)property;
- (void)setPicture:(NSString *)property value:(NSInteger)value;
- (void)setSubtitleYellow:(BOOL)yellow background:(BOOL)background;
- (void)selectRemoteQuality:(NSString *)quality;
- (void)pause:(id)sender;
- (void)fullscreen:(id)sender;
- (void)selectSubtitle:(NSString *)trackId;
- (void)sendNotification:(NSString *)method params:(NSDictionary *)params;
@end

#import "cinema-controls.h"

#import "native-hud.h"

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
        _remoteQuality = @"original";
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
- (void)dropWaitingSkip {
    [NSObject cancelPreviousPerformRequestsWithTarget:self selector:@selector(sendJoinedSkip) object:nil];
    _skipJoin.waiting = false;
}
// Joins quick skips. NO means the caller sends this one itself, as a relative seek.
- (BOOL)joinSkip:(double)delta {
    double base = [self relativeSeekBase];
    if (!self.hosted || self.startupTransition) {
        [self anticipateSeekTo:base + delta uncached:NO];
        return NO;
    }
    double target = skipJoinTarget(&_skipJoin, base, delta, self.duration);
    BOOL loading = self.seekPendingSince > 0 && self.seekUncached;
    SkipAction action = skipJoinPress(&_skipJoin, NSProcessInfo.processInfo.systemUptime, target, [self isBuffered:target], loading);
    // The clock and ring show the new spot at once, also while the skip waits.
    [self anticipateSeekTo:target uncached:NO];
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
    // Keyframe seeks, like a single skip and a timeline click here.
    const char *args[] = { "seek", target.UTF8String, "absolute+keyframes", NULL };
    if (mpv_command_async(self.mpv, 0, args) < 0) [self clearPendingSeek];
}
// mpv shows a frame again. While a newer seek is still to come, the clock stays on its target.
- (void)seekFinished {
    if (_skipJoin.waiting || (isfinite(self.seekTarget) && !self.seekStarted)) return;
    // time-pos follows a moment later; a quick skip must not count from the old position.
    if (isfinite(self.seekTarget)) self.position = self.seekTarget;
    [self clearPendingSeek];
    [self sendStatusForce:YES];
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
//
// Do not eagerly populate secondary-sid at load when Swedish is not visible: doing so would force
// a buffer drop + re-read on every launch (discarding the warm start/resume window). Swedish is
// loaded into secondary-sid lazily on first selection while keeping English hot in primary-sid.
- (void)syncSubtitles {
    if (!self.mpv || self.stopping || !self.subSlotsKnown) return;
    NSArray<NSString *> *hot = [self hotSubtitles];
    NSString *english = hot[0], *swedish = hot[1];
    NSString *visible = self.visibleSub ?: @"no";
    NSString *wantPrimary = self.primarySlot ?: @"no";
    NSString *wantSecondary = self.secondarySlot ?: @"no";
    if ([visible isEqualToString:@"no"]) {
        // Off keeps the loaded slots untouched: changing them would re-read the movie.
    } else if ([visible isEqualToString:self.primarySlot] || [visible isEqualToString:self.secondarySlot]) {
        // Already loaded in one of the two slots: switching visibility is instant.
    } else if ([visible isEqualToString:swedish]) {
        // Keep English hot in primary-sid and place Swedish in secondary-sid so toggling between
        // English, Swedish and Off stays instant afterwards.
        if ([wantPrimary isEqualToString:@"no"] || [wantPrimary isEqualToString:swedish]) wantPrimary = english;
        wantSecondary = ![swedish isEqualToString:wantPrimary] ? swedish : @"no";
    } else {
        wantPrimary = visible;
        if ([wantSecondary isEqualToString:wantPrimary]) wantSecondary = @"no";
    }
    BOOL refresh = [self newlySelectedSubtitle:wantPrimary] || [self newlySelectedSubtitle:wantSecondary];
    // A track can be in only one slot, so free it before moving it to the other.
    if (![wantPrimary isEqualToString:@"no"] && [self.secondarySlot isEqualToString:wantPrimary])
        [self setSubtitleSlot:"secondary-sid" track:@"no"];
    if (![self.primarySlot isEqualToString:wantPrimary]) [self setSubtitleSlot:"sid" track:wantPrimary];
    if (![self.secondarySlot isEqualToString:wantSecondary]) [self setSubtitleSlot:"secondary-sid" track:wantSecondary];
    [self setSubtitleFlag:"sub-visibility" on:![visible isEqualToString:@"no"] && [visible isEqualToString:self.primarySlot]];
    [self setSubtitleFlag:"secondary-sub-visibility" on:![visible isEqualToString:@"no"] && [visible isEqualToString:self.secondarySlot]];
    [self publishSubtitle];
    if (refresh) {
        // During the startup hold the picture would otherwise wait on the subtitle packets after the start.
        [self rearmStartupHold];
        [self anticipateSeekTo:NAN uncached:YES];
        const char *dropArgs[] = { "drop-buffers", NULL };
        mpv_command_async(self.mpv, 0, dropArgs);
        // After drop-buffers a relative seek lands on 0 once playback has run, so seek to the
        // position; on a resumed movie before playback-time has arrived, self.position already
        // holds the requested start time so we stay on the resume window instead of seeking to 0.
        BOOL known = (self.hasPosition || self.position > 0) && isfinite(self.position) && self.position >= 0;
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

/** Takes the new name at once; Lumex saves it and answers with setTrackNames. "" removes the name. */
- (void)renameTrack:(NSString *)key to:(NSString *)name {
    NSMutableDictionary *names = [self.trackNames mutableCopy] ?: [NSMutableDictionary new];
    names[key] = name.length ? name : nil;
    self.trackNames = names;
    NSArray<NSString *> *parts = [key componentsSeparatedByString:@":"];
    [self sendNotification:@"event" params:@{ @"type": @"rename-track", @"track": parts[0], @"id": parts[1], @"name": name }];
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
    if (isfinite(self.subPos) && self.subPos >= 20 && self.subPos <= 100) status[@"subPos"] = @(self.subPos);
    status[@"subYellow"] = self.subYellow ? @YES : @NO;
    status[@"subBackground"] = self.subBackground ? @YES : @NO;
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

- (NSTimeInterval)statusThrottleInterval {
    return self.paused ? 0.2 : 0.5;
}

- (void)sendStatusForce:(BOOL)force {
    if (!self.hosted || self.rpcFd < 0) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    // A throttled update is sent from tick: once the window passes. Dropping it would leave Lumex
    // with a stale position after a paused seek, when no later update follows.
    if (!force && (now - self.lastStatusSentAt) < [self statusThrottleInterval]) {
        self.statusPending = YES;
        return;
    }
    self.lastStatusSentAt = now;
    self.statusPending = NO;
    // Serializing every track on routine status updates is wasted work; Lumex keeps the last list it was sent.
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
        // 256 chapters plus 128 tracks must fit in one 256 KiB message, or Lumex closes the player.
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
    if (self.lastStats && self.hud) {
        if (!self.hud.inspector.hidden) [self.hud.inspector updateWithStats:self.lastStats];
        if (self.hud.popover.shown) [self.hud.popoverInspector updateWithStats:self.lastStats];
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
    // Unavailable properties also produce replies and must drain the batch.
    self.statsPending--;
    if (!self.statsPending) [self completeStats];
}

// Neither RPC nor an open inspector may wait for mpv on Cocoa's main queue.
// The video thread can be waiting on that same queue during reconfiguration.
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

- (NSDictionary *)currentStatsDictionary {
    [self requestStats];
    return self.lastStats ?: @{};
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
        // Track names belong to the previous movie.
        [self.hud finishTrackRename:NO];
        self.trackNames = nil;
        setStringPropertyAsync(self.mpv, "options/alang", audioLanguage.UTF8String);
        setStringPropertyAsync(self.mpv, "options/aid", initialTrack(params[@"aid"]).UTF8String);
        // The subtitle slots are options that would carry into the next movie. Free the secondary
        // slot first: with it still holding a track, sid=auto may pick that track and fail.
        setStringPropertyAsync(self.mpv, "options/secondary-sid", "no");
        setStringPropertyAsync(self.mpv, "options/sid", initialTrack(params[@"sid"]).UTF8String);
        int subVisible = 1, secondaryVisible = 0;
        mpv_set_property_async(self.mpv, 0, "options/sub-visibility", MPV_FORMAT_FLAG, &subVisible);
        mpv_set_property_async(self.mpv, 0, "options/secondary-sub-visibility", MPV_FORMAT_FLAG, &secondaryVisible);
        // Cover the current picture now; START_FILE only arrives after loadfile is processed.
        self.videoCovered = YES;
        [self.hud updateVideoCover];
        [self.hud resumeDisplay];
        // Trusted loopback HLS playlists (remote host transcodes) reference relative segment URLs;
        // every other source keeps external references disabled.
        BOOL isLoopbackHls = [url hasPrefix:@"http://127.0.0.1:"] && [url containsString:@"/hls/master.m3u8"];
        setStringPropertyAsync(self.mpv, "options/access-references", isLoopbackHls ? "yes" : "no");
        setStringPropertyAsync(self.mpv, "options/load-unsafe-playlists", isLoopbackHls ? "yes" : "no");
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

    if ([method isEqualToString:@"setTrackNames"]) {
        NSArray *list = [params[@"names"] isKindOfClass:NSArray.class] ? params[@"names"] : nil;
        if (!list || list.count > 256) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid names"];
            return;
        }
        NSMutableDictionary *names = [NSMutableDictionary new];
        for (NSDictionary *entry in list) {
            if (![entry isKindOfClass:NSDictionary.class] || ![@[@"audio", @"sub"] containsObject:entry[@"type"] ?: @""]) continue;
            if (![entry[@"id"] isKindOfClass:NSNumber.class] || ![entry[@"name"] isKindOfClass:NSString.class]) continue;
            NSString *trackId = [self validatedTrackValue:entry[@"id"]];
            NSString *name = BoundedText(entry[@"name"], 80);
            if (trackId && name.length) names[[NSString stringWithFormat:@"%@:%@", entry[@"type"], trackId]] = name;
        }
        self.trackNames = names;
        [self.hud refreshTrackNames];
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
        [self dropWaitingSkip];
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

    if ([method isEqualToString:@"setUpNext"]) {
        if (![params[@"visible"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid up next state"];
            return;
        }
        if ([params[@"armEof"] isKindOfClass:NSNumber.class]) {
            self.upNextArmedForEof = [params[@"armEof"] boolValue];
        }
        BOOL visible = [params[@"visible"] boolValue];
        if (!visible) {
            [self.hud hideUpNext];
            [self sendRpcResult:requestId result:@{ @"ok": @YES }];
            return;
        }
        NSArray *rawItems = [params[@"items"] isKindOfClass:NSArray.class] ? params[@"items"] : nil;
        if (!rawItems || rawItems.count == 0 || rawItems.count > 6) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid up next items"];
            return;
        }
        NSMutableArray<NSDictionary *> *sanitized = [NSMutableArray arrayWithCapacity:rawItems.count];
        for (id entry in rawItems) {
            if (![entry isKindOfClass:NSDictionary.class]) continue;
            NSDictionary *dict = (NSDictionary *)entry;
            NSString *itemId = [dict[@"id"] isKindOfClass:NSString.class] ? dict[@"id"] : nil;
            NSString *kind = [dict[@"kind"] isKindOfClass:NSString.class] ? dict[@"kind"] : nil;
            NSString *title = [dict[@"title"] isKindOfClass:NSString.class] ? dict[@"title"] : @"";
            NSString *subtitle = [dict[@"subtitle"] isKindOfClass:NSString.class] ? dict[@"subtitle"] : @"";
            if (!itemId.length || itemId.length > 16) continue;
            if (!([kind isEqualToString:@"episode"] || [kind isEqualToString:@"movie"])) continue;
            if (title.length > 100) title = [title substringToIndex:100];
            if (subtitle.length > 80) subtitle = [subtitle substringToIndex:80];
            [sanitized addObject:@{ @"id": itemId, @"kind": kind, @"title": title, @"subtitle": subtitle }];
        }
        if (sanitized.count == 0) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid up next items"];
            return;
        }
        BOOL ended = [params[@"ended"] isKindOfClass:NSNumber.class] && [params[@"ended"] boolValue];
        NSInteger autoplaySec = [params[@"autoplaySec"] isKindOfClass:NSNumber.class]
            ? MAX(0, MIN(30, [params[@"autoplaySec"] integerValue])) : 0;
        self.upNextArmedForEof = YES;
        [self.hud setUpNextItems:sanitized ended:ended autoplaySec:autoplaySec];
        NSWindow *win = [self activeWindow];
        if (win && !win.isVisible) {
            [win makeKeyAndOrderFront:nil];
            [self sendWindowStateForce:YES];
        }
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setUpNextPoster"]) {
        NSString *itemId = [params[@"id"] isKindOfClass:NSString.class] ? params[@"id"] : nil;
        NSString *b64 = [params[@"data"] isKindOfClass:NSString.class] ? params[@"data"] : nil;
        if (!itemId.length || itemId.length > 16 || !b64.length || b64.length > 48 * 1024) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid up next poster"];
            return;
        }
        NSData *imgData = [[NSData alloc] initWithBase64EncodedString:b64 options:0];
        if (!imgData || imgData.length == 0 || imgData.length > 36 * 1024) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid up next poster data"];
            return;
        }
        [self.hud setUpNextPoster:itemId imageData:imgData];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setRemoteQuality"]) {
        if (![params[@"enabled"] isKindOfClass:NSNumber.class]) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid remote quality"];
            return;
        }
        NSString *quality = [params[@"quality"] isKindOfClass:NSString.class] ? params[@"quality"] : @"original";
        BOOL valid = [quality isEqualToString:@"original"] || [quality isEqualToString:@"1080p"] || [quality isEqualToString:@"720p"];
        if (!valid && [quality hasSuffix:@"mbps"] && quality.length >= 5 && quality.length <= 7) {
            NSString *numStr = [quality substringToIndex:quality.length - 4];
            NSInteger mbps = numStr.integerValue;
            valid = mbps >= 2 && mbps <= 100 && [[NSString stringWithFormat:@"%ld", (long)mbps] isEqualToString:numStr];
        }
        if (!valid) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid remote quality"];
            return;
        }
        self.remoteQualityEnabled = [params[@"enabled"] boolValue];
        self.remoteQuality = quality;
        [self.hud updateRemoteQuality];
        [self sendRpcResult:requestId result:@{ @"ok": @YES }];
        return;
    }

    if ([method isEqualToString:@"setRemoteConnection"]) {
        NSNumber *visible = [params[@"visible"] isKindOfClass:NSNumber.class] ? params[@"visible"] : nil;
        if (visible && !visible.boolValue) {
            self.remoteHost = self.remoteConnection = nil;
            [self.hud updateRemoteConnection];
            [self sendRpcResult:requestId result:@{ @"ok": @YES }];
            return;
        }
        NSString *host = [params[@"host"] isKindOfClass:NSString.class] ? params[@"host"] : nil;
        NSString *status = [params[@"status"] isKindOfClass:NSString.class] ? params[@"status"] : nil;
        id bits = params[@"bitsPerSecond"], latency = params[@"latencyMs"];
        double bitsValue = [bits isKindOfClass:NSNumber.class] ? [bits doubleValue] : NAN;
        double latencyValue = [latency isKindOfClass:NSNumber.class] ? [latency doubleValue] : NAN;
        BOOL reconnecting = [status isEqualToString:@"reconnecting"];
        char hostText[REMOTE_HOST_TEXT_BYTES], connectionText[REMOTE_CONNECTION_TEXT_BYTES];
        if (!visible || host.length > 1000 || (!reconnecting && ![status isEqualToString:@"connected"])
            || (bits && ![bits isKindOfClass:NSNumber.class]) || (latency && ![latency isKindOfClass:NSNumber.class])
            || !remoteNumberValid(bitsValue, REMOTE_MAX_BITS_PER_SECOND) || !remoteNumberValid(latencyValue, REMOTE_MAX_LATENCY_MS)
            || !remoteHostText(hostText, host.UTF8String)) {
            [self sendRpcError:requestId code:-32602 message:@"Invalid remote connection"];
            return;
        }
        remoteConnectionText(connectionText, reconnecting, bitsValue, latencyValue);
        self.remoteHost = [NSString stringWithUTF8String:hostText];
        self.remoteConnection = [NSString stringWithUTF8String:connectionText];
        [self.hud updateRemoteConnection];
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
        if ([self joinSkip:delta]) {
            [self sendRpcResult:requestId result:@{ @"ok": @YES }];
            return;
        }
        NSString *deltaStr = [NSString stringWithFormat:@"%g", delta];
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

    if ([method isEqualToString:@"setSubtitleAppearance"]) {
        id yellow = params[@"yellow"];
        id background = params[@"background"];
        if ((yellow != @YES && yellow != @NO) || (background != @YES && background != @NO)) {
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
        if (self.statsRequestId) {
            [self sendRpcError:requestId code:-32000 message:@"Stats request already pending"];
            return;
        }
        self.statsRequestId = requestId;
        [self requestStats];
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
// Restored by Lumex, or chosen in the Subtitles popover's settings; status reports it so Lumex saves it.
// Same values as applySubtitleStyle in lumex-player.cpp. sub-back-color is also sub-shadow-color:
// the soft shadow without the box, the box itself with it.
- (void)selectRemoteQuality:(NSString *)quality {
    if (!quality.length) return;
    [self sendNotification:@"event" params:@{ @"type": @"select-quality", @"quality": quality }];
}

- (void)setSubtitleYellow:(BOOL)yellow background:(BOOL)background {
    self.subYellow = yellow;
    self.subBackground = background;
    [self command:@[@"set", @"sub-color", yellow ? @"#FFE680" : @"#FFFFFF"]];
    [self command:@[@"set", @"sub-border-style", background ? @"background-box" : @"outline-and-shadow"]];
    [self command:@[@"set", @"sub-back-color", background ? @"#8C000000" : @"#E6000000"]];
    // The box's padding on every side; without the box, a hairline that keeps the blur off the letters.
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
/** Where the window goes when it leaves fullscreen. */
- (NSRect)windowedFrameForScreen:(NSScreen *)screen {
    return windowedPlaybackFrame(screen ?: NSScreen.mainScreen);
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
    // Keep the window's area and center, within the display and above the minimum size.
    NSRect frame = win.frame;
    NSRect visible = (win.screen ?: NSScreen.mainScreen).visibleFrame;
    CGFloat width = sqrt(frame.size.width * frame.size.height * aspect);
    width = MIN(width, MIN(visible.size.width, visible.size.height * aspect));
    width = round(MAX(width, minimumPlaybackSize(aspect).width));
    CGFloat height = round(width / aspect);
    NSRect target = NSMakeRect(round(NSMidX(frame) - width / 2), round(NSMidY(frame) - height / 2), width, height);
    if (!NSEqualRects(target, win.frame)) [win setFrame:target display:YES];
}
- (void)applyFullscreen {
    if (!self.fullscreenTransition && self.desiredFullscreen != !!(self.window.styleMask & NSWindowStyleMaskFullScreen))
        [self.window toggleFullScreen:nil];
}
static BOOL isClosePlayerShortcut(NSEvent *event) {
    NSEventModifierFlags mods = event.modifierFlags &
        (NSEventModifierFlagCommand | NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagShift);
    return mods == NSEventModifierFlagCommand &&
        [event.charactersIgnoringModifiers.lowercaseString isEqualToString:@"w"];
}
static SEL editingShortcut(NSEvent *event) {
    NSEventModifierFlags mods = event.modifierFlags &
        (NSEventModifierFlagCommand | NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagShift);
    NSString *key = event.charactersIgnoringModifiers.lowercaseString;
    if (mods == (NSEventModifierFlagCommand | NSEventModifierFlagShift) && [key isEqualToString:@"z"]) return NSSelectorFromString(@"redo:");
    if (mods != NSEventModifierFlagCommand) return NULL;
    NSDictionary *actions = @{@"a":@"selectAll:", @"c":@"copy:", @"v":@"paste:", @"x":@"cut:", @"z":@"undo:"};
    return actions[key] ? NSSelectorFromString(actions[key]) : NULL;
}
- (void)closePlayer:(id)sender {
    if (self.stopping) return;
    [self.hud.popover close];
    [self sendStatusForce:YES];
    [[self activeWindow] orderOut:nil];
    [self finish];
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
        [appItem.submenu addItemWithTitle:@"Close Player" action:@selector(closePlayer:) keyEquivalent:@"w"].target = self;
        [appItem.submenu addItemWithTitle:@"Quit Lumex" action:@selector(quitLumex:) keyEquivalent:@"q"].target = self;
        NSApp.mainMenu = menu;
    } else {
        NSMenu *menu = [NSMenu new];
        NSMenuItem *appItem = [menu addItemWithTitle:@"Prototype" action:nil keyEquivalent:@""];
        appItem.submenu = [NSMenu new];
        [appItem.submenu addItemWithTitle:@"Open Local Video…" action:@selector(openFile:) keyEquivalent:@"o"].target = self;
        [appItem.submenu addItemWithTitle:@"Play / Pause" action:@selector(pause:) keyEquivalent:@" "].target = self;
        [appItem.submenu addItemWithTitle:@"Fullscreen" action:@selector(fullscreen:) keyEquivalent:@"f"].target = self;
        [appItem.submenu addItemWithTitle:@"Close Window" action:@selector(closePlayer:) keyEquivalent:@"w"].target = self;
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
    // gpu-next inherits `scale` for chroma upscaling (cscale) when unset, which runs full-cost
    // luma scalers on 4:2:0 chroma even for native 4K->4K playback (~27 ms/frame with EWA on M3).
    // Hardware bilinear chroma filtering eliminates that pass with negligible visual difference.
    check(mpv_set_option_string(self.mpv, "cscale", "bilinear"), "chroma scaler");
    // Set before the first load: changing these while video shows makes mpv rebuild its shaders.
    const char *highQuality = self.hosted ? getenv("LUMEX_HIGH_QUALITY_VIDEO") : NULL;
    if (highQuality && strcmp(highQuality, "1") == 0) applyVideoQuality(self.mpv, YES, YES);
    __weak typeof(self) weakKeySelf = self;
    [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^NSEvent *(NSEvent *event) {
        if (isClosePlayerShortcut(event)) {
            if (!event.isARepeat) [weakKeySelf closePlayer:nil];
            return nil;
        }
        // Typing a track name. The player has no Edit menu to supply the editing shortcuts.
        if ([event.window.firstResponder isKindOfClass:NSText.class]) {
            SEL edit = editingShortcut(event);
            return edit && [NSApp sendAction:edit to:nil from:nil] ? nil : event;
        }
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
        // In-player Up Next row: arrow keys move selection, Enter plays it, Esc dismisses the row.
        if (weakKeySelf.hosted && weakKeySelf.hud.upNextVisible) {
            if ([key isEqualToString:@"LEFT"] || [key isEqualToString:@"RIGHT"]) {
                [weakKeySelf.hud moveUpNextSelection:[key isEqualToString:@"LEFT"] ? -1 : 1];
                return nil;
            }
            if ([key isEqualToString:@"ENTER"]) {
                [weakKeySelf.hud activateSelectedUpNext];
                return nil;
            }
            if ([key isEqualToString:@"ESC"]) {
                [weakKeySelf sendNotification:@"event" params:@{ @"type": @"up-next-dismiss" }];
                return nil;
            }
            if ([key isEqualToString:@"SPACE"] && weakKeySelf.hud.upNextEnded) return nil;
        }
        if ([key isEqualToString:@"UP"] || [key isEqualToString:@"DOWN"]) {
            [weakKeySelf command:@[@"add", @"volume", [key isEqualToString:@"UP"] ? @"5" : @"-5"]];
            if (weakKeySelf.hosted) [weakKeySelf.hud wake];
            return nil;
        }
        if (weakKeySelf.hosted && ([key isEqualToString:@"LEFT"] || [key isEqualToString:@"RIGHT"])) {
            [weakKeySelf.hud flashSeekDirection:[key isEqualToString:@"LEFT"] ? -1 : 1];
            // mpv's own bindings skip 5 s for a key press; joined ones must match.
            if ([weakKeySelf joinSkip:[key isEqualToString:@"LEFT"] ? -5 : 5]) return nil;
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
    // Subtitles drawn like the Samsung TV app's; same values as SUBTITLE_STYLE_ARGS in subtitle-appearance.ts.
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
    // MKVs with indexed subtitle Cues otherwise walk back 10 s (mpv's default), jumping before
    // Lumex's 5 s resume preroll window and forcing a cold Drive round trip on resume.
    check(mpv_set_option_string(self.mpv, "demuxer-mkv-subtitle-preroll-secs-index", "4"), "subtitle preroll secs index");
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
 * Startup and fullscreen holds, the self-test and the pre-macOS 14 HUD need ~30 Hz checks;
 * otherwise the 0.25 s timer is enough for throttled status flushes and frame-health reports.
 */
- (BOOL)needsFastTick {
    if (self.fsExitAwaitingRender || self.testing || self.video.snapshotPath.length) return YES;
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
        if (event->event_id == MPV_EVENT_START_FILE || event->event_id == MPV_EVENT_END_FILE) {
            // Drain outstanding replies without carrying stats across a movie switch.
            self.lastStats = nil;
            self.collectingStats = nil;
        }
        if (self.hosted && event->event_id == MPV_EVENT_START_FILE) {
            [self dropWaitingSkip];
            [self clearPendingSeek];
            self.upNextArmedForEof = NO;
            [self.hud hideUpNext];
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
        if (self.hosted && event->event_id == MPV_EVENT_PLAYBACK_RESTART && self.seekPendingSince > 0) [self seekFinished];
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
                    NSWindow *win = [self activeWindow];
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
            if (event->reply_userdata == 8 && property->format == MPV_FORMAT_DOUBLE) {
                self.subPos = *(double *)property->data;
                // Swedish is drawn from the secondary slot, which has its own position.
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
            if (self.hosted && end->reason == MPV_END_FILE_REASON_EOF && !self.hud.upNextVisible && !self.upNextArmedForEof) {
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
