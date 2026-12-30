#import <AVFAudio/AVFAudio.h>
#import <Cocoa/Cocoa.h>
#import <MediaPlayer/MediaPlayer.h>
#import <QuartzCore/QuartzCore.h>
#import <math.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>
#import "track-labels.h"
#import "playback-window.h"
#import "../remote-connection.h"

@interface CALayerHost : CALayer
@property uint32_t contextId;
@property BOOL inheritsSecurity;
@property BOOL rendersAsynchronously;
@end

typedef void (*LumexPlayerHostEventCallback)(const char *event_json);

@interface PlayerHostNSWindow : NSWindow
@end

@implementation PlayerHostNSWindow
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return YES; }
- (void)setFrame:(NSRect)frameRect display:(BOOL)flag {
    if (aspectResizing && self.inLiveResize) {
        frameRect = aspectLockedFrame(self, frameRect);
    }
    [super setFrame:frameRect display:flag];
}
@end

@class NativeHUD;

@interface PlayerHostController : NSObject <NSWindowDelegate>
@property (nonatomic, assign) LumexPlayerHostEventCallback eventCallback;
@property (nonatomic, strong) PlayerHostNSWindow *window;
@property (nonatomic, strong) NSView *videoContainer;
@property (nonatomic, strong) CALayerHost *layerHost;
@property (nonatomic, strong) NativeHUD *hud;
@property (nonatomic, strong) id keyEventMonitor;
@property (nonatomic, strong) id pointerEventMonitor;
@property (nonatomic, assign) BOOL windowMoving;
@property (nonatomic, assign) BOOL hasSavedWindowedFrame;
@property (nonatomic, assign) NSRect savedWindowedFrame;
@property (nonatomic, assign) NSTimeInterval lastWindowStateSentAt;
@property (nonatomic, assign) NSTimeInterval lastGeometrySentAt;
@property (nonatomic, assign) CGFloat lastSentWidth;
@property (nonatomic, assign) CGFloat lastSentHeight;
@property (nonatomic, assign) CGFloat lastSentScale;
@property (nonatomic, assign) CGFloat lastSentScreenX;
@property (nonatomic, assign) CGFloat lastSentScreenY;
@property (nonatomic, assign) BOOL lastSentFullscreen;
@property (nonatomic, assign) CGFloat lastSentHeadroom;
@property (nonatomic, assign) BOOL hasSentGeometry;

// Mirrored playback state read by NativeHUD.
@property (nonatomic, assign) double position;
@property (nonatomic, assign) double duration;
@property (nonatomic, assign) BOOL paused;
@property (nonatomic, assign) double volume;
@property (nonatomic, copy) NSString *audioTrack;
@property (nonatomic, copy) NSString *subtitleTrack;
@property (nonatomic, assign) BOOL fullscreenTransition;
@property (nonatomic, assign) BOOL startupTransition;
@property (nonatomic, assign) BOOL videoCovered;
@property (nonatomic, assign) BOOL mpvFullscreen;
@property (nonatomic, assign) BOOL muted;
@property (nonatomic, assign) BOOL seekable;
@property (nonatomic, assign) BOOL buffering;
@property (nonatomic, assign) BOOL seekLoading;
@property (nonatomic, assign) NSTimeInterval seekPendingSince;
@property (nonatomic, assign) double seekTarget;
@property (nonatomic, assign) double subScale;
@property (nonatomic, assign) double subBrightness;
@property (nonatomic, assign) double subPos;
@property (nonatomic, assign) BOOL subYellow;
@property (nonatomic, assign) BOOL subBackground;
@property (nonatomic, copy) NSString *mediaTitle;
@property (nonatomic, copy) NSArray<NSDictionary *> *trackList;
@property (nonatomic, copy) NSDictionary<NSString *, NSString *> *trackNames;
@property (nonatomic, copy) NSString *originalLanguage;
@property (nonatomic, assign) BOOL upNextArmedForEof;
@property (nonatomic, copy) NSDictionary *lastStats;
@property (nonatomic, assign) BOOL remoteQualityEnabled;
@property (nonatomic, copy) NSString *remoteQuality;
@property (nonatomic, copy) NSString *remoteHost;
@property (nonatomic, copy) NSString *remoteConnection;

// System media session state (AVAudioRoutingArbiter + MPNowPlayingInfoCenter / MPRemoteCommandCenter).
@property (nonatomic, assign) BOOL mediaSessionActive;
@property (nonatomic, assign) BOOL audioRoutingActive;
@property (nonatomic, assign) uint64_t audioRoutingGeneration;
@property (nonatomic, assign) BOOL nowPlayingPublished;
@property (nonatomic, assign) BOOL nowPlayingActive;
@property (nonatomic, assign) BOOL nowPlayingSeekable;
@property (nonatomic, assign) double nowPlayingRate;
@property (nonatomic, assign) double nowPlayingDuration;
@property (nonatomic, assign) double nowPlayingPosition;
@property (nonatomic, assign) NSTimeInterval nowPlayingUpdatedAt;
@property (nonatomic, copy) NSString *nowPlayingTitle;
@property (nonatomic, strong) NSMutableArray<NSArray *> *remoteCommandTargets;

- (NSDictionary *)currentStatsDictionary;
- (void)setSubtitleYellow:(BOOL)yellow background:(BOOL)background;
- (void)selectRemoteQuality:(NSString *)quality;
- (void)command:(NSArray<NSString *> *)arguments;
- (void)pause:(id)sender;
- (void)selectSubtitle:(NSString *)trackId;
- (void)renameTrack:(NSString *)key to:(NSString *)name;
- (void)sendNotification:(NSString *)method params:(NSDictionary *)params;
- (void)emitEvent:(NSDictionary *)payload;
- (void)setFullscreen:(BOOL)fullscreen;
- (void)openWindowWithOptions:(NSDictionary *)options;
- (void)closeWindow;
- (void)attachSurface:(uint32_t)contextId width:(double)width height:(double)height scale:(double)scale;
- (void)detachSurface;
- (void)focusWindow;
- (NSDictionary *)currentWindowStateDictionary;
- (void)updateStatus:(NSDictionary *)status;
- (void)updateStats:(NSDictionary *)stats;
- (void)applyTrackNames:(NSArray *)list;
- (void)applySkipPrompt:(NSString *)kind label:(NSString *)label;
- (void)applyUpNext:(NSDictionary *)params;
- (void)applyUpNextPoster:(NSString *)itemId imageData:(NSData *)data;
- (void)applyRemoteQuality:(BOOL)enabled quality:(NSString *)quality;
- (void)applyRemoteConnection:(NSDictionary *)params;
- (void)teardown;
@end

#import "cinema-controls.h"
#import "native-hud.h"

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

static void runOnMainSync(void (^block)(void)) {
    if (NSThread.isMainThread) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

static NSDictionary *parseJsonObject(const char *json) {
    if (!json || !json[0]) return nil;
    NSData *data = [NSData dataWithBytes:json length:strlen(json)];
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    return [parsed isKindOfClass:NSDictionary.class] ? parsed : nil;
}

@implementation PlayerHostController

- (instancetype)init {
    self = [super init];
    if (self) {
        _subScale = 1.0;
        _subBrightness = 100.0;
        _subPos = 100.0;
        _remoteQuality = @"original";
        _seekable = YES;
        _trackList = @[];
        _volume = 15.0;
        _seekTarget = NAN;
        _originalLanguage = @"en";
    }
    return self;
}

- (void)emitEvent:(NSDictionary *)payload {
    LumexPlayerHostEventCallback cb = self.eventCallback;
    if (!cb || !payload) return;
    NSError *err = nil;
    NSData *json = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&err];
    if (!json || err) return;
    NSString *str = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    if (str.length) cb(str.UTF8String);
}

