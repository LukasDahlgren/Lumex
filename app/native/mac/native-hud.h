// Included by main.m only; part of its single translation unit.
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