- (void)sendNotification:(NSString *)method params:(NSDictionary *)params {
    if (!params) return;
    if ([method isEqualToString:@"event"]) {
        [self emitEvent:params];
    } else {
        NSMutableDictionary *payload = [params mutableCopy];
        payload[@"type"] = method;
        [self emitEvent:payload];
    }
}

- (NSDictionary *)currentStatsDictionary {
    [self emitEvent:@{ @"type": @"request-stats" }];
    return self.lastStats ?: @{};
}

- (void)pause:(id)sender {
    if (self.startupTransition) return;
    [self emitEvent:@{ @"type": @"toggle-pause" }];
}

- (void)selectSubtitle:(NSString *)trackId {
    if (!trackId.length) return;
    [self emitEvent:@{ @"type": @"set-subtitle-track", @"trackId": trackId }];
}

- (void)setSubtitleYellow:(BOOL)yellow background:(BOOL)background {
    self.subYellow = yellow;
    self.subBackground = background;
    [self emitEvent:@{
        @"type": @"set-subtitle-appearance",
        @"yellow": @(yellow),
        @"background": @(background),
    }];
}

- (void)selectRemoteQuality:(NSString *)quality {
    if (!quality.length) return;
    [self emitEvent:@{ @"type": @"select-quality", @"quality": quality }];
}

- (void)renameTrack:(NSString *)key to:(NSString *)name {
    NSMutableDictionary *names = [self.trackNames mutableCopy] ?: [NSMutableDictionary new];
    names[key] = name.length ? name : nil;
    self.trackNames = names;
    NSArray<NSString *> *parts = [key componentsSeparatedByString:@":"];
    if (parts.count == 2) {
        [self emitEvent:@{
            @"type": @"rename-track",
            @"track": parts[0],
            @"id": parts[1],
            @"name": name ?: @"",
        }];
    }
}

- (void)command:(NSArray<NSString *> *)arguments {
    if (arguments.count == 0) return;
    NSString *cmd = arguments[0];
    if ([cmd isEqualToString:@"seek"] && arguments.count >= 2) {
        double value = arguments[1].doubleValue;
        if (!isfinite(value)) return;
        BOOL relative = arguments.count < 3 || [arguments[2] hasPrefix:@"relative"];
        if (relative) {
            [self emitEvent:@{ @"type": @"seek-relative", @"deltaSec": @(value) }];
        } else {
            self.seekPendingSince = NSProcessInfo.processInfo.systemUptime;
            self.seekTarget = value;
            [self emitEvent:@{ @"type": @"seek-keyframes", @"positionSec": @(MAX(0, value)) }];
        }
        return;
    }
    if ([cmd isEqualToString:@"cycle"] && arguments.count >= 2 && [arguments[1] isEqualToString:@"mute"]) {
        [self emitEvent:@{ @"type": @"toggle-mute" }];
        return;
    }
    if ([cmd isEqualToString:@"set"] && arguments.count >= 3) {
        NSString *prop = arguments[1];
        NSString *val = arguments[2];
        if ([prop isEqualToString:@"volume"]) {
            double v = val.doubleValue;
            if (isfinite(v)) {
                self.volume = MAX(0, MIN(100, v));
                [self emitEvent:@{ @"type": @"set-volume", @"volume": @(self.volume) }];
            }
            return;
        }
        if ([prop isEqualToString:@"aid"]) {
            [self emitEvent:@{ @"type": @"set-audio-track", @"trackId": val }];
            return;
        }
        if ([prop isEqualToString:@"sub-scale"]) {
            double scale = val.doubleValue;
            if (isfinite(scale)) {
                self.subScale = scale;
                [self emitEvent:@{ @"type": @"set-sub-scale", @"scale": @(scale) }];
            }
            return;
        }
        if ([prop isEqualToString:@"sub-pos"]) {
            double pos = val.doubleValue;
            if (isfinite(pos)) {
                self.subPos = pos;
                [self emitEvent:@{ @"type": @"set-sub-pos", @"position": @(pos) }];
            }
            return;
        }
        if ([prop isEqualToString:@"sub-hdr-peak"]) {
            double nits = val.doubleValue;
            if (isfinite(nits)) {
                self.subBrightness = nits;
                [self emitEvent:@{ @"type": @"set-sub-brightness", @"brightness": @(nits) }];
            }
            return;
        }
        if ([prop isEqualToString:@"image-subs-hdr-peak"]) {
            // Worker sets both sub-hdr-peak and image-subs-hdr-peak on set-sub-brightness.
            return;
        }
    }
    if ([cmd isEqualToString:@"add"] && arguments.count >= 3 && [arguments[1] isEqualToString:@"volume"]) {
        double delta = arguments[2].doubleValue;
        if (isfinite(delta)) {
            [self emitEvent:@{ @"type": @"add-volume", @"delta": @(delta) }];
        }
        return;
    }
    if ([cmd isEqualToString:@"keypress"] && arguments.count >= 2) {
        [self emitEvent:@{ @"type": @"keypress", @"key": arguments[1] }];
        return;
    }
}

- (void)hideTitlebarBackdropIn:(NSView *)root {
    if (!root || root == root.window.contentView) return;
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

- (void)syncPresentationOptions {
    BOOL shouldHideChrome = self.mpvFullscreen && self.window && self.window.isVisible && self.window.isKeyWindow;
    NSApplicationPresentationOptions desired = shouldHideChrome
        ? (NSApplicationPresentationAutoHideMenuBar | NSApplicationPresentationAutoHideDock)
        : NSApplicationPresentationDefault;
    if (NSApp.presentationOptions != desired) {
        NSApp.presentationOptions = desired;
    }
}

- (void)syncLayerHostFrame {
    if (!self.window || !self.videoContainer || !self.layerHost) return;
    CGFloat scale = self.window.backingScaleFactor > 0 ? self.window.backingScaleFactor : 2.0;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.videoContainer.frame = self.window.contentView.bounds;
    self.layerHost.anchorPoint = CGPointZero;
    self.layerHost.position = CGPointZero;
    self.layerHost.bounds = self.videoContainer.bounds;
    self.layerHost.contentsScale = scale;
    [CATransaction commit];
}

- (void)emitGeometryForce:(BOOL)force {
    if (!self.window || !self.videoContainer) return;
    CGSize sz = self.videoContainer.bounds.size;
    CGFloat width = round(MAX(1, sz.width));
    CGFloat height = round(MAX(1, sz.height));
    CGFloat scale = self.window.backingScaleFactor > 0 ? self.window.backingScaleFactor : 2.0;
    NSScreen *screen = self.window.screen ?: NSScreen.mainScreen;
    CGFloat screenX = screen ? round(screen.frame.origin.x) : 0;
    CGFloat screenY = screen ? round(screen.frame.origin.y) : 0;
    BOOL fs = self.mpvFullscreen;
    // Changes with the display, its brightness and what is on screen.
    CGFloat headroom = screen ? MAX(1, screen.maximumExtendedDynamicRangeColorComponentValue) : 1;

    if (!force && self.hasSentGeometry &&
        width == self.lastSentWidth && height == self.lastSentHeight &&
        fabs(scale - self.lastSentScale) < 0.01 &&
        screenX == self.lastSentScreenX && screenY == self.lastSentScreenY &&
        fs == self.lastSentFullscreen && fabs(headroom - self.lastSentHeadroom) < 0.05) {
        return;
    }
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (!force && (now - self.lastGeometrySentAt) < 0.016) return;
    self.lastGeometrySentAt = now;
    self.lastSentWidth = width;
    self.lastSentHeight = height;
    self.lastSentScale = scale;
    self.lastSentScreenX = screenX;
    self.lastSentScreenY = screenY;
    self.lastSentFullscreen = fs;
    self.lastSentHeadroom = headroom;
    self.hasSentGeometry = YES;

    [self emitEvent:@{
        @"type": @"geometry-changed",
        @"width": @(width),
        @"height": @(height),
        @"scale": @(scale),
        @"screenX": @(screenX),
        @"screenY": @(screenY),
        @"fullscreen": @(fs),
        @"headroom": @(headroom),
    }];
}

- (BOOL)isWindowFullscreen {
    if (self.mpvFullscreen) return YES;
    return self.window ? !!(self.window.styleMask & NSWindowStyleMaskFullScreen) : NO;
}

- (NSDictionary *)currentWindowStateDictionary {
    NSWindow *win = self.window;
    BOOL fullscreen = [self isWindowFullscreen];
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
    BOOL focused = win ? (win.isKeyWindow || (visible && NSApp.isActive)) : NO;
    uint32_t ctxId = self.layerHost ? self.layerHost.contextId : 0;
    return @{
        @"nativeHUD": (self.hud && self.hud.window == win) ? @YES : @NO,
        @"keyWindow": (win && win.isKeyWindow) ? @YES : @NO,
        @"applicationActive": NSApp.isActive ? @YES : @NO,
        @"activationPolicyRegular": (NSApp.activationPolicy == NSApplicationActivationPolicyRegular) ? @YES : @NO,
        @"surfaceAttached": (ctxId > 0) ? @YES : @NO,
        @"contextId": @(ctxId),
        @"hudHidden": (!self.hud || self.hud.bottom.hidden) ? @YES : @NO,
        @"cursorHiddenByHUD": (self.hud && self.hud.ownsHiddenCursor) ? @YES : @NO,
        @"nativeHUDMatchesContent": (self.hud && win && NSEqualRects(self.hud.frame, win.contentView.bounds)) ? @YES : @NO,
        @"fullscreenToolbarAutoHides": (fullscreen || (NSApp.currentSystemPresentationOptions & NSApplicationPresentationAutoHideToolbar)) ? @YES : @NO,
        @"contentTopInset": win ? @(NSMaxY(win.contentView.frame) - NSMaxY(win.contentLayoutRect)) : @0,
        @"fullscreen": fullscreen ? @YES : @NO,
        @"borderlessFullscreen": (fullscreen && !nativeFs) ? @YES : @NO,
        @"transitioning": self.fullscreenTransition ? @YES : @NO,
        @"visible": visible ? @YES : @NO,
        @"miniaturized": miniaturized ? @YES : @NO,
        @"focused": focused ? @YES : @NO,
        @"moving": self.windowMoving ? @YES : @NO,
        @"boundsX": @(boundsX),
        @"boundsY": @(boundsY),
        @"boundsWidth": @(round(frame.size.width)),
        @"boundsHeight": @(round(frame.size.height)),
    };
}

- (void)emitWindowStateForce:(BOOL)force {
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (!force && (now - self.lastWindowStateSentAt) < 0.016) return;
    self.lastWindowStateSentAt = now;
    [self emitEvent:@{
        @"type": @"window-state",
        @"state": [self currentWindowStateDictionary],
    }];
}

- (void)styleWindowChrome {
    NSWindow *win = self.window;
    if (!win) return;
    BOOL fullscreen = self.mpvFullscreen;
    win.movable = !fullscreen;
    win.movableByWindowBackground = NO;
    if (fullscreen) {
        // Pure borderless with hasShadow=NO avoids the macOS 26/27 Liquid Glass grey perimeter rim.
        if (win.styleMask != NSWindowStyleMaskBorderless) win.styleMask = NSWindowStyleMaskBorderless;
        win.hasShadow = NO;
    } else {
        NSWindowStyleMask windowedMask = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
            NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView;
        if (win.styleMask != windowedMask) win.styleMask = windowedMask;
        win.hasShadow = YES;
        win.titleVisibility = NSWindowTitleHidden;
        win.titlebarAppearsTransparent = YES;
        win.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
        win.toolbar = nil;
    }
    win.opaque = YES;
    win.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    win.backgroundColor = NSColor.blackColor;
    if (win.contentView.superview) [self hideTitlebarBackdropIn:win.contentView.superview];
}

- (void)installMonitors {
    if (self.keyEventMonitor) return;
    __weak typeof(self) weakSelf = self;
    self.keyEventMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^NSEvent *(NSEvent *event) {
        PlayerHostController *s = weakSelf;
        if (!s || !s.window || !s.window.isVisible) return event;
        // Strictly scope to the player window (and its attached popovers, e.g. track rename field).
        // Never intercept keyboard input aimed at the Electron library BrowserWindow or mac-menu.
        if (event.window != s.window && event.window.parentWindow != s.window) return event;

        if (isClosePlayerShortcut(event)) {
            if (!event.isARepeat) [s requestCloseFromUser];
            return nil;
        }
        // Typing a track name inside the track popover: forward standard Cmd editing actions.
        if ([event.window.firstResponder isKindOfClass:NSText.class]) {
            SEL edit = editingShortcut(event);
            return edit && [NSApp sendAction:edit to:nil from:nil] ? nil : event;
        }
        // Let Cmd+Q, Cmd+~, Cmd+H, Cmd+M, etc. pass straight through to Lumex.app / AppKit.
        if (event.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagControl)) return event;

        NSDictionary *keys = @{@123:@"LEFT", @124:@"RIGHT", @125:@"DOWN", @126:@"UP", @53:@"ESC", @36:@"ENTER", @49:@"SPACE"};
        NSString *key = keys[@(event.keyCode)] ?: event.characters;
        if ([key isEqualToString:@"SPACE"] && s.startupTransition) return nil;
        if ([key isEqualToString:@"I"]) {
            [s.hud toggleInspector];
            return nil;
        }
        if (([key isEqualToString:@"s"] || [key isEqualToString:@"S"]) && [s.hud activateSkipPrompt]) {
            [s.hud wake];
            return nil;
        }
        if ([key isEqualToString:@"["] || [key isEqualToString:@"]"]) {
            [s emitEvent:@{
                @"type": @"mark",
                @"kind": [key isEqualToString:@"["] ? @"intro-end" : @"credits-start",
            }];
            return nil;
        }
        if (s.hud.upNextVisible) {
            if ([key isEqualToString:@"LEFT"] || [key isEqualToString:@"RIGHT"]) {
                [s.hud moveUpNextSelection:[key isEqualToString:@"LEFT"] ? -1 : 1];
                return nil;
            }
            if ([key isEqualToString:@"ENTER"]) {
                [s.hud activateSelectedUpNext];
                return nil;
            }
            if ([key isEqualToString:@"ESC"]) {
                [s emitEvent:@{ @"type": @"up-next-dismiss" }];
                return nil;
            }
            if ([key isEqualToString:@"SPACE"] && s.hud.upNextEnded) return nil;
        }
        if ([key isEqualToString:@"f"] || [key isEqualToString:@"F"]) {
            [s setFullscreen:!s.mpvFullscreen];
            return nil;
        }
        if ([key isEqualToString:@"ESC"] && s.mpvFullscreen) {
            [s setFullscreen:NO];
            return nil;
        }
        if ([key isEqualToString:@"SPACE"]) {
            [s pause:nil];
            [s.hud wake];
            return nil;
        }
        if ([key isEqualToString:@"m"] || [key isEqualToString:@"M"]) {
            [s emitEvent:@{ @"type": @"toggle-mute" }];
            [s.hud wake];
            return nil;
        }
        if ([key isEqualToString:@"UP"] || [key isEqualToString:@"DOWN"]) {
            [s emitEvent:@{ @"type": @"add-volume", @"delta": [key isEqualToString:@"UP"] ? @5 : @(-5) }];
            [s.hud wake];
            return nil;
        }
        if ([key isEqualToString:@"LEFT"] || [key isEqualToString:@"RIGHT"]) {
            [s.hud flashSeekDirection:[key isEqualToString:@"LEFT"] ? -1 : 1];
            [s emitEvent:@{ @"type": @"seek-relative", @"deltaSec": [key isEqualToString:@"LEFT"] ? @(-5) : @5 }];
            return nil;
        }
        // mpv binds 1-8 to contrast, brightness, gamma and saturation, which Lumex has no control to undo.
        if (key.length == 1 && [key characterAtIndex:0] >= '1' && [key characterAtIndex:0] <= '8') return nil;
        if (key.length) {
            [s emitEvent:@{ @"type": @"keypress", @"key": key }];
            return nil;
        }
        return event;
    }];

    self.pointerEventMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:(NSEventMaskMouseMoved | NSEventMaskLeftMouseDown) handler:^NSEvent *(NSEvent *event) {
        PlayerHostController *s = weakSelf;
        if (!s || !s.window || !s.window.isVisible) return event;
        if (event.window != s.window && event.window.parentWindow != s.window) return event;
        s.hud.pointerActivity = YES;
        [s.hud wake];
        if (event.type == NSEventTypeLeftMouseDown && event.clickCount == 2 && event.window == s.window) {
            NSPoint pt = [s.hud convertPoint:event.locationInWindow fromView:nil];
            // Only toggle fullscreen when double-clicking open video area (not HUD controls).
            if ([s.hud hitTest:pt] == nil && !s.hud.popover.shown && !s.hud.upNextVisible) {
                [s setFullscreen:!s.mpvFullscreen];
                return nil;
            }
        }
        return event;
    }];
}

- (void)removeMonitors {
    if (self.keyEventMonitor) {
        [NSEvent removeMonitor:self.keyEventMonitor];
        self.keyEventMonitor = nil;
    }
    if (self.pointerEventMonitor) {
        [NSEvent removeMonitor:self.pointerEventMonitor];
        self.pointerEventMonitor = nil;
    }
}

- (void)ensureWindow {
    if (self.window) return;
    NSScreen *screen = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    NSRect initialFrame = screen ? screen.frame : NSMakeRect(100, 100, 1280, 720);
    self.window = [[PlayerHostNSWindow alloc]
        initWithContentRect:initialFrame
        styleMask:NSWindowStyleMaskBorderless
        backing:NSBackingStoreBuffered
        defer:NO];
    self.window.delegate = self;
    self.window.releasedWhenClosed = NO;
    self.window.restorable = NO;
    self.window.hasShadow = NO;
    self.window.opaque = YES;
    self.window.acceptsMouseMovedEvents = YES;
    self.window.title = @" ";
    self.window.titleVisibility = NSWindowTitleHidden;
    self.window.titlebarAppearsTransparent = YES;
    self.window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    self.window.backgroundColor = NSColor.blackColor;
    self.window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    self.window.collectionBehavior = NSWindowCollectionBehaviorManaged | NSWindowCollectionBehaviorParticipatesInCycle;

    NSView *root = self.window.contentView;
    root.wantsLayer = YES;
    root.layer.backgroundColor = CGColorGetConstantColor(kCGColorBlack);

    // Layer-hosting container so AppKit never resets or re-lays-out the CALayerHost sublayer.
    self.videoContainer = [[NSView alloc] initWithFrame:root.bounds];
    self.videoContainer.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    CALayer *containerLayer = [CALayer layer];
    containerLayer.backgroundColor = CGColorGetConstantColor(kCGColorBlack);
    self.videoContainer.layer = containerLayer;
    self.videoContainer.wantsLayer = YES;
    [root addSubview:self.videoContainer];

    self.layerHost = [CALayerHost layer];
    self.layerHost.anchorPoint = CGPointZero;
    self.layerHost.position = CGPointZero;
    self.layerHost.bounds = self.videoContainer.bounds;
    self.layerHost.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
    self.layerHost.geometryFlipped = NO;
    self.layerHost.contentsScale = self.window.backingScaleFactor > 0 ? self.window.backingScaleFactor : 2.0;
    [containerLayer addSublayer:self.layerHost];

    self.hud = [[NativeHUD alloc] initWithFrame:root.bounds];
    self.hud.player = self;
    [root addSubview:self.hud positioned:NSWindowAbove relativeTo:self.videoContainer];

    NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
    [nc addObserver:self selector:@selector(onAppOrScreenChanged:) name:NSApplicationDidBecomeActiveNotification object:NSApp];
    [nc addObserver:self selector:@selector(onAppOrScreenChanged:) name:NSApplicationDidResignActiveNotification object:NSApp];
    [nc addObserver:self selector:@selector(onAppOrScreenChanged:) name:NSApplicationDidChangeScreenParametersNotification object:NSApp];

    [self installMonitors];
}

- (void)requestCloseFromUser {
    [self.hud finishTrackRename:NO];
    [self.hud.popover close];
    [self emitEvent:@{ @"type": @"close-requested" }];
}

- (BOOL)windowShouldClose:(NSWindow *)sender {
    if (sender == self.window) {
        [self requestCloseFromUser];
        return NO;
    }
    return YES;
}

- (void)windowWillMove:(NSNotification *)notification {
    self.windowMoving = YES;
    [self emitWindowStateForce:YES];
    self.windowMoving = NO;
}

- (void)windowDidMove:(NSNotification *)notification {
    [self emitWindowStateForce:NO];
    [self emitGeometryForce:NO];
}

- (void)windowWillStartLiveResize:(NSNotification *)notification {
    self.windowMoving = YES;
    if (!self.mpvFullscreen) beginAspectResize(self.window);
    [self emitWindowStateForce:YES];
    self.windowMoving = NO;
}

- (void)windowDidEndLiveResize:(NSNotification *)notification {
    endAspectResize();
    self.windowMoving = NO;
    [self syncLayerHostFrame];
    [self emitGeometryForce:YES];
    [self emitWindowStateForce:YES];
}

- (void)windowDidResize:(NSNotification *)notification {
    [self syncLayerHostFrame];
    [self emitGeometryForce:NO];
    [self emitWindowStateForce:NO];
}

- (void)windowDidChangeScreen:(NSNotification *)notification {
    if (self.mpvFullscreen && self.window.screen) {
        [self.window setFrame:self.window.screen.frame display:YES];
    }
    [self syncLayerHostFrame];
    [self emitGeometryForce:YES];
    [self emitWindowStateForce:YES];
}

- (void)windowDidChangeBackingProperties:(NSNotification *)notification {
    [self syncLayerHostFrame];
    [self emitGeometryForce:YES];
    [self emitWindowStateForce:YES];
}

- (void)windowDidMiniaturize:(NSNotification *)notification {
    [self syncPresentationOptions];
    [self emitWindowStateForce:YES];
}

- (void)windowDidDeminiaturize:(NSNotification *)notification {
    [self syncPresentationOptions];
    [self emitWindowStateForce:YES];
}

- (void)windowDidBecomeKey:(NSNotification *)notification {
    [self syncPresentationOptions];
    [self emitWindowStateForce:YES];
}

- (void)windowDidResignKey:(NSNotification *)notification {
    [self syncPresentationOptions];
    [self emitWindowStateForce:YES];
}

- (void)onAppOrScreenChanged:(NSNotification *)notification {
    if ([notification.name isEqualToString:NSApplicationDidChangeScreenParametersNotification] && self.mpvFullscreen && self.window.isVisible) {
        NSScreen *screen = self.window.screen ?: NSScreen.mainScreen;
        if (screen) [self.window setFrame:screen.frame display:YES];
        [self syncLayerHostFrame];
        [self emitGeometryForce:YES];
    }
    [self syncPresentationOptions];
    [self emitWindowStateForce:YES];
}

- (void)updateVideoAspect:(CGFloat)aspect {
    if (!isfinite(aspect) || aspect <= 0.1 || aspect > 10.0) return;
    if (fabs(aspect - playbackAspect) < 0.001) return;
    playbackAspect = aspect;
    NSWindow *win = self.window;
    if (!win) return;
    win.contentAspectRatio = NSMakeSize(aspect, 1);
    if (win.inLiveResize || self.fullscreenTransition || self.mpvFullscreen || !win.isVisible) return;
    NSRect frame = win.frame;
    NSRect visible = (win.screen ?: NSScreen.mainScreen).visibleFrame;
    CGFloat width = sqrt(frame.size.width * frame.size.height * aspect);
    width = MIN(width, MIN(visible.size.width, visible.size.height * aspect));
    width = round(MAX(width, minimumPlaybackSize(aspect).width));
    CGFloat height = round(width / aspect);
    NSRect target = NSMakeRect(round(NSMidX(frame) - width / 2), round(NSMidY(frame) - height / 2), width, height);
    if (!NSEqualRects(target, win.frame)) {
        [win setFrame:target display:YES];
        [self syncLayerHostFrame];
        [self emitGeometryForce:YES];
    }
}

- (void)setupRemoteCommands {
    if (self.remoteCommandTargets.count > 0) return;
    MPRemoteCommandCenter *cc = [MPRemoteCommandCenter sharedCommandCenter];
    NSMutableArray<NSArray *> *targets = [NSMutableArray array];
    __weak typeof(self) weakSelf = self;

    cc.playCommand.enabled = YES;
    id playToken = [cc.playCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        PlayerHostController *s = weakSelf;
        if (!s || !s.mediaSessionActive) return MPRemoteCommandHandlerStatusNoActionableNowPlayingItem;
        if (s.startupTransition) return MPRemoteCommandHandlerStatusCommandFailed;
        [s emitEvent:@{ @"type": @"set-paused", @"paused": @NO }];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    if (playToken) [targets addObject:@[cc.playCommand, playToken]];

    cc.pauseCommand.enabled = YES;
    id pauseToken = [cc.pauseCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        PlayerHostController *s = weakSelf;
        if (!s || !s.mediaSessionActive) return MPRemoteCommandHandlerStatusNoActionableNowPlayingItem;
        if (s.startupTransition) return MPRemoteCommandHandlerStatusCommandFailed;
        [s emitEvent:@{ @"type": @"set-paused", @"paused": @YES }];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    if (pauseToken) [targets addObject:@[cc.pauseCommand, pauseToken]];

    cc.togglePlayPauseCommand.enabled = YES;
    id toggleToken = [cc.togglePlayPauseCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        PlayerHostController *s = weakSelf;
        if (!s || !s.mediaSessionActive) return MPRemoteCommandHandlerStatusNoActionableNowPlayingItem;
        if (s.startupTransition) return MPRemoteCommandHandlerStatusCommandFailed;
        [s emitEvent:@{ @"type": @"toggle-pause" }];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    if (toggleToken) [targets addObject:@[cc.togglePlayPauseCommand, toggleToken]];

    cc.changePlaybackPositionCommand.enabled = self.seekable && !self.startupTransition;
    id seekToken = [cc.changePlaybackPositionCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        PlayerHostController *s = weakSelf;
        if (!s || !s.mediaSessionActive) return MPRemoteCommandHandlerStatusNoActionableNowPlayingItem;
        if (s.startupTransition || !s.seekable) return MPRemoteCommandHandlerStatusCommandFailed;
        if (![event isKindOfClass:MPChangePlaybackPositionCommandEvent.class]) {
            return MPRemoteCommandHandlerStatusCommandFailed;
        }
        double target = ((MPChangePlaybackPositionCommandEvent *)event).positionTime;
        if (!isfinite(target)) return MPRemoteCommandHandlerStatusCommandFailed;
        if (target < 0) target = 0;
        if (isfinite(s.duration) && s.duration > 0 && target > s.duration) target = s.duration;
        [s emitEvent:@{ @"type": @"seek-keyframes", @"positionSec": @(target) }];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    if (seekToken) [targets addObject:@[cc.changePlaybackPositionCommand, seekToken]];

    cc.skipForwardCommand.preferredIntervals = @[@10];
    cc.skipForwardCommand.enabled = self.seekable && !self.startupTransition;
    id fwdToken = [cc.skipForwardCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        PlayerHostController *s = weakSelf;
        if (!s || !s.mediaSessionActive) return MPRemoteCommandHandlerStatusNoActionableNowPlayingItem;
        if (s.startupTransition || !s.seekable) return MPRemoteCommandHandlerStatusCommandFailed;
        double interval = [event isKindOfClass:MPSkipIntervalCommandEvent.class]
            ? ((MPSkipIntervalCommandEvent *)event).interval : 10.0;
        if (!isfinite(interval) || interval <= 0) interval = 10.0;
        [s emitEvent:@{ @"type": @"seek-relative", @"deltaSec": @(interval) }];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    if (fwdToken) [targets addObject:@[cc.skipForwardCommand, fwdToken]];

    cc.skipBackwardCommand.preferredIntervals = @[@10];
    cc.skipBackwardCommand.enabled = self.seekable && !self.startupTransition;
    id backToken = [cc.skipBackwardCommand addTargetWithHandler:^MPRemoteCommandHandlerStatus(MPRemoteCommandEvent *event) {
        PlayerHostController *s = weakSelf;
        if (!s || !s.mediaSessionActive) return MPRemoteCommandHandlerStatusNoActionableNowPlayingItem;
        if (s.startupTransition || !s.seekable) return MPRemoteCommandHandlerStatusCommandFailed;
        double interval = [event isKindOfClass:MPSkipIntervalCommandEvent.class]
            ? ((MPSkipIntervalCommandEvent *)event).interval : 10.0;
        if (!isfinite(interval) || interval <= 0) interval = 10.0;
        [s emitEvent:@{ @"type": @"seek-relative", @"deltaSec": @(-interval) }];
        return MPRemoteCommandHandlerStatusSuccess;
    }];
    if (backToken) [targets addObject:@[cc.skipBackwardCommand, backToken]];

    self.remoteCommandTargets = targets;
}

- (void)teardownRemoteCommands {
    if (self.remoteCommandTargets.count == 0) return;
    for (NSArray *pair in self.remoteCommandTargets) {
        MPRemoteCommand *command = pair[0];
        id token = pair[1];
        [command removeTarget:token];
        command.enabled = NO;
    }
    self.remoteCommandTargets = nil;
}

- (void)syncAudioRoutingArbiter {
    // Signal active playback to macOS so AirPods Automatic Switching can move audio to this Mac
    // (the actual CoreAudio stream runs in the Seatbelt-sandboxed Lumex Player worker).
    BOOL wantAudioRouting = self.mediaSessionActive && !self.startupTransition && !self.paused && !self.muted && self.volume > 0.0;
    if (wantAudioRouting && !self.audioRoutingActive) {
        self.audioRoutingActive = YES;
        uint64_t gen = ++self.audioRoutingGeneration;
        __weak typeof(self) weakSelf = self;
        [[AVAudioRoutingArbiter sharedRoutingArbiter]
            beginArbitrationWithCategory:AVAudioRoutingArbitrationCategoryPlayback
                       completionHandler:^(BOOL defaultDeviceChanged, NSError * _Nullable error) {
            (void)defaultDeviceChanged;
            if (!error) return;
            dispatch_async(dispatch_get_main_queue(), ^{
                PlayerHostController *strongSelf = weakSelf;
                if (!strongSelf) return;
                if (strongSelf.audioRoutingGeneration == gen) {
                    strongSelf.audioRoutingActive = NO;
                }
            });
        }];
    } else if (!wantAudioRouting && self.audioRoutingActive) {
        self.audioRoutingActive = NO;
        self.audioRoutingGeneration++;
        [[AVAudioRoutingArbiter sharedRoutingArbiter] leaveArbitration];
    }
}

- (void)syncNowPlayingInfoForce:(BOOL)force {
    MPNowPlayingInfoCenter *center = [MPNowPlayingInfoCenter defaultCenter];
    if (!self.mediaSessionActive) {
        if (self.nowPlayingPublished || force) {
            center.nowPlayingInfo = nil;
            center.playbackState = MPNowPlayingPlaybackStateStopped;
            self.nowPlayingPublished = NO;
            self.nowPlayingActive = NO;
            self.nowPlayingSeekable = NO;
            self.nowPlayingRate = 0.0;
            self.nowPlayingDuration = 0.0;
            self.nowPlayingPosition = 0.0;
            self.nowPlayingUpdatedAt = 0.0;
            self.nowPlayingTitle = nil;
        }
        return;
    }

    BOOL isPlaying = !self.paused && !self.startupTransition;
    double rate = (isPlaying && !self.buffering && !self.seekLoading) ? 1.0 : 0.0;
    NSString *title = self.mediaTitle.length ? self.mediaTitle : @"Lumex";
    double duration = (isfinite(self.duration) && self.duration > 0) ? self.duration : 0.0;
    double position = (isfinite(self.position) && self.position >= 0) ? self.position : 0.0;
    BOOL seekable = self.seekable && !self.startupTransition;

    if (!self.nowPlayingPublished || seekable != self.nowPlayingSeekable) {
        MPRemoteCommandCenter *cc = [MPRemoteCommandCenter sharedCommandCenter];
        cc.changePlaybackPositionCommand.enabled = seekable;
        cc.skipForwardCommand.enabled = seekable;
        cc.skipBackwardCommand.enabled = seekable;
    }

    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    double expectedPos = self.nowPlayingPosition + MAX(0.0, now - self.nowPlayingUpdatedAt) * self.nowPlayingRate;
    BOOL drifted = fabs(position - expectedPos) > 1.5;
    BOOL changed = force || !self.nowPlayingPublished ||
        isPlaying != self.nowPlayingActive ||
        rate != self.nowPlayingRate ||
        fabs(duration - self.nowPlayingDuration) > 0.5 ||
        ![title isEqualToString:(self.nowPlayingTitle ?: @"")] ||
        drifted;
    if (!changed) return;

    NSMutableDictionary *info = [NSMutableDictionary dictionary];
    info[MPMediaItemPropertyTitle] = title;
    info[MPNowPlayingInfoPropertyMediaType] = @(MPNowPlayingInfoMediaTypeVideo);
    info[MPNowPlayingInfoPropertyPlaybackRate] = @(rate);
    info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = @1.0;
    info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = @(position);
    if (duration > 0) {
        info[MPMediaItemPropertyPlaybackDuration] = @(duration);
    }

    center.nowPlayingInfo = info;
    center.playbackState = isPlaying ? MPNowPlayingPlaybackStatePlaying : MPNowPlayingPlaybackStatePaused;

    self.nowPlayingPublished = YES;
    self.nowPlayingActive = isPlaying;
    self.nowPlayingSeekable = seekable;
    self.nowPlayingRate = rate;
    self.nowPlayingDuration = duration;
    self.nowPlayingPosition = position;
    self.nowPlayingUpdatedAt = now;
    self.nowPlayingTitle = title;
}

- (void)syncSystemMediaStateForce:(BOOL)force {
    [self syncAudioRoutingArbiter];
    [self syncNowPlayingInfoForce:force];
}

- (void)openWindowWithOptions:(NSDictionary *)options {
    [self ensureWindow];
    [self.hud finishTrackRename:NO];
    [self.hud.popover close];
    [self.hud hideUpNext];

    self.trackNames = nil;
    self.lastStats = nil;
    self.upNextArmedForEof = NO;
    self.seekPendingSince = 0;
    self.seekTarget = NAN;
    self.seekLoading = NO;
    self.startupTransition = YES;
    self.fullscreenTransition = NO;
    self.videoCovered = YES;
    self.position = 0;
    self.duration = 0;
    self.paused = YES;
    self.buffering = NO;
    self.trackList = @[];

    if ([options[@"title"] isKindOfClass:NSString.class]) {
        self.mediaTitle = options[@"title"];
    }
    if ([options[@"audioLanguage"] isKindOfClass:NSString.class] && [options[@"audioLanguage"] length] > 0) {
        self.originalLanguage = options[@"audioLanguage"];
    } else {
        self.originalLanguage = @"en";
    }
    BOOL wantFs = [options[@"fullscreen"] isKindOfClass:NSNumber.class] ? [options[@"fullscreen"] boolValue] : YES;
    self.mpvFullscreen = wantFs;
    [self styleWindowChrome];

    NSScreen *screen = self.window.screen ?: NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    if (screen) {
        NSRect target = wantFs ? screen.frame : windowedPlaybackFrame(screen);
        [self.window setFrame:target display:YES];
    }
    [self syncLayerHostFrame];
    [self.hud updateVideoCover];
    [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self syncPresentationOptions];
    [self.hud wake];

    self.mediaSessionActive = YES;
    self.nowPlayingPublished = NO;
    [self setupRemoteCommands];
    [self syncSystemMediaStateForce:YES];

    self.hasSentGeometry = NO;
    [self emitGeometryForce:YES];
    [self emitWindowStateForce:YES];
}

- (void)closeWindow {
    self.mediaSessionActive = NO;
    [self teardownRemoteCommands];
    [self syncSystemMediaStateForce:YES];
    if (!self.window) return;
    [self.hud finishTrackRename:NO];
    [self.hud.popover close];
    [self.hud hideUpNext];
    [self.hud setPlaybackCursorHidden:NO];
    self.mpvFullscreen = NO;
    self.fullscreenTransition = NO;
    self.startupTransition = NO;
    self.videoCovered = NO;
    self.upNextArmedForEof = NO;
    if (self.layerHost) {
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        self.layerHost.contextId = 0;
        [CATransaction commit];
    }
    NSApp.presentationOptions = NSApplicationPresentationDefault;
    [self.window orderOut:nil];
    [self emitWindowStateForce:YES];
}

- (void)attachSurface:(uint32_t)contextId width:(double)width height:(double)height scale:(double)scale {
    if (!self.window) [self ensureWindow];
    CGFloat backingScale = self.window.backingScaleFactor > 0 ? self.window.backingScaleFactor : 2.0;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.videoContainer.frame = self.window.contentView.bounds;
    // Recreate CALayerHost on context change (matches Chromium's DisplayCALayerTree::GotCAContextFrame)
    // so CoreAnimation always binds cleanly to the new remote CAContext.
    if (self.layerHost.contextId != contextId) {
        [self.layerHost removeFromSuperlayer];
        CALayerHost *fresh = [CALayerHost layer];
        fresh.anchorPoint = CGPointZero;
        fresh.position = CGPointZero;
        fresh.bounds = self.videoContainer.bounds;
        fresh.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
        fresh.geometryFlipped = NO;
        fresh.contentsScale = backingScale;
        fresh.contextId = contextId;
        [self.videoContainer.layer addSublayer:fresh];
        self.layerHost = fresh;
    } else {
        self.layerHost.anchorPoint = CGPointZero;
        self.layerHost.position = CGPointZero;
        self.layerHost.bounds = self.videoContainer.bounds;
        self.layerHost.contentsScale = backingScale;
    }
    [CATransaction commit];
    [CATransaction flush];
    // Push current window geometry so worker immediately matches the live host window.
    self.hasSentGeometry = NO;
    [self emitGeometryForce:YES];
    [self emitWindowStateForce:YES];
}

- (void)detachSurface {
    if (!self.layerHost) return;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.layerHost.contextId = 0;
    [CATransaction commit];
    [self emitWindowStateForce:YES];
}

- (void)focusWindow {
    if (!self.window) return;
    [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self syncPresentationOptions];
    [self emitWindowStateForce:YES];
}

- (void)setFullscreen:(BOOL)fullscreen {
    if (!self.window) return;
    if (fullscreen == self.mpvFullscreen) {
        [self emitWindowStateForce:YES];
        return;
    }
    NSScreen *screen = self.window.screen ?: NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    if (fullscreen) {
        if (self.window.isVisible) {
            self.savedWindowedFrame = self.window.frame;
            self.hasSavedWindowedFrame = YES;
        }
        self.mpvFullscreen = YES;
        self.fullscreenTransition = NO;
        [self styleWindowChrome];
        if (screen) [self.window setFrame:screen.frame display:YES];
        [self syncPresentationOptions];
    } else {
        self.mpvFullscreen = NO;
        self.fullscreenTransition = !self.startupTransition;
        NSApp.presentationOptions = NSApplicationPresentationDefault;
        [self styleWindowChrome];
        if (screen) {
            NSRect target = windowedPlaybackFrame(screen);
            [self.window setFrame:target display:YES];
        }
        if (playbackAspect > 0) {
            self.window.contentAspectRatio = NSMakeSize(playbackAspect, 1);
        }
    }
    [self syncLayerHostFrame];
    [self.hud setNeedsLayout:YES];
    [self.hud resumeDisplay];
    self.hasSentGeometry = NO;
    [self emitGeometryForce:YES];
    [self emitWindowStateForce:YES];
}

- (void)updateStatus:(NSDictionary *)status {
    if (![status isKindOfClass:NSDictionary.class]) return;
    if ([status[@"positionSec"] isKindOfClass:NSNumber.class]) self.position = [status[@"positionSec"] doubleValue];
    if ([status[@"durationSec"] isKindOfClass:NSNumber.class]) self.duration = [status[@"durationSec"] doubleValue];
    if ([status[@"paused"] isKindOfClass:NSNumber.class]) self.paused = [status[@"paused"] boolValue];
    if ([status[@"volume"] isKindOfClass:NSNumber.class]) self.volume = [status[@"volume"] doubleValue];
    if ([status[@"mute"] isKindOfClass:NSNumber.class]) self.muted = [status[@"mute"] boolValue];
    if ([status[@"seekable"] isKindOfClass:NSNumber.class]) self.seekable = [status[@"seekable"] boolValue];
    if ([status[@"buffering"] isKindOfClass:NSNumber.class]) self.buffering = [status[@"buffering"] boolValue];
    if ([status[@"starting"] isKindOfClass:NSNumber.class]) self.startupTransition = [status[@"starting"] boolValue];
    if ([status[@"fullscreenTransition"] isKindOfClass:NSNumber.class]) {
        self.fullscreenTransition = [status[@"fullscreenTransition"] boolValue];
    }
    if ([status[@"videoCovered"] isKindOfClass:NSNumber.class]) {
        self.videoCovered = [status[@"videoCovered"] boolValue];
    }
    if ([status[@"seekLoading"] isKindOfClass:NSNumber.class]) {
        self.seekLoading = [status[@"seekLoading"] boolValue];
    }
    if ([status[@"seekPending"] isKindOfClass:NSNumber.class]) {
        BOOL pending = [status[@"seekPending"] boolValue];
        if (!pending) {
            self.seekPendingSince = 0;
            self.seekTarget = NAN;
        } else if (self.seekPendingSince <= 0) {
            self.seekPendingSince = NSProcessInfo.processInfo.systemUptime;
        }
    }
    if ([status[@"seekTarget"] isKindOfClass:NSNumber.class]) {
        self.seekTarget = [status[@"seekTarget"] doubleValue];
    }
    if ([status[@"mediaTitle"] isKindOfClass:NSString.class]) self.mediaTitle = status[@"mediaTitle"];
    if ([status[@"audioTrack"] isKindOfClass:NSString.class]) self.audioTrack = status[@"audioTrack"];
    if ([status[@"subtitleTrack"] isKindOfClass:NSString.class]) self.subtitleTrack = status[@"subtitleTrack"];
    if ([status[@"subScale"] isKindOfClass:NSNumber.class]) self.subScale = [status[@"subScale"] doubleValue];
    if ([status[@"subBrightness"] isKindOfClass:NSNumber.class]) self.subBrightness = [status[@"subBrightness"] doubleValue];
    if ([status[@"subPos"] isKindOfClass:NSNumber.class]) self.subPos = [status[@"subPos"] doubleValue];
    if ([status[@"subYellow"] isKindOfClass:NSNumber.class]) self.subYellow = [status[@"subYellow"] boolValue];
    if ([status[@"subBackground"] isKindOfClass:NSNumber.class]) self.subBackground = [status[@"subBackground"] boolValue];
    if ([status[@"tracks"] isKindOfClass:NSArray.class]) self.trackList = status[@"tracks"];
    if ([status[@"videoAspect"] isKindOfClass:NSNumber.class]) {
        [self updateVideoAspect:[status[@"videoAspect"] doubleValue]];
    }
    // The screen's headroom moves while an HDR movie plays.
    if ([status[@"videoHDR"] isEqual:@YES]) [self emitGeometryForce:NO];
    if (self.hud) {
        [self.hud updateVideoCover];
        if (self.buffering || self.startupTransition || self.fullscreenTransition || self.seekLoading) {
            [self.hud resumeDisplay];
        }
    }
    [self syncSystemMediaStateForce:NO];
}

- (void)updateStats:(NSDictionary *)stats {
    if (![stats isKindOfClass:NSDictionary.class]) return;
    self.lastStats = stats;
    if (self.hud) {
        if (!self.hud.inspector.hidden) [self.hud.inspector updateWithStats:stats];
        if (self.hud.popover.shown && self.hud.popoverInspector) [self.hud.popoverInspector updateWithStats:stats];
    }
}

- (void)applyTrackNames:(NSArray *)list {
    if (![list isKindOfClass:NSArray.class] || list.count > 256) return;
    NSMutableDictionary *names = [NSMutableDictionary new];
    for (NSDictionary *entry in list) {
        if (![entry isKindOfClass:NSDictionary.class] || ![@[@"audio", @"sub"] containsObject:entry[@"type"] ?: @""]) continue;
        if (![entry[@"id"] isKindOfClass:NSNumber.class] || ![entry[@"name"] isKindOfClass:NSString.class]) continue;
        double v = [entry[@"id"] doubleValue];
        if (!isfinite(v) || v < 0 || floor(v) != v) continue;
        NSString *name = BoundedText(entry[@"name"], 80);
        if (name.length) names[[NSString stringWithFormat:@"%@:%lld", entry[@"type"], (long long)v]] = name;
    }
    self.trackNames = names;
    [self.hud refreshTrackNames];
}

- (void)applySkipPrompt:(NSString *)kind label:(NSString *)label {
    NSSet *kinds = [NSSet setWithObjects:@"intro", @"credits", @"up-next", @"notice", @"none", nil];
    if (!kind || ![kinds containsObject:kind]) return;
    NSString *cleanLabel = label ?: @"";
    if (cleanLabel.length > 80) cleanLabel = [cleanLabel substringToIndex:80];
    [self.hud setSkipPrompt:[kind isEqualToString:@"none"] ? nil : kind label:cleanLabel];
}

- (void)applyUpNext:(NSDictionary *)params {
    if (![params isKindOfClass:NSDictionary.class]) return;
    if ([params[@"armEof"] isKindOfClass:NSNumber.class]) {
        self.upNextArmedForEof = [params[@"armEof"] boolValue];
    }
    BOOL visible = [params[@"visible"] isKindOfClass:NSNumber.class] && [params[@"visible"] boolValue];
    if (!visible) {
        [self.hud hideUpNext];
        return;
    }
    NSArray *rawItems = [params[@"items"] isKindOfClass:NSArray.class] ? params[@"items"] : nil;
    if (!rawItems || rawItems.count == 0 || rawItems.count > 6) return;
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
    if (sanitized.count == 0) return;
    BOOL ended = [params[@"ended"] isKindOfClass:NSNumber.class] && [params[@"ended"] boolValue];
    NSInteger autoplaySec = [params[@"autoplaySec"] isKindOfClass:NSNumber.class]
        ? MAX(0, MIN(30, [params[@"autoplaySec"] integerValue])) : 0;
    self.upNextArmedForEof = YES;
    [self.hud setUpNextItems:sanitized ended:ended autoplaySec:autoplaySec];
    if (self.window && !self.window.isVisible) {
        [self.window makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
        [self syncPresentationOptions];
        [self emitWindowStateForce:YES];
    }
}

- (void)applyUpNextPoster:(NSString *)itemId imageData:(NSData *)data {
    if (!itemId.length || itemId.length > 16 || data.length == 0 || data.length > 64 * 1024) return;
    [self.hud setUpNextPoster:itemId imageData:data];
}

- (void)applyRemoteQuality:(BOOL)enabled quality:(NSString *)quality {
    self.remoteQualityEnabled = enabled;
    self.remoteQuality = quality.length ? quality : @"original";
    [self.hud updateRemoteQuality];
}

- (void)applyRemoteConnection:(NSDictionary *)params {
    if (![params isKindOfClass:NSDictionary.class]) return;
    NSNumber *visible = [params[@"visible"] isKindOfClass:NSNumber.class] ? params[@"visible"] : nil;
    if (!visible || !visible.boolValue) {
        self.remoteHost = self.remoteConnection = nil;
        [self.hud updateRemoteConnection];
        return;
    }
    NSString *host = [params[@"host"] isKindOfClass:NSString.class] ? params[@"host"] : nil;
    NSString *status = [params[@"status"] isKindOfClass:NSString.class] ? params[@"status"] : nil;
    id bits = params[@"bitsPerSecond"], latency = params[@"latencyMs"];
    double bitsValue = [bits isKindOfClass:NSNumber.class] ? [bits doubleValue] : NAN;
    double latencyValue = [latency isKindOfClass:NSNumber.class] ? [latency doubleValue] : NAN;
    BOOL reconnecting = [status isEqualToString:@"reconnecting"];
    char hostText[REMOTE_HOST_TEXT_BYTES], connectionText[REMOTE_CONNECTION_TEXT_BYTES];
    if (host.length > 1000 || (!reconnecting && ![status isEqualToString:@"connected"])
        || (bits && ![bits isKindOfClass:NSNumber.class]) || (latency && ![latency isKindOfClass:NSNumber.class])
        || !remoteNumberValid(bitsValue, REMOTE_MAX_BITS_PER_SECOND) || !remoteNumberValid(latencyValue, REMOTE_MAX_LATENCY_MS)
        || !remoteHostText(hostText, host.UTF8String)) {
        return;
    }
    remoteConnectionText(connectionText, reconnecting, bitsValue, latencyValue);
    self.remoteHost = [NSString stringWithUTF8String:hostText];
    self.remoteConnection = [NSString stringWithUTF8String:connectionText];
    [self.hud updateRemoteConnection];
}

- (void)teardown {
    [self closeWindow];
    [self removeMonitors];
    [NSNotificationCenter.defaultCenter removeObserver:self];
    self.eventCallback = NULL;
    [self.hud removeFromSuperview];
    self.hud = nil;
    self.layerHost = nil;
    self.videoContainer = nil;
    if (self.window) {
        self.window.delegate = nil;
        [self.window close];
        self.window = nil;
    }
}

@end

#ifndef LUMEX_PLAYER_HOST_NO_C_API

static PlayerHostController *g_controller = nil;

bool lumex_player_host_init(LumexPlayerHostEventCallback cb) {
    runOnMainSync(^{
        if (!g_controller) g_controller = [PlayerHostController new];
        g_controller.eventCallback = cb;
    });
    return true;
}

void lumex_player_host_open_window(const char *options_json) {
    NSDictionary *opts = parseJsonObject(options_json) ?: @{};
    runOnMainSync(^{
        if (!g_controller) g_controller = [PlayerHostController new];
        [g_controller openWindowWithOptions:opts];
    });
}

void lumex_player_host_close_window(void) {
    runOnMainSync(^{
        [g_controller closeWindow];
    });
}

void lumex_player_host_attach_surface(uint32_t context_id, double width, double height, double scale) {
    runOnMainSync(^{
        [g_controller attachSurface:context_id width:width height:height scale:scale];
    });
}

void lumex_player_host_detach_surface(void) {
    runOnMainSync(^{
        [g_controller detachSurface];
    });
}

void lumex_player_host_focus_window(void) {
    runOnMainSync(^{
        [g_controller focusWindow];
    });
}

void lumex_player_host_set_fullscreen(bool fullscreen) {
    runOnMainSync(^{
        [g_controller setFullscreen:fullscreen ? YES : NO];
    });
}

char *lumex_player_host_get_window_state(void) {
    __block char *out = NULL;
    runOnMainSync(^{
        NSDictionary *state = g_controller ? [g_controller currentWindowStateDictionary] : @{};
        NSData *json = [NSJSONSerialization dataWithJSONObject:state options:0 error:nil];
        if (json) {
            out = (char *)malloc(json.length + 1);
            if (out) {
                memcpy(out, json.bytes, json.length);
                out[json.length] = '\0';
            }
        }
    });
    return out;
}

void lumex_player_host_update_status(const char *status_json) {
    NSDictionary *status = parseJsonObject(status_json);
    if (!status) return;
    runOnMainSync(^{
        [g_controller updateStatus:status];
    });
}

void lumex_player_host_update_stats(const char *stats_json) {
    NSDictionary *stats = parseJsonObject(stats_json);
    if (!stats) return;
    runOnMainSync(^{
        [g_controller updateStats:stats];
    });
}

void lumex_player_host_set_track_names(const char *names_json) {
    if (!names_json) return;
    NSData *data = [NSData dataWithBytes:names_json length:strlen(names_json)];
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![parsed isKindOfClass:NSArray.class]) return;
    runOnMainSync(^{
        [g_controller applyTrackNames:(NSArray *)parsed];
    });
}

void lumex_player_host_set_skip_prompt(const char *kind, const char *label) {
    NSString *kindStr = kind ? [NSString stringWithUTF8String:kind] : @"none";
    NSString *labelStr = label ? [NSString stringWithUTF8String:label] : @"";
    runOnMainSync(^{
        [g_controller applySkipPrompt:kindStr label:labelStr];
    });
}

void lumex_player_host_set_up_next(const char *payload_json) {
    NSDictionary *payload = parseJsonObject(payload_json);
    if (!payload) return;
    runOnMainSync(^{
        [g_controller applyUpNext:payload];
    });
}

void lumex_player_host_set_up_next_poster(const char *item_id, const uint8_t *bytes, size_t length) {
    if (!item_id || !bytes || length == 0) return;
    NSString *idStr = [NSString stringWithUTF8String:item_id];
    NSData *data = [NSData dataWithBytes:bytes length:length];
    runOnMainSync(^{
        [g_controller applyUpNextPoster:idStr imageData:data];
    });
}

void lumex_player_host_set_remote_quality(bool enabled, const char *quality) {
    NSString *q = quality ? [NSString stringWithUTF8String:quality] : @"original";
    runOnMainSync(^{
        [g_controller applyRemoteQuality:enabled ? YES : NO quality:q];
    });
}

void lumex_player_host_set_remote_connection(const char *state_json) {
    NSDictionary *state = parseJsonObject(state_json);
    if (!state) return;
    runOnMainSync(^{
        [g_controller applyRemoteConnection:state];
    });
}

void lumex_player_host_destroy(void) {
    runOnMainSync(^{
        [g_controller teardown];
        g_controller = nil;
    });
}

#endif
