// Included by main.m only; part of its single translation unit.
// Native controls are siblings of mpv's Metal surface in the same window.
@interface UpNextCardView : NSView
@property (copy) NSString *itemId;
@property BOOL isEpisode;
@property NSInteger cardIndex;
@property (nonatomic) BOOL highlighted;
@property NSView *posterFrame;
@property NSView *posterImageView;
@property NSImageView *placeholderIcon;
@property NSTextField *episodeBadge;
@property NSView *playBadge;
@property NSView *countdownTrack;
@property NSView *countdownFill;
@property NSTextField *titleLabel;
@property NSTextField *subtitleLabel;
@property (copy) void (^onSelect)(NSInteger index);
- (void)setPosterImage:(NSImage *)image;
- (void)setCountdownFraction:(double)fraction visible:(BOOL)visible;
@end

@implementation UpNextCardView
- (instancetype)initWithFrame:(NSRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.wantsLayer = YES;
        self.layer.cornerRadius = 10;
        self.layer.masksToBounds = YES;
        self.layer.borderWidth = 1;
        self.layer.borderColor = NSColor.clearColor.CGColor;
        self.layer.backgroundColor = [NSColor colorWithWhite:1 alpha:0.03].CGColor;

        self.posterFrame = [[NSView alloc] initWithFrame:NSZeroRect];
        self.posterFrame.wantsLayer = YES;
        self.posterFrame.layer.cornerRadius = 7;
        self.posterFrame.layer.masksToBounds = YES;
        self.posterFrame.layer.backgroundColor = [NSColor colorWithWhite:0.10 alpha:0.92].CGColor;
        [self addSubview:self.posterFrame];

        self.posterImageView = [[NSView alloc] initWithFrame:NSZeroRect];
        self.posterImageView.wantsLayer = YES;
        self.posterImageView.layer.contentsGravity = kCAGravityResizeAspectFill;
        self.posterImageView.layer.masksToBounds = YES;
        self.posterImageView.hidden = YES;
        [self.posterFrame addSubview:self.posterImageView];

        self.placeholderIcon = [[NSImageView alloc] initWithFrame:NSZeroRect];
        self.placeholderIcon.image = [NSImage imageWithSystemSymbolName:@"film" accessibilityDescription:@""];
        self.placeholderIcon.contentTintColor = [NSColor colorWithWhite:1 alpha:0.28];
        self.placeholderIcon.imageScaling = NSImageScaleProportionallyDown;
        [self.posterFrame addSubview:self.placeholderIcon];

        self.episodeBadge = [NSTextField labelWithString:@"NEXT"];
        self.episodeBadge.wantsLayer = YES;
        self.episodeBadge.font = [NSFont systemFontOfSize:9.5 weight:NSFontWeightBold];
        self.episodeBadge.textColor = [NSColor colorWithWhite:0.96 alpha:1];
        self.episodeBadge.alignment = NSTextAlignmentCenter;
        self.episodeBadge.layer.backgroundColor = [NSColor colorWithWhite:0.06 alpha:0.78].CGColor;
        self.episodeBadge.layer.borderWidth = 1;
        self.episodeBadge.layer.borderColor = [NSColor colorWithWhite:1 alpha:0.24].CGColor;
        self.episodeBadge.hidden = YES;
        [self.posterFrame addSubview:self.episodeBadge];

        self.playBadge = [[NSView alloc] initWithFrame:NSZeroRect];
        self.playBadge.wantsLayer = YES;
        self.playBadge.layer.backgroundColor = [NSColor colorWithWhite:0.06 alpha:0.70].CGColor;
        self.playBadge.layer.borderWidth = 1;
        self.playBadge.layer.borderColor = [NSColor colorWithWhite:1 alpha:0.28].CGColor;
        self.playBadge.hidden = YES;
        NSImageView *playGlyph = [[NSImageView alloc] initWithFrame:NSZeroRect];
        playGlyph.image = [NSImage imageWithSystemSymbolName:@"play.fill" accessibilityDescription:@"Play"];
        playGlyph.contentTintColor = [NSColor colorWithWhite:0.96 alpha:1];
        playGlyph.imageScaling = NSImageScaleProportionallyDown;
        playGlyph.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [self.playBadge addSubview:playGlyph];
        [self.posterFrame addSubview:self.playBadge];

        self.countdownTrack = [[NSView alloc] initWithFrame:NSZeroRect];
        self.countdownTrack.wantsLayer = YES;
        self.countdownTrack.layer.backgroundColor = [NSColor colorWithWhite:1 alpha:0.32].CGColor;
        self.countdownTrack.hidden = YES;
        self.countdownFill = [[NSView alloc] initWithFrame:NSZeroRect];
        self.countdownFill.wantsLayer = YES;
        self.countdownFill.layer.backgroundColor = [NSColor colorWithWhite:0.96 alpha:0.96].CGColor;
        [self.countdownTrack addSubview:self.countdownFill];
        [self.posterFrame addSubview:self.countdownTrack];

        self.titleLabel = [NSTextField labelWithString:@""];
        self.titleLabel.font = [NSFont systemFontOfSize:12.5 weight:NSFontWeightSemibold];
        self.titleLabel.textColor = [NSColor colorWithWhite:0.96 alpha:1];
        self.titleLabel.lineBreakMode = NSLineBreakByTruncatingTail;
        [self addSubview:self.titleLabel];

        self.subtitleLabel = [NSTextField labelWithString:@""];
        self.subtitleLabel.font = [NSFont systemFontOfSize:11 weight:NSFontWeightRegular];
        self.subtitleLabel.textColor = [NSColor colorWithWhite:0.70 alpha:1];
        self.subtitleLabel.lineBreakMode = NSLineBreakByTruncatingTail;
        [self addSubview:self.subtitleLabel];
    }
    return self;
}
- (void)setPosterImage:(NSImage *)image {
    if (!image) {
        self.posterImageView.layer.contents = nil;
        self.posterImageView.hidden = YES;
        self.placeholderIcon.hidden = NO;
        return;
    }
    self.posterImageView.layer.contents = image;
    self.posterImageView.hidden = NO;
    self.placeholderIcon.hidden = YES;
}
- (void)setHighlighted:(BOOL)highlighted {
    _highlighted = highlighted;
    self.layer.backgroundColor = [NSColor colorWithWhite:1 alpha:highlighted ? 0.13 : 0.03].CGColor;
    CGFloat rimAlpha = highlighted ? 0.34 : (self.isEpisode ? 0.16 : 0.0);
    self.layer.borderColor = [NSColor colorWithWhite:1 alpha:rimAlpha].CGColor;
    self.playBadge.hidden = !highlighted;
    self.subtitleLabel.textColor = [NSColor colorWithWhite:highlighted ? 0.84 : 0.66 alpha:1];
}
- (void)setCountdownFraction:(double)fraction visible:(BOOL)visible {
    if (self.countdownTrack.hidden != !visible) self.countdownTrack.hidden = !visible;
    if (!visible) return;
    CGFloat w = self.countdownTrack.bounds.size.width;
    CGFloat h = self.countdownTrack.bounds.size.height;
    CGFloat fillW = round(w * MIN(1.0, MAX(0.0, fraction)));
    NSRect nextFrame = NSMakeRect(0, 0, fillW, h);
    if (!NSEqualRects(self.countdownFill.frame, nextFrame)) {
        self.countdownFill.frame = nextFrame;
    }
}
- (void)layout {
    [super layout];
    CGFloat w = self.bounds.size.width, h = self.bounds.size.height;
    CGFloat pad = 6;
    CGFloat textH = 38;
    CGFloat posterY = pad + textH + 6;
    CGFloat posterH = MAX(32, h - posterY - pad);
    CGFloat posterW = MAX(24, w - pad * 2);
    self.posterFrame.frame = NSMakeRect(pad, posterY, posterW, posterH);
    self.posterImageView.frame = self.posterFrame.bounds;
    CGFloat iconS = MIN(26, posterW * 0.3);
    self.placeholderIcon.frame = NSMakeRect(round((posterW - iconS) / 2), round((posterH - iconS) / 2), iconS, iconS);
    self.episodeBadge.frame = NSMakeRect(6, MAX(0, posterH - 24), 44, 18);
    self.episodeBadge.layer.cornerRadius = 9;
    CGFloat playD = 34;
    self.playBadge.frame = NSMakeRect(round((posterW - playD) / 2), round((posterH - playD) / 2), playD, playD);
    self.playBadge.layer.cornerRadius = playD / 2;
    if (self.playBadge.subviews.firstObject) {
        self.playBadge.subviews.firstObject.frame = NSMakeRect(10, 9, playD - 18, playD - 18);
    }
    self.countdownTrack.frame = NSMakeRect(0, 0, posterW, 3.5);
    self.titleLabel.frame = NSMakeRect(pad, pad + 18, posterW, 18);
    self.subtitleLabel.frame = NSMakeRect(pad, pad, posterW, 16);
}
- (void)mouseUp:(NSEvent *)event {
    NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
    if (NSPointInRect(pt, self.bounds) && self.onSelect) {
        self.onSelect(self.cardIndex);
    }
}
@end

/** A track row in the Audio or Subtitles list. Right-click (or Control-click) renames it. */
@interface TrackRowButton : NSButton
@property (copy) NSString *parsedLabel; // the label Lumex made from the movie's own metadata
@property (copy) NSString *trackTitle;
@end
@implementation TrackRowButton
- (void)rightMouseDown:(NSEvent *)event { [NSApp sendAction:@selector(renameTrack:) to:self.target from:self]; }
- (void)mouseDown:(NSEvent *)event {
    if (event.modifierFlags & NSEventModifierFlagControl) [self rightMouseDown:event];
    else [super mouseDown:event];
}
@end

@interface NativeHUD : NSView <NSPopoverDelegate, NSTextFieldDelegate>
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
@property NSButton *qualityButton;
@property BOOL showingCustomQuality;
@property NSInteger customBitrateMbps;
@property NSInteger customBitrateDraftMbps;
@property NSTextField *qualityBitrateLabel;
@property NSButton *qualityApplyButton;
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
@property (weak) NSStackView *trackChoices;   // the rows of the open track list
@property (weak) TrackRowButton *renamingRow; // the row under renameField
@property NSTextField *renameField;           // set only while a track is being renamed
@property NSArray<NSSlider *> *pictureSliders;
@property NSArray<NSTextField *> *pictureLabels;
@property NSTextField *subtitlePositionLabel;
@property BOOL showAllAudioTracks;
@property BOOL showAllSubtitleTracks;
// The Subtitles popover shows its Settings view (size, text color, dark background).
@property BOOL showingSubtitleSettings;
@property NSTextField *subtitleSizeLabel;
@property NSTimeInterval activity;
@property BOOL pointerActivity;
@property BOOL ownsHiddenCursor;
@property NSTimeInterval statsUpdated;
@property CADisplayLink *displayLink API_AVAILABLE(macos(14.0));
@property BOOL displayLinkHighRate;
@property BOOL displayLinkRateConfigured;
@property BOOL hudFading;
@property NSImage *iconMute;
@property NSImage *iconUnmute;
@property NSImage *iconPlay;
@property NSImage *iconPause;
@property NSInteger lastMutedState;
@property NSInteger lastPausedState;
@property NSInteger lastClockSec;
@property NSInteger lastRemainingSec;
@property (copy) NSString *lastMediaTitle;
@property BOOL lastScrubHover;
@property BOOL lastVolumeHover;
// Skip Intro / Skip Credits / Up Next, or a short notice from Lumex. Lumex decides when it applies;
// the pill shows for a few seconds, then only with the rest of the HUD. S activates it.
@property CinemaMaterialPanel *skipPanel;
@property NSButton *skipButton;
@property NSString *skipKind;
@property NSString *skipLabel;
@property NSTimeInterval skipShownAt;
@property CinemaSelectionGlass *seekFlashPanel;
@property NSImageView *seekFlashIcon;
@property NSInteger seekFlashToken;
// In-player Up Next row: slides up over the bottom at credits or EOF.
@property (nonatomic) BOOL upNextVisible;
@property BOOL upNextEnded;
@property BOOL upNextAutoplay;
@property BOOL upNextFired;
@property NSTimeInterval upNextAutoplayTotal;
@property NSTimeInterval upNextAutoplayStartedAt;
@property NSInteger upNextSelected;
@property NSPoint upNextLastMouse;
@property CinemaMaterialPanel *upNextPanel;
@property NSTextField *upNextHeaderLabel;
@property NSButton *upNextCancelButton;
@property NSButton *upNextCloseButton;
@property NSMutableArray<UpNextCardView *> *upNextCardViews;
@property NSMutableDictionary<NSString *, NSImage *> *upNextPosters;
- (void)wake;
- (void)resumeDisplay;
- (void)refresh;
- (void)updateVideoCover;
- (void)toggleInspector;
- (void)setSkipPrompt:(NSString *)kind label:(NSString *)label;
- (BOOL)activateSkipPrompt;
- (void)flashSeekDirection:(NSInteger)direction;
- (void)setUpNextItems:(NSArray<NSDictionary *> *)items ended:(BOOL)ended autoplaySec:(NSInteger)autoplaySec;
- (void)hideUpNext;
- (void)setUpNextPoster:(NSString *)itemId imageData:(NSData *)data;
- (void)moveUpNextSelection:(NSInteger)delta;
- (void)activateSelectedUpNext;
- (void)cancelUpNextAutoplay;
- (void)refreshTrackNames;
- (void)finishTrackRename:(BOOL)save;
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
        self.iconMute = [NSImage imageWithSystemSymbolName:@"speaker.slash" accessibilityDescription:@"Unmute"];
        self.iconUnmute = [NSImage imageWithSystemSymbolName:@"speaker.wave.2" accessibilityDescription:@"Mute"];
        self.iconPlay = [NSImage imageWithSystemSymbolName:@"play.fill" accessibilityDescription:@"Play"];
        self.iconPause = [NSImage imageWithSystemSymbolName:@"pause.fill" accessibilityDescription:@"Pause"];
        self.lastMutedState = -1;
        self.lastPausedState = -1;
        self.lastClockSec = -1;
        self.lastRemainingSec = -2;
        self.lastMediaTitle = @"";
        [self button:@"Back 10 seconds" symbol:@"gobackward.10" action:@selector(back:) in:self.transport].frame = NSMakeRect(5, 5, 44, 40);
        self.play = [self button:@"Play / Pause" symbol:nil action:@selector(pause:) in:self.transport];
        self.play.image = self.iconPause;
        self.play.imagePosition = NSImageOnly;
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
        self.muteButton = [self button:@"Mute" symbol:nil action:@selector(mute:) in:self.volumePanel.content];
        self.muteButton.image = self.iconUnmute;
        self.muteButton.imagePosition = NSImageOnly;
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
        self.qualityButton = [self button:@"Quality" symbol:@"slider.horizontal.3" action:@selector(showQualityPopover:) in:self.trackPanel.content];
        self.qualityButton.tag = 4;
        self.qualityButton.hidden = YES;
        self.customBitrateMbps = 40;
        self.customBitrateDraftMbps = 40;
        self.infoButton = [self button:@"Playback info" symbol:@"info.circle" action:@selector(showInspectorPopover:) in:self.trackPanel.content];
        self.infoButton.tag = 3;
        self.skipPanel = [CinemaMaterialPanel new];
        self.skipPanel.hidden = YES;
        [self addSubview:self.skipPanel];
        self.skipButton = [self button:@"Skip" symbol:nil action:@selector(skipPressed:) in:self.skipPanel.content];
        self.upNextPanel = [CinemaMaterialPanel new];
        self.upNextPanel.hidden = YES;
        self.upNextPanel.cornerRadius = 16;
        [self addSubview:self.upNextPanel];
        self.upNextHeaderLabel = [NSTextField labelWithString:@"Up Next"];
        self.upNextHeaderLabel.font = [NSFont systemFontOfSize:14 weight:NSFontWeightSemibold];
        self.upNextHeaderLabel.textColor = [NSColor colorWithWhite:0.96 alpha:1];
        self.upNextHeaderLabel.lineBreakMode = NSLineBreakByTruncatingTail;
        [self.upNextPanel.content addSubview:self.upNextHeaderLabel];
        self.upNextCancelButton = [NSButton buttonWithTitle:@"Cancel" target:self action:@selector(upNextCancelPressed:)];
        self.upNextCancelButton.bordered = NO;
        self.upNextCancelButton.wantsLayer = YES;
        self.upNextCancelButton.font = [NSFont systemFontOfSize:12 weight:NSFontWeightMedium];
        self.upNextCancelButton.contentTintColor = [NSColor colorWithWhite:0.86 alpha:1];
        self.upNextCancelButton.layer.backgroundColor = [NSColor colorWithWhite:1 alpha:0.08].CGColor;
        self.upNextCancelButton.layer.borderWidth = 1;
        self.upNextCancelButton.layer.borderColor = [NSColor colorWithWhite:1 alpha:0.16].CGColor;
        self.upNextCancelButton.hidden = YES;
        [self.upNextCancelButton setAccessibilityLabel:@"Cancel autoplay"];
        [self.upNextPanel.content addSubview:self.upNextCancelButton];
        self.upNextCloseButton = [NSButton buttonWithTitle:@"Close" target:self action:@selector(upNextClosePressed:)];
        self.upNextCloseButton.bordered = NO;
        self.upNextCloseButton.wantsLayer = YES;
        self.upNextCloseButton.image = [NSImage imageWithSystemSymbolName:@"xmark" accessibilityDescription:@"Close"];
        self.upNextCloseButton.imagePosition = NSImageLeading;
        self.upNextCloseButton.symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:11 weight:NSFontWeightSemibold];
        self.upNextCloseButton.font = [NSFont systemFontOfSize:12 weight:NSFontWeightSemibold];
        self.upNextCloseButton.contentTintColor = [NSColor colorWithWhite:0.95 alpha:1];
        self.upNextCloseButton.layer.backgroundColor = [NSColor colorWithWhite:1 alpha:0.10].CGColor;
        self.upNextCloseButton.layer.borderWidth = 1;
        self.upNextCloseButton.layer.borderColor = [NSColor colorWithWhite:1 alpha:0.18].CGColor;
        self.upNextCloseButton.toolTip = @"Stop and mark watched";
        [self.upNextCloseButton setAccessibilityLabel:@"Stop and mark watched"];
        [self.upNextPanel.content addSubview:self.upNextCloseButton];
        self.upNextCardViews = [NSMutableArray new];
        self.upNextPosters = [NSMutableDictionary new];
        self.upNextLastMouse = NSMakePoint(-1, -1);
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
    if (!self.window) {
        [self setPlaybackCursorHidden:NO];
        [self.volumeTimer invalidate];
        self.volumeTimer = nil;
    }
    if (@available(macOS 14.0, *)) {
        [self.displayLink invalidate]; self.displayLink = nil;
        self.displayLinkRateConfigured = NO;
        if (self.window) {
            self.displayLink = [self displayLinkWithTarget:self selector:@selector(displayFrame:)];
            [self applyDisplayLinkHighRate:[self needsHighFrameRateAtNow:NSProcessInfo.processInfo.systemUptime]];
            [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
        }
    }
}
- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [_volumeTimer invalidate];
    if (_ownsHiddenCursor) [NSCursor unhide];
}
- (void)displayFrame:(id)sender { [self refresh]; }
- (void)applyDisplayLinkHighRate:(BOOL)highRate {
    if (@available(macOS 14.0, *)) {
        if (!self.displayLink) return;
        if (self.displayLinkRateConfigured && highRate == self.displayLinkHighRate) return;
        self.displayLinkHighRate = highRate;
        self.displayLinkRateConfigured = YES;
        self.displayLink.preferredFrameRateRange = highRate
            ? CAFrameRateRangeMake(30, 144, 144)
            : CAFrameRateRangeMake(10, 30, 20);
    }
}
- (BOOL)needsHighFrameRateAtNow:(NSTimeInterval)now {
    if (self.dropProgress > 0 || self.transportLoading || self.springOutPending) return YES;
    if (self.scrub.userTracking || self.volumeSlider.userTracking || self.volumeTimer != nil) return YES;
    if (self.upNextVisible && self.upNextAutoplay && !self.upNextFired) return YES;
    Prototype *p = self.player;
    if (p.buffering || p.startupTransition || p.fullscreenTransition || p.seekLoading) return YES;
    if (!self.bottom.hidden && !self.upNextVisible) {
        if (self.hudFading) return YES;
        if (self.pointerActivity && (now - self.activity) < 0.25) return YES;
    }
    return NO;
}
/** The display link pauses once the HUD is hidden and idle; any activity or loading resumes it. */
- (void)resumeDisplay {
    if (@available(macOS 14.0, *)) { if (self.displayLink.paused) self.displayLink.paused = NO; }
}
- (BOOL)displaySettled {
    Prototype *p = self.player;
    if (self.upNextVisible) return !self.upNextAutoplay || self.upNextFired;
    if (!self.transport.hidden || self.transportLoading || self.dropProgress > 0) return NO;
    if (p.buffering || p.startupTransition || p.fullscreenTransition || p.seekLoading) return NO;
    if (!self.skipPanel.hidden) return NO;
    return self.inspector.hidden && !self.popover.shown && !self.scrub.userTracking
        && !self.volumeSlider.userTracking && self.volumeTimer == nil;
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
    if (loading) { [self resumeDisplay]; [self applyDisplayLinkHighRate:YES]; }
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
- (void)tickDropsAtNow:(NSTimeInterval)now {
    if (!self.transportLoading && self.dropProgress <= 0 && self.loadingDrops.firstObject.hidden) {
        self.dropTickAt = now;
        return;
    }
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
    BOOL showQuality = self.player.remoteQualityEnabled;
    self.qualityButton.hidden = !showQuality;
    NSMutableArray<NSView *> *trackButtons = [NSMutableArray arrayWithCapacity:4];
    for (NSNumber *tagNum in (showQuality ? @[@1, @2, @4, @3] : @[@1, @2, @3])) {
        NSView *btn = [self.trackPanel.content viewWithTag:tagNum.integerValue];
        if (btn) [trackButtons addObject:btn];
    }
    CGFloat trackW = (4 + trackButtons.count * 32) * scale;
    self.mediaLabel.frame = NSMakeRect(0,38*scale,MAX(0,b-(trackW + 82*scale)),32*scale);
    self.mediaLabel.font = [NSFont systemFontOfSize:20*scale weight:NSFontWeightSemibold];
    self.clock.frame = NSMakeRect(8*scale,8*scale,52*scale,12*scale);
    self.remaining.frame = NSMakeRect(MAX(0,b-60*scale),8*scale,52*scale,12*scale);
    self.clock.font = self.remaining.font = [NSFont monospacedDigitSystemFontOfSize:9*scale weight:NSFontWeightMedium];
    self.clock.textColor = self.remaining.textColor = [NSColor colorWithWhite:0.66 alpha:1];
    // Speaker circle, an 8pt gap, then the track pill at the right edge of the column.
    self.trackPanel.frame = NSMakeRect(MAX(0,b-trackW),38*scale,trackW,30*scale);
    self.trackPanel.cornerRadius = 15*scale;
    for (NSUInteger slot = 0; slot < trackButtons.count; slot++) {
        NSView *v = trackButtons[slot];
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
    CGFloat cardH = MIN(self.inspector.preferredHeight, maxCardH);
    self.inspector.frame = NSMakeRect(MAX(inset, barRight - cardW), MAX(inset, h - titleInset - inset - cardH), cardW, cardH);
    // The skip pill sits right-aligned just above the timeline column.
    CGFloat skipH = 38*scale;
    CGFloat skipW = MAX(132*scale, ceil(self.skipButton.attributedTitle.size.width) + 40*scale);
    self.skipPanel.frame = NSMakeRect(MAX(inset, barRight - skipW), NSMaxY(self.bottom.frame) + 12*scale, skipW, skipH);
    self.skipPanel.cornerRadius = skipH/2;
    self.skipButton.frame = NSMakeRect(0, 0, skipW, skipH);
    // In-player Up Next row: compact horizontal glass card centered at the bottom.
    if (self.upNextCardViews.count > 0) {
        CGFloat padU = round(14 * scale);
        CGFloat hdrH = round(30 * scale);
        CGFloat gapU = round(12 * scale);
        CGFloat maxPanelW = MIN(MAX(0, w - 2 * inset), round(940 * scale));
        CGFloat minCardW = round(108 * scale);
        CGFloat maxCardW = round(154 * scale);
        NSInteger maxFit = MAX(1, (NSInteger)floor((maxPanelW - padU * 2 + gapU) / MAX(1, minCardW + gapU)));
        NSInteger visCount = MIN((NSInteger)self.upNextCardViews.count, MIN(5, maxFit));
        if (self.upNextSelected >= visCount) self.upNextSelected = MAX(0, visCount - 1);
        CGFloat cardW = MIN(maxCardW, MAX(minCardW, floor((maxPanelW - padU * 2 - gapU * MAX(0, visCount - 1)) / MAX(1, visCount))));
        CGFloat textH = 38;
        CGFloat cardPad = 6;
        CGFloat maxPosterH = MAX(84 * scale, h - inset * 3 - padU * 2 - hdrH - 10 * scale - cardPad * 2 - 6 - textH);
        CGFloat posterW = MAX(60 * scale, cardW - cardPad * 2);
        CGFloat posterH = MIN(maxPosterH, round(posterW * 1.5));
        if (posterH < round(posterW * 1.5)) {
            posterW = MAX(56 * scale, round(posterH * 2.0 / 3.0));
            cardW = posterW + cardPad * 2;
        }
        CGFloat cardH = cardPad + posterH + 6 + textH + cardPad;
        CGFloat cardsRowW = visCount * cardW + MAX(0, visCount - 1) * gapU;
        CGFloat panelW = MIN(maxPanelW, MAX(round(340 * scale), padU * 2 + cardsRowW));
        CGFloat panelH = padU + hdrH + round(10 * scale) + cardH + padU;
        CGFloat panelX = round((w - panelW) / 2);
        CGFloat panelY = MAX(inset, round(20 * scale));
        self.upNextPanel.frame = NSMakeRect(panelX, panelY, panelW, panelH);
        self.upNextPanel.cornerRadius = 16;
        CGFloat hdrY = panelH - padU - hdrH;
        CGFloat closeW = round(74 * scale), btnH = round(28 * scale);
        CGFloat btnY = hdrY + round((hdrH - btnH) / 2);
        self.upNextCloseButton.frame = NSMakeRect(panelW - padU - closeW, btnY, closeW, btnH);
        self.upNextCloseButton.layer.cornerRadius = btnH / 2;
        CGFloat cancelW = round(68 * scale);
        self.upNextCancelButton.frame = NSMakeRect(NSMinX(self.upNextCloseButton.frame) - round(8 * scale) - cancelW, btnY, cancelW, btnH);
        self.upNextCancelButton.layer.cornerRadius = btnH / 2;
        self.upNextCancelButton.hidden = !self.upNextAutoplay;
        CGFloat hdrRight = (self.upNextAutoplay ? NSMinX(self.upNextCancelButton.frame) : NSMinX(self.upNextCloseButton.frame)) - round(10 * scale);
        self.upNextHeaderLabel.frame = NSMakeRect(padU, hdrY + round((hdrH - 20) / 2), MAX(80, hdrRight - padU), 20);
        CGFloat cardsLeft = round((panelW - cardsRowW) / 2);
        for (NSInteger i = 0; i < (NSInteger)self.upNextCardViews.count; i++) {
            UpNextCardView *card = self.upNextCardViews[(NSUInteger)i];
            if (i < visCount) {
                card.hidden = NO;
                card.frame = NSMakeRect(cardsLeft + i * (cardW + gapU), padU, cardW, cardH);
                card.highlighted = (i == self.upNextSelected);
            } else {
                card.hidden = YES;
            }
        }
    }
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
        [self applyDisplayLinkHighRate:YES];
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
    if (!self.pointerActivity && !self.volumeExpanded) return;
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
    if (fabs(self.transport.alphaValue - opacity) > 0.0005) self.transport.alphaValue = opacity;
    if (fabs(self.bottom.alphaValue - opacity) > 0.0005) self.bottom.alphaValue = opacity;
    if (fabs((CGFloat)self.fade.opacity - opacity) > 0.0005) {
        [CATransaction begin]; [CATransaction setDisableActions:YES]; self.fade.opacity = opacity; [CATransaction commit];
    }
}
- (void)wake {
    [self resumeDisplay]; [self setPlaybackCursorHidden:NO];
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    self.activity = now;
    self.hudFading = NO;
    if (self.upNextVisible) {
        if (!self.transport.hidden) self.transport.hidden = YES;
        if (!self.bottom.hidden) self.bottom.hidden = YES;
        if (!self.skipPanel.hidden) self.skipPanel.hidden = YES;
        if (self.fade.hidden) self.fade.hidden = NO;
        if (self.fade.opacity != 1) {
            [CATransaction begin]; [CATransaction setDisableActions:YES]; self.fade.opacity = 1; [CATransaction commit];
        }
        if (self.upNextPanel.hidden) self.upNextPanel.hidden = NO;
        [self applyDisplayLinkHighRate:[self needsHighFrameRateAtNow:now]];
        return;
    }
    [self setHUDOpacity:1];
    if (self.transport.hidden) self.transport.hidden = NO;
    if (self.bottom.hidden) self.bottom.hidden = NO;
    if (self.fade.hidden) self.fade.hidden = NO;
    if (!self.upNextPanel.hidden) self.upNextPanel.hidden = YES;
    [self applyDisplayLinkHighRate:[self needsHighFrameRateAtNow:now]];
}
- (NSString *)time:(double)t { NSInteger n = MAX(0,(NSInteger)t); return n >= 3600 ? [NSString stringWithFormat:@"%ld:%02ld:%02ld",(long)(n/3600),(long)(n/60%60),(long)(n%60)] : [NSString stringWithFormat:@"%ld:%02ld",(long)(n/60),(long)(n%60)]; }
- (void)updateClockForPosition:(double)position duration:(double)duration {
    NSInteger posSec = MAX(0, (NSInteger)position);
    if (posSec != self.lastClockSec) {
        self.lastClockSec = posSec;
        self.clock.stringValue = [self time:posSec];
    }
    NSInteger remSec = duration > 0 ? MAX(0, (NSInteger)MAX(0, duration - position)) : -1;
    if (remSec != self.lastRemainingSec) {
        self.lastRemainingSec = remSec;
        self.remaining.stringValue = remSec >= 0 ? [@"-" stringByAppendingString:[self time:remSec]] : @"--:--";
    }
}
- (void)updateVisibilityAtPoint:(NSPoint)point now:(NSTimeInterval)now {
    if (self.upNextVisible) {
        self.hudFading = NO;
        if (!self.transport.hidden) self.transport.hidden = YES;
        if (!self.bottom.hidden) self.bottom.hidden = YES;
        if (!self.skipPanel.hidden) self.skipPanel.hidden = YES;
        if (self.fade.hidden) self.fade.hidden = NO;
        if (self.fade.opacity != 1) {
            [CATransaction begin]; [CATransaction setDisableActions:YES]; self.fade.opacity = 1; [CATransaction commit];
        }
        if (self.upNextPanel.hidden) self.upNextPanel.hidden = NO;
        [self setPlaybackCursorHidden:NO];
        if (self.pointerActivity) {
            BOOL moved = self.upNextLastMouse.x >= 0 && (fabs(point.x - self.upNextLastMouse.x) > 0.5 || fabs(point.y - self.upNextLastMouse.y) > 0.5);
            self.upNextLastMouse = point;
            if (moved && NSPointInRect(point, self.upNextPanel.frame)) {
                NSPoint inPanel = [self.upNextPanel.content convertPoint:point fromView:self];
                for (NSInteger i = 0; i < (NSInteger)self.upNextCardViews.count; i++) {
                    UpNextCardView *card = self.upNextCardViews[(NSUInteger)i];
                    if (!card.hidden && NSPointInRect(inPanel, card.frame)) {
                        if (self.upNextAutoplay) [self cancelUpNextAutoplay];
                        if (self.upNextSelected != i) {
                            self.upNextSelected = i;
                            [self syncUpNextCardHighlights];
                        }
                        break;
                    }
                }
            }
        }
        return;
    }
    // Keep the loading ring visible throughout startup/refilling.
    Prototype *p = self.player;
    if (self.transportLoading || p.buffering || p.startupTransition || p.fullscreenTransition || p.seekLoading) { [self wake]; return; }
    // Opening the movie beneath a stationary pointer is not a hover interaction.
    BOOL hover = self.popover.shown || (self.pointerActivity && !self.bottom.hidden &&
        (NSPointInRect(point,self.bottom.frame) || NSPointInRect(point,self.transport.frame) || NSPointInRect(point,self.skipPanel.frame)));
    NSTimeInterval idle = now-self.activity;
    BOOL reduceMotion = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    CGFloat progress = hover ? 0 : MIN(1, MAX(0, (idle-2.25)/0.25));
    if (reduceMotion) progress = idle >= 2.5 && !hover ? 1 : 0;
    self.hudFading = !hover && !reduceMotion && idle >= 2.15 && idle < 2.55;
    [self setHUDOpacity:1-progress*progress*(3-2*progress)];
    BOOL hide = !hover && idle >= 2.5;
    [self setPlaybackCursorHidden:hide && NSApp.isActive && self.window.keyWindow && NSPointInRect(point,self.bounds)];
    if (hide) {
        if (!self.transport.hidden) self.transport.hidden = YES;
        if (!self.bottom.hidden) self.bottom.hidden = YES;
        if (!self.fade.hidden) self.fade.hidden = YES;
    }
}
/** The pill shows for a few seconds after it appears, then only while the rest of the HUD does. */
- (void)updateSkipVisibility:(NSTimeInterval)now {
    BOOL notice = [self.skipKind isEqualToString:@"notice"];
    BOOL fresh = now - self.skipShownAt < 6;
    BOOL hudShown = !self.bottom.hidden;
    BOOL show = self.skipKind != nil && !self.upNextVisible && (notice || fresh || hudShown);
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
    if (!self.skipKind || [self.skipKind isEqualToString:@"notice"] || self.upNextVisible) return NO;
    [self.player sendNotification:@"event" params:@{ @"type": @"skip", @"kind": self.skipKind }];
    return YES;
}
// Arrow-key skips leave the full HUD hidden; this small glass circle confirms the direction and fades.
- (void)flashSeekDirection:(NSInteger)direction {
    if (!self.bottom.hidden || self.upNextVisible || direction == 0) return;
    CGFloat scale = self.hudScale > 0 ? self.hudScale : 1;
    if (!self.seekFlashPanel) {
        self.seekFlashPanel = [CinemaSelectionGlass new];
        self.seekFlashIcon = [NSImageView new];
        self.seekFlashIcon.contentTintColor = [NSColor colorWithWhite:0.97 alpha:1];
        [self.seekFlashPanel.content addSubview:self.seekFlashIcon];
        self.seekFlashPanel.alphaValue = 0;
        [self addSubview:self.seekFlashPanel];
    }
    CGFloat size = 64*scale;
    CGFloat edge = MIN(120*scale, self.bounds.size.width*0.15);
    CGFloat y = round(NSMidY(self.bounds) - size/2);
    CGFloat x = direction < 0 ? edge : self.bounds.size.width - edge - size;
    CGFloat drift = (direction < 0 ? -12 : 12)*scale;
    self.seekFlashPanel.cornerRadius = size/2;
    self.seekFlashIcon.frame = NSMakeRect(0,0,size,size);
    self.seekFlashIcon.symbolConfiguration = [NSImageSymbolConfiguration configurationWithPointSize:26*scale weight:NSFontWeightSemibold];
    self.seekFlashIcon.image = [NSImage imageWithSystemSymbolName:direction < 0 ? @"backward.fill" : @"forward.fill" accessibilityDescription:direction < 0 ? @"Skipped back" : @"Skipped forward"];
    NSInteger token = ++self.seekFlashToken;
    [self.seekFlashPanel.layer removeAllAnimations];
    self.seekFlashPanel.frame = NSMakeRect(x,y,size,size);
    self.seekFlashPanel.alphaValue = 1;
    self.seekFlashPanel.hidden = NO;
    NSRect end = NSOffsetRect(self.seekFlashPanel.frame, drift, 0);
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
        ctx.duration = 0.55;
        ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
        self.seekFlashPanel.animator.frame = end;
        self.seekFlashPanel.animator.alphaValue = 0;
    } completionHandler:^{
        if (token == self.seekFlashToken) self.seekFlashPanel.hidden = YES;
    }];
}
- (void)skipPressed:(id)sender { [self wake]; [self activateSkipPrompt]; }
- (void)syncUpNextCardHighlights {
    for (NSInteger i = 0; i < (NSInteger)self.upNextCardViews.count; i++) {
        self.upNextCardViews[(NSUInteger)i].highlighted = (i == self.upNextSelected);
    }
}
- (void)updateUpNextHeaderWithRemaining:(NSTimeInterval)remaining {
    NSString *text;
    if (self.upNextAutoplay && self.upNextAutoplayTotal > 0) {
        NSInteger secs = MAX(1, (NSInteger)ceil(remaining));
        text = [NSString stringWithFormat:@"Up Next  ·  Playing in %lds", (long)secs];
    } else if (!self.upNextEnded) {
        text = @"Up Next  ·  Esc to hide";
    } else {
        text = @"Up Next";
    }
    if (![self.upNextHeaderLabel.stringValue isEqualToString:text]) {
        self.upNextHeaderLabel.stringValue = text;
    }
    BOOL hideCancel = !self.upNextAutoplay;
    if (self.upNextCancelButton.hidden != hideCancel) {
        self.upNextCancelButton.hidden = hideCancel;
    }
}
- (void)setUpNextItems:(NSArray<NSDictionary *> *)items ended:(BOOL)ended autoplaySec:(NSInteger)autoplaySec {
    if (items.count == 0) { [self hideUpNext]; return; }
    BOOL wasVisible = self.upNextVisible;
    [self.popover close];
    for (UpNextCardView *old in self.upNextCardViews) [old removeFromSuperview];
    [self.upNextCardViews removeAllObjects];
    __weak typeof(self) weakSelf = self;
    NSInteger idx = 0;
    for (NSDictionary *entry in items) {
        if (idx >= 5) break;
        NSString *itemId = [entry[@"id"] isKindOfClass:NSString.class] ? entry[@"id"] : [NSString stringWithFormat:@"%ld", (long)idx];
        BOOL isEp = [entry[@"kind"] isKindOfClass:NSString.class] && [entry[@"kind"] isEqualToString:@"episode"];
        NSString *title = [entry[@"title"] isKindOfClass:NSString.class] ? entry[@"title"] : @"";
        NSString *subtitle = [entry[@"subtitle"] isKindOfClass:NSString.class] ? entry[@"subtitle"] : @"";
        UpNextCardView *card = [[UpNextCardView alloc] initWithFrame:NSZeroRect];
        card.itemId = itemId;
        card.isEpisode = isEp;
        card.cardIndex = idx;
        card.episodeBadge.hidden = !isEp;
        card.titleLabel.stringValue = title;
        card.subtitleLabel.stringValue = subtitle;
        [card setAccessibilityLabel:title];
        NSImage *cached = self.upNextPosters[itemId];
        if (cached) [card setPosterImage:cached];
        card.onSelect = ^(NSInteger chosen) {
            NativeHUD *strong = weakSelf;
            if (!strong) return;
            strong.upNextSelected = chosen;
            [strong activateSelectedUpNext];
        };
        [self.upNextPanel.content addSubview:card];
        [self.upNextCardViews addObject:card];
        idx++;
    }
    self.upNextVisible = YES;
    self.upNextEnded = ended;
    self.upNextFired = NO;
    self.upNextLastMouse = NSMakePoint(-1, -1);
    self.upNextSelected = wasVisible ? MIN(self.upNextSelected, MAX(0, (NSInteger)self.upNextCardViews.count - 1)) : 0;
    UpNextCardView *lead = self.upNextCardViews.firstObject;
    self.upNextAutoplay = ended && lead != nil && lead.isEpisode && autoplaySec > 0;
    self.upNextAutoplayTotal = self.upNextAutoplay ? MIN(30, MAX(1, autoplaySec)) : 0;
    self.upNextAutoplayStartedAt = NSProcessInfo.processInfo.systemUptime;
    [self updateUpNextHeaderWithRemaining:self.upNextAutoplayTotal];
    [self syncUpNextCardHighlights];
    [self layout];
    if (!wasVisible) {
        BOOL reduceMotion = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
        self.upNextPanel.hidden = NO;
        if (!reduceMotion) {
            self.upNextPanel.alphaValue = 0;
            NSRect targetFrame = self.upNextPanel.frame;
            self.upNextPanel.frame = NSOffsetRect(targetFrame, 0, -24);
            [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
                ctx.duration = 0.22;
                ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
                ctx.allowsImplicitAnimation = YES;
                self.upNextPanel.animator.alphaValue = 1;
                self.upNextPanel.animator.frame = targetFrame;
            } completionHandler:nil];
        } else {
            self.upNextPanel.alphaValue = 1;
        }
    }
    [self wake];
    [self updateSkipVisibility:NSProcessInfo.processInfo.systemUptime];
}
- (void)hideUpNext {
    BOOL wasVisible = self.upNextVisible;
    self.upNextVisible = NO;
    self.upNextEnded = NO;
    self.upNextAutoplay = NO;
    self.upNextFired = NO;
    self.upNextPanel.hidden = YES;
    self.upNextPanel.alphaValue = 1;
    for (UpNextCardView *card in self.upNextCardViews) [card removeFromSuperview];
    [self.upNextCardViews removeAllObjects];
    [self.upNextPosters removeAllObjects];
    if (wasVisible) {
        [self wake];
        [self updateSkipVisibility:NSProcessInfo.processInfo.systemUptime];
    }
}
- (void)setUpNextPoster:(NSString *)itemId imageData:(NSData *)data {
    if (!itemId.length || data.length == 0) return;
    NSImage *image = [[NSImage alloc] initWithData:data];
    if (!image || image.size.width <= 0 || image.size.height <= 0) return;
    self.upNextPosters[itemId] = image;
    for (UpNextCardView *card in self.upNextCardViews) {
        if ([card.itemId isEqualToString:itemId]) {
            [card setPosterImage:image];
            break;
        }
    }
}
- (void)moveUpNextSelection:(NSInteger)delta {
    if (!self.upNextVisible || self.upNextCardViews.count == 0) return;
    NSInteger visCount = 0;
    for (UpNextCardView *card in self.upNextCardViews) if (!card.hidden) visCount++;
    if (visCount <= 0) return;
    [self cancelUpNextAutoplay];
    self.upNextSelected = MIN(visCount - 1, MAX(0, self.upNextSelected + delta));
    [self syncUpNextCardHighlights];
    [self resumeDisplay];
}
- (void)activateSelectedUpNext {
    if (!self.upNextVisible || self.upNextFired || self.upNextSelected < 0 || self.upNextSelected >= (NSInteger)self.upNextCardViews.count) return;
    UpNextCardView *card = self.upNextCardViews[(NSUInteger)self.upNextSelected];
    if (!card.itemId.length) return;
    self.upNextFired = YES;
    self.upNextAutoplay = NO;
    [card setCountdownFraction:0 visible:NO];
    [self.player sendNotification:@"event" params:@{ @"type": @"up-next-select", @"id": card.itemId }];
}
- (void)cancelUpNextAutoplay {
    if (!self.upNextAutoplay) return;
    self.upNextAutoplay = NO;
    if (self.upNextCardViews.firstObject) [self.upNextCardViews.firstObject setCountdownFraction:0 visible:NO];
    [self updateUpNextHeaderWithRemaining:0];
    self.needsLayout = YES;
}
- (void)upNextCancelPressed:(id)sender { [self cancelUpNextAutoplay]; }
- (void)upNextClosePressed:(id)sender { [self.player sendNotification:@"event" params:@{ @"type": @"up-next-close" }]; }
- (void)refresh {
    Prototype *p = self.player;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    NSPoint point = [self convertPoint:self.window.mouseLocationOutsideOfEventStream fromView:nil];
    [self updateVisibilityAtPoint:point now:now];
    [self updateSkipVisibility:now];
    [self updateVolumeHoverAtPoint:point now:now];
    if (!self.bottom.hidden) {
        // While dragging the scrubber, preview the dragged clock; while a seek is pending, show where it is going.
        double position = self.scrub.userTracking && p.duration > 0
            ? MIN(MAX(0, self.scrub.doubleValue * p.duration), p.duration)
            : (p.seekPendingSince > 0 && isfinite(p.seekTarget) ? MIN(MAX(0, p.seekTarget), MAX(0, p.duration)) : p.position);
        if ([self.scrub acceptsPlaybackFeedback]) {
            double nextScrub = p.duration > 0 ? position / p.duration : 0;
            if (fabs(nextScrub - self.scrub.doubleValue) > 0.0002 || (nextScrub == 0 && self.scrub.doubleValue != 0) || (nextScrub >= 1 && self.scrub.doubleValue < 1)) {
                self.scrub.doubleValue = nextScrub;
            }
        }
        BOOL seekEnabled = p.seekable && p.duration > 0;
        if (self.scrub.enabled != seekEnabled) self.scrub.enabled = seekEnabled;
        BOOL scrubHover = NSPointInRect([self.scrub convertPoint:point fromView:self], self.scrub.bounds);
        if (scrubHover != self.lastScrubHover) {
            self.lastScrubHover = scrubHover;
            self.scrub.needsDisplay = YES;
        }
        if ([self.volumeSlider acceptsPlaybackFeedback]) {
            double nextVol = p.muted ? 0 : 1 - sqrt(1 - MIN(1, MAX(0, p.volume / 100)));
            if (fabs(nextVol - self.volumeSlider.doubleValue) > 0.0005 || (nextVol == 0 && self.volumeSlider.doubleValue != 0) || (nextVol >= 1 && self.volumeSlider.doubleValue < 1)) {
                self.volumeSlider.doubleValue = nextVol;
            }
        }
        BOOL volumeHover = !self.volumeSlider.hidden && NSPointInRect([self.volumeSlider convertPoint:point fromView:self], self.volumeSlider.bounds);
        if (volumeHover != self.lastVolumeHover) {
            self.lastVolumeHover = volumeHover;
            self.volumeSlider.needsDisplay = YES;
        }
        [self updateClockForPosition:position duration:p.duration];
        NSString *title = p.mediaTitle ?: @"";
        if (![title isEqualToString:self.lastMediaTitle]) {
            self.lastMediaTitle = title;
            self.mediaLabel.stringValue = title;
        }
        NSInteger mutedState = p.muted ? 1 : 0;
        if (mutedState != self.lastMutedState) {
            self.lastMutedState = mutedState;
            self.muteButton.image = p.muted ? self.iconMute : self.iconUnmute;
        }
        NSInteger pausedState = p.paused ? 1 : 0;
        if (pausedState != self.lastPausedState) {
            self.lastPausedState = pausedState;
            self.play.image = p.paused ? self.iconPlay : self.iconPause;
        }
    }
    // Short gaps (a seek landing just before paused-for-cache turns on) keep the merged state
    // instead of springing the buttons out and straight back in.
    if (self.upNextVisible && self.upNextAutoplay && !self.upNextFired && self.upNextAutoplayTotal > 0) {
        NSTimeInterval elapsed = MAX(0, now - self.upNextAutoplayStartedAt);
        NSTimeInterval left = MAX(0, self.upNextAutoplayTotal - elapsed);
        [self updateUpNextHeaderWithRemaining:left];
        if (self.upNextCardViews.firstObject) {
            [self.upNextCardViews.firstObject setCountdownFraction:MIN(1.0, elapsed / self.upNextAutoplayTotal) visible:YES];
        }
        if (left <= 0) {
            self.upNextSelected = 0;
            [self activateSelectedUpNext];
        }
    }
    BOOL loading = p.buffering || p.startupTransition || p.fullscreenTransition || p.seekLoading;
    if (loading) self.loadingSeenAt = now;
    [self setTransportLoading:loading || (self.transportLoading && now - self.loadingSeenAt < 0.15) animated:YES];
    [self updateVideoCover];
    [self tickDropsAtNow:now];
    BOOL liveInspector = !self.inspector.hidden || (self.popover.shown && self.popoverInspector != nil);
    if (liveInspector && now - self.statsUpdated > 0.5) {
        self.statsUpdated = now;
        NSDictionary *stats = [p currentStatsDictionary];
        if (!self.inspector.hidden) [self.inspector updateWithStats:stats];
        if (self.popover.shown && self.popoverInspector) [self.popoverInspector updateWithStats:stats];
    }
    if (@available(macOS 14.0, *)) {
        if ([self displaySettled]) self.displayLink.paused = YES;
        else [self applyDisplayLinkHighRate:[self needsHighFrameRateAtNow:now]];
    }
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
        [self updateRemoteConnection];
        [self resumeDisplay];
    }
}
- (CGFloat)popoverInspectorHeight:(PlaybackInspectorView *)view {
    return MIN(view.preferredHeight, MAX(220, self.bounds.size.height - 100));
}
- (void)showRemoteConnectionIn:(PlaybackInspectorView *)view {
    NSString *quality = nil;
    if (self.player.remoteQualityEnabled) {
        NSInteger custom = [self activeCustomBitrateMbps];
        quality = custom > 0 ? [NSString stringWithFormat:@"%ld Mbps", (long)custom]
            : [self.player.remoteQuality isEqualToString:@"original"] ? @"Original" : self.player.remoteQuality;
    }
    [view setRemoteHost:self.player.remoteHost connection:self.player.remoteConnection quality:quality];
}
- (void)updateRemoteConnection {
    CGFloat height = self.inspector.preferredHeight;
    [self showRemoteConnectionIn:self.inspector];
    if (self.inspector.preferredHeight != height) [self setNeedsLayout:YES];
    if (!self.popover.shown || !self.popoverInspector) return;
    [self showRemoteConnectionIn:self.popoverInspector];
    NSSize size = self.popover.contentSize;
    CGFloat popoverHeight = [self popoverInspectorHeight:self.popoverInspector];
    if (size.height != popoverHeight) self.popover.contentSize = NSMakeSize(size.width, popoverHeight);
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
    PlaybackInspectorView *view = [[PlaybackInspectorView alloc] initWithFrame:NSMakeRect(0, 0, cardW, 406)];
    [self showRemoteConnectionIn:view];
    CGFloat cardH = [self popoverInspectorHeight:view];
    [view setFrameSize:NSMakeSize(cardW, cardH)];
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
        [self updateClockForPosition:target duration:self.player.duration];
        return;
    }
    s.feedbackAfter = NSProcessInfo.processInfo.systemUptime + 0.5;
    [self.player command:@[@"seek", [NSString stringWithFormat:@"%f", target], @"absolute+keyframes"]];
}
- (void)brightness:(NSSlider *)s {
    // mpv accepts integer nits; fractional slider strings are rejected.
    double nits = round(s.doubleValue);
    self.player.subBrightness = nits;
    NSString *value = [NSString stringWithFormat:@"%.0f", nits];
    for (NSString *property in @[@"sub-hdr-peak",@"image-subs-hdr-peak"]) [self.player command:@[@"set",property,value]];
}
- (NSString *)subtitlePositionText {
    double raised = 100 - self.player.subPos;
    return raised < 0.5 ? @"Position: Bottom" : [NSString stringWithFormat:@"Position: %.0f%% up", raised];
}
- (void)subtitlePosition:(NSSlider *)s {
    [self wake];
    // The slider reads left to right as bottom to higher; mpv's sub-pos is 100 at the bottom.
    double position = 100 - round(s.doubleValue);
    // Double-clicking the slider returns subtitles to the bottom.
    if (NSApp.currentEvent.type == NSEventTypeLeftMouseDown && NSApp.currentEvent.clickCount == 2) {
        position = 100;
        s.doubleValue = 0;
    }
    self.player.subPos = position;
    self.subtitlePositionLabel.stringValue = [self subtitlePositionText];
    [self.player command:@[@"set", @"sub-pos", [NSString stringWithFormat:@"%.0f", position]]];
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
// "sid:3" -> "sub:3", the key used in Prototype.trackNames. nil for Off, which has no name.
static NSString *TrackNameKey(NSButton *row) {
    NSArray<NSString *> *value = [row.identifier componentsSeparatedByString:@":"];
    if (value.count != 2 || [value[1] isEqualToString:@"no"]) return nil;
    return [NSString stringWithFormat:@"%@:%@", [value[0] isEqualToString:@"sid"] ? @"sub" : @"audio", value[1]];
}
- (void)labelTrackRow:(TrackRowButton *)row {
    NSString *key = TrackNameKey(row);
    NSString *name = key ? self.player.trackNames[key] : nil;
    row.title = name ?: row.parsedLabel;
    NSMutableArray *lines = [NSMutableArray arrayWithObject:row.title];
    if (name) [lines addObject:row.parsedLabel];
    if (row.trackTitle.length) [lines addObject:row.trackTitle];
    row.toolTip = [lines componentsJoinedByString:@"\n"];
    [row setAccessibilityLabel:row.title];
}
/** Shows new names in the open list. In place, so it keeps its scroll position. */
- (void)refreshTrackNames {
    for (NSView *row in self.trackChoices.arrangedSubviews)
        if ([row isKindOfClass:TrackRowButton.class]) [self labelTrackRow:(TrackRowButton *)row];
}
/** Puts a text field over the row, holding the label it shows now. */
- (void)renameTrack:(TrackRowButton *)row {
    [self finishTrackRename:YES];
    if (!TrackNameKey(row) || row.superview != self.trackChoices) return;
    [self wake];
    NSTextField *field = [NSTextField textFieldWithString:row.title];
    field.font = row.font; field.bezelStyle = NSTextFieldRoundedBezel;
    field.focusRingType = NSFocusRingTypeNone;
    field.usesSingleLineMode = YES; field.cell.scrollable = YES;
    field.placeholderString = row.parsedLabel;
    [field setAccessibilityLabel:@"Track name"];
    field.delegate = self;
    field.translatesAutoresizingMaskIntoConstraints = NO;
    [self.trackChoices addSubview:field];
    [NSLayoutConstraint activateConstraints:@[
        [field.leadingAnchor constraintEqualToAnchor:row.leadingAnchor],
        [field.widthAnchor constraintEqualToAnchor:row.widthAnchor],
        [field.centerYAnchor constraintEqualToAnchor:row.centerYAnchor]
    ]];
    self.renameField = field; self.renamingRow = row;
    row.alphaValue = 0;
    [self.trackChoices layoutSubtreeIfNeeded];
    [field scrollRectToVisible:field.bounds];
    [field.window makeKeyWindow];
    [field selectText:nil];
}
/** Ends a rename. No name, or the parsed label itself, gives the track its own label back. */
- (void)finishTrackRename:(BOOL)save {
    NSTextField *field = self.renameField;
    if (!field) return;
    TrackRowButton *row = self.renamingRow;
    NSString *text = field.stringValue;
    // Removing the field ends its editing, which must not come back here.
    self.renameField = nil; self.renamingRow = nil;
    field.delegate = nil;
    [field removeFromSuperview];
    row.alphaValue = 1;
    NSString *key = row ? TrackNameKey(row) : nil;
    if (!save || !key) return;
    NSString *name = [BoundedText(text, 80) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if ([text isEqualToString:row.title] || [name isEqualToString:row.title]) return;
    if ([name isEqualToString:row.parsedLabel]) name = @"";
    if (!name.length && !self.player.trackNames[key]) return;
    [self.player renameTrack:key to:name];
    [self refreshTrackNames];
}
- (BOOL)control:(NSControl *)control textView:(NSTextView *)textView doCommandBySelector:(SEL)selector {
    if (control != self.renameField) return NO;
    BOOL save = selector == @selector(insertNewline:);
    if (!save && selector != @selector(cancelOperation:)) return NO;
    [self finishTrackRename:save];
    return YES;
}
- (void)controlTextDidEndEditing:(NSNotification *)notification {
    if (self.renameField && notification.object == self.renameField) [self finishTrackRename:YES];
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
    if (notification.object == self.popover) [self finishTrackRename:YES];
    if (notification.object == self.popover && self.activeTrackButton) [self selectTrackButton:nil];
}
- (void)popoverDidClose:(NSNotification *)notification {
    if (notification.object != self.popover) return;
    self.popoverInspector = nil;
    self.showingCustomQuality = NO;
    self.qualityBitrateLabel = nil;
    self.qualityApplyButton = nil;
    // Fallback only: don't restart the fade after the native closing animation.
    if (self.activeTrackButton) [self selectTrackButton:nil];
    [self wake];
}
- (NSInteger)activeCustomBitrateMbps {
    NSString *q = self.player.remoteQuality;
    if (![q hasSuffix:@"mbps"] || q.length < 5 || q.length > 7) return 0;
    NSInteger mbps = [[q substringToIndex:q.length - 4] integerValue];
    return (mbps >= 2 && mbps <= 100) ? mbps : 0;
}
- (void)updateRemoteQuality {
    NSInteger activeCustom = [self activeCustomBitrateMbps];
    if (activeCustom > 0) self.customBitrateMbps = activeCustom;
    [self updateRemoteConnection];
    BOOL enabled = self.player.remoteQualityEnabled;
    self.qualityButton.hidden = !enabled;
    if (!enabled && self.popover.shown && self.activeTrackButton == self.qualityButton) {
        [self.popover close];
    }
    [self setNeedsLayout:YES];
    if (enabled && self.popover.shown && self.activeTrackButton == self.qualityButton) {
        [self rebuildQualityMenu:self.qualityButton];
    }
}
- (void)syncQualityApplyButton {
    if (!self.qualityApplyButton) return;
    NSInteger activeCustom = [self activeCustomBitrateMbps];
    BOOL applied = activeCustom > 0 && activeCustom == self.customBitrateDraftMbps;
    self.qualityApplyButton.enabled = !applied;
    self.qualityApplyButton.title = applied ? @"Applied" : @"Apply";
    self.qualityApplyButton.contentTintColor = applied ? [NSColor colorWithWhite:0.55 alpha:1] : [NSColor colorWithWhite:0.08 alpha:1];
    self.qualityApplyButton.layer.backgroundColor = applied
        ? [NSColor colorWithWhite:1 alpha:0.08].CGColor
        : [NSColor colorWithWhite:0.93 alpha:1].CGColor;
}
- (void)showQualityPopover:(NSButton *)sender {
    [self wake];
    BOOL closeOnly = self.activeTrackButton == sender;
    [self.popover close];
    if (self.activeTrackButton) [self selectTrackButton:nil];
    if (closeOnly || !self.player.remoteQualityEnabled) return;
    self.showingCustomQuality = NO;
    [self rebuildQualityMenu:sender];
}
- (void)qualityOptionSelected:(NSButton *)sender {
    NSString *value = sender.identifier;
    [self.popover close];
    [self wake];
    if (value.length) [self.player selectRemoteQuality:value];
}
- (void)toggleCustomQuality:(id)sender {
    [self wake];
    self.showingCustomQuality = !self.showingCustomQuality;
    if (self.showingCustomQuality) {
        NSInteger activeCustom = [self activeCustomBitrateMbps];
        self.customBitrateDraftMbps = activeCustom > 0 ? activeCustom : self.customBitrateMbps;
    }
    [self rebuildQualityMenu:self.qualityButton];
}
- (void)qualityBitrateSlider:(NSSlider *)s {
    [self wake];
    NSInteger mbps = MAX(4, MIN(100, lround(s.doubleValue / 2.0) * 2));
    self.customBitrateDraftMbps = mbps;
    if (self.qualityBitrateLabel) {
        self.qualityBitrateLabel.stringValue = [NSString stringWithFormat:@"Max bitrate: %ld Mbps", (long)mbps];
    }
    [self syncQualityApplyButton];
}
- (void)applyCustomQuality:(id)sender {
    [self wake];
    NSInteger mbps = MAX(4, MIN(100, self.customBitrateDraftMbps));
    self.customBitrateMbps = mbps;
    [self.popover close];
    [self.player selectRemoteQuality:[NSString stringWithFormat:@"%ldmbps", (long)mbps]];
}
- (NSView *)qualityOptionRow:(NSString *)label note:(NSString *)note checked:(BOOL)checked identifier:(NSString *)identifier action:(SEL)action {
    NSStackView *row = [NSStackView new];
    row.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    row.alignment = NSLayoutAttributeCenterY;
    row.spacing = 8;
    NSButton *b = [NSButton buttonWithTitle:label target:self action:action];
    b.bordered = NO;
    b.alignment = NSTextAlignmentLeft;
    b.font = [NSFont systemFontOfSize:13];
    b.identifier = identifier;
    [b setAccessibilityLabel:note.length ? [NSString stringWithFormat:@"%@ (%@)", label, note] : label];
    [b setContentHuggingPriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
    if (checked) {
        b.image = [NSImage imageWithSystemSymbolName:@"checkmark" accessibilityDescription:@"Selected"];
        b.imagePosition = NSImageLeading;
    }
    [row addArrangedSubview:b];
    if (note.length) {
        NSTextField *noteField = [NSTextField labelWithString:note];
        noteField.font = [NSFont monospacedDigitSystemFontOfSize:11 weight:NSFontWeightRegular];
        noteField.textColor = [NSColor colorWithWhite:0.62 alpha:1];
        noteField.alignment = NSTextAlignmentRight;
        [row addArrangedSubview:noteField];
    }
    [row.widthAnchor constraintEqualToConstant:256].active = YES;
    return row;
}
- (void)rebuildQualityMenu:(NSButton *)sender {
    if (!sender) return;
    BOOL updating = self.popover.shown && self.activeTrackButton == sender;
    NSStackView *stack = [NSStackView new];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeLeading;
    stack.spacing = 10;
    NSViewController *vc = updating ? self.popover.contentViewController : nil;
    CinemaMaterialPanel *container = (CinemaMaterialPanel *)vc.view;
    if (![container isKindOfClass:CinemaMaterialPanel.class]) {
        updating = NO;
        vc = [NSViewController new];
        container = [CinemaMaterialPanel new];
        container.cornerRadius = 16;
        container.appearance = self.appearance;
        vc.view = container;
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
    NSTextField *heading = [NSTextField labelWithString:@"Quality"];
    heading.font = [NSFont systemFontOfSize:14 weight:NSFontWeightSemibold];
    [stack addArrangedSubview:heading];

    NSString *current = self.player.remoteQuality ?: @"original";
    NSInteger activeCustom = [self activeCustomBitrateMbps];
    NSStackView *choices = [NSStackView new];
    choices.orientation = NSUserInterfaceLayoutOrientationVertical;
    choices.alignment = NSLayoutAttributeLeading;
    choices.spacing = 8;
    [choices addArrangedSubview:[self qualityOptionRow:@"Original" note:@"No re-encode" checked:[current isEqualToString:@"original"] identifier:@"original" action:@selector(qualityOptionSelected:)]];
    [choices addArrangedSubview:[self qualityOptionRow:@"1080p" note:@"15 Mbps" checked:[current isEqualToString:@"1080p"] identifier:@"1080p" action:@selector(qualityOptionSelected:)]];
    [choices addArrangedSubview:[self qualityOptionRow:@"720p" note:@"8 Mbps" checked:[current isEqualToString:@"720p"] identifier:@"720p" action:@selector(qualityOptionSelected:)]];
    [choices addArrangedSubview:[self qualityOptionRow:@"Custom" note:(activeCustom > 0 ? [NSString stringWithFormat:@"%ld Mbps", (long)activeCustom] : @"") checked:(activeCustom > 0) identifier:@"custom" action:@selector(toggleCustomQuality:)]];
    [stack addArrangedSubview:choices];

    self.qualityBitrateLabel = nil;
    self.qualityApplyButton = nil;
    if (self.showingCustomQuality) {
        NSBox *sep = [NSBox new];
        sep.boxType = NSBoxSeparator;
        [sep.widthAnchor constraintEqualToConstant:256].active = YES;
        [stack addArrangedSubview:sep];

        NSTextField *label = [NSTextField labelWithString:[NSString stringWithFormat:@"Max bitrate: %ld Mbps", (long)self.customBitrateDraftMbps]];
        label.font = [NSFont monospacedDigitSystemFontOfSize:12 weight:NSFontWeightMedium];
        self.qualityBitrateLabel = label;
        [stack addArrangedSubview:label];

        [stack addArrangedSubview:[self subtitleSliderPanel:self.customBitrateDraftMbps min:4 max:100 label:@"Custom max bitrate" action:@selector(qualityBitrateSlider:)]];

        NSStackView *actions = [NSStackView new];
        actions.orientation = NSUserInterfaceLayoutOrientationHorizontal;
        actions.alignment = NSLayoutAttributeCenterY;
        NSView *spacer = [NSView new];
        [spacer setContentHuggingPriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
        NSButton *apply = [NSButton buttonWithTitle:@"Apply" target:self action:@selector(applyCustomQuality:)];
        apply.bordered = NO;
        apply.wantsLayer = YES;
        apply.layer.cornerRadius = 6;
        apply.font = [NSFont systemFontOfSize:12 weight:NSFontWeightSemibold];
        [apply.widthAnchor constraintGreaterThanOrEqualToConstant:68].active = YES;
        [apply.heightAnchor constraintEqualToConstant:26].active = YES;
        self.qualityApplyButton = apply;
        [self syncQualityApplyButton];
        [actions addArrangedSubview:spacer];
        [actions addArrangedSubview:apply];
        [actions.widthAnchor constraintEqualToConstant:256].active = YES;
        [stack addArrangedSubview:actions];
    }

    if (!updating) {
        self.popover = [NSPopover new];
        self.popover.behavior = NSPopoverBehaviorTransient;
        self.popover.delegate = self;
    }
    NSSize size = NSMakeSize(280, MAX(120, stack.fittingSize.height + 24));
    if (updating) {
        NSPopover *popover = self.popover;
        popover.animates = NO;
        popover.contentSize = size;
        [container layoutSubtreeIfNeeded];
        dispatch_async(dispatch_get_main_queue(), ^{ popover.animates = YES; });
        return;
    }
    self.popover.contentViewController = vc;
    self.popover.contentSize = size;
    [self selectTrackButton:sender];
    [self.popover showRelativeToRect:sender.bounds ofView:sender preferredEdge:NSMaxYEdge];
}
- (void)tracks:(NSButton *)sender {
    [self wake];
    BOOL closeOnly = self.activeTrackButton == sender;
    [self.popover close];
    if (self.activeTrackButton) [self selectTrackButton:nil];
    if (closeOnly) return;
    self.showingSubtitleSettings = NO;
    [self rebuildTrackMenu:sender];
}
// A popover heading with a borderless text button on the right (like Picture's Reset).
- (NSStackView *)popoverHeader:(NSTextField *)heading button:(NSString *)title accessibility:(NSString *)label action:(SEL)action {
    NSStackView *header = [NSStackView new]; header.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    [heading setContentHuggingPriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
    NSButton *button = [NSButton buttonWithTitle:title target:self action:action];
    button.bordered = NO; button.font = [NSFont systemFontOfSize:13];
    [button setAccessibilityLabel:label];
    [header addArrangedSubview:heading]; [header addArrangedSubview:button];
    [header.widthAnchor constraintEqualToConstant:256].active = YES;
    return header;
}
- (void)openSubtitleSettings:(id)sender {
    self.showingSubtitleSettings = YES;
    [self wake];
    [self rebuildTrackMenu:self.activeTrackButton];
}
- (void)closeSubtitleSettings:(id)sender {
    self.showingSubtitleSettings = NO;
    [self wake];
    [self rebuildTrackMenu:self.activeTrackButton];
}
- (NSString *)subtitleSizeText {
    return [NSString stringWithFormat:@"Size: %.0f%%", round(self.player.subScale * 100)];
}
// Size, text color and dark background, saved by Lumex for every movie (as in its Settings).
- (void)addSubtitleSettingsTo:(NSStackView *)stack {
    NSTextField *heading = [NSTextField labelWithString:@"Subtitle settings"];
    heading.font = [NSFont systemFontOfSize:14 weight:NSFontWeightSemibold];
    [stack addArrangedSubview:[self popoverHeader:heading button:@"Back" accessibility:@"Back to subtitles" action:@selector(closeSubtitleSettings:)]];
    NSTextField *sizeLabel = [NSTextField labelWithString:[self subtitleSizeText]];
    self.subtitleSizeLabel = sizeLabel;
    [stack addArrangedSubview:sizeLabel];
    [stack addArrangedSubview:[self subtitleSliderPanel:MAX(50, MIN(200, self.player.subScale * 100)) min:50 max:200 label:@"Subtitle size" action:@selector(subtitleSize:)]];
    [stack addArrangedSubview:[NSTextField labelWithString:@"Text color"]];
    NSSegmentedControl *color = [NSSegmentedControl segmentedControlWithLabels:@[@"White", @"Yellow"]
        trackingMode:NSSegmentSwitchTrackingSelectOne target:self action:@selector(subtitleColor:)];
    color.selectedSegment = self.player.subYellow ? 1 : 0;
    [color setAccessibilityLabel:@"Subtitle text color"];
    [stack addArrangedSubview:color];
    NSButton *background = [NSButton checkboxWithTitle:@"Dark background" target:self action:@selector(subtitleBackground:)];
    background.state = self.player.subBackground ? NSControlStateValueOn : NSControlStateValueOff;
    [stack addArrangedSubview:background];
    NSTextField *positionLabel = [NSTextField labelWithString:[self subtitlePositionText]];
    self.subtitlePositionLabel = positionLabel;
    [stack addArrangedSubview:positionLabel];
    [stack addArrangedSubview:[self subtitleSliderPanel:MAX(0, MIN(80, 100 - self.player.subPos)) min:0 max:80 label:@"Subtitle position" action:@selector(subtitlePosition:)]];
    [stack addArrangedSubview:[NSTextField labelWithString:@"HDR brightness (nits)"]];
    [stack addArrangedSubview:[self subtitleSliderPanel:self.player.subBrightness min:10 max:500 label:@"HDR brightness (nits)" action:@selector(brightness:)]];
}
- (void)subtitleSize:(NSSlider *)s {
    [self wake];
    double percent = round(s.doubleValue / 5) * 5;
    // Double-clicking the slider returns subtitles to 100%.
    if (NSApp.currentEvent.type == NSEventTypeLeftMouseDown && NSApp.currentEvent.clickCount == 2) {
        percent = 100;
        s.doubleValue = 100;
    }
    self.player.subScale = percent / 100;
    self.subtitleSizeLabel.stringValue = [self subtitleSizeText];
    [self.player command:@[@"set", @"sub-scale", [NSString stringWithFormat:@"%.2f", percent / 100]]];
}
- (void)subtitleColor:(NSSegmentedControl *)s {
    [self wake];
    [self.player setSubtitleYellow:s.selectedSegment == 1 background:self.player.subBackground];
}
- (void)subtitleBackground:(NSButton *)s {
    [self wake];
    [self.player setSubtitleYellow:self.player.subYellow background:s.state == NSControlStateValueOn];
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
    [self finishTrackRename:YES];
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
    if (sub && self.showingSubtitleSettings) {
        [self addSubtitleSettingsTo:stack];
    } else {
    NSTextField *heading = [NSTextField labelWithString:sub ? @"Subtitles" : @"Audio tracks"];
    heading.font = [NSFont systemFontOfSize:14 weight:NSFontWeightSemibold];
    if (sub) {
        [stack addArrangedSubview:[self popoverHeader:heading button:@"Settings" accessibility:@"Subtitle settings" action:@selector(openSubtitleSettings:)]];
    } else {
        [stack addArrangedSubview:heading];
    }
    NSStackView *choices = [NSStackView new];
    choices.orientation = NSUserInterfaceLayoutOrientationVertical;
    choices.alignment = NSLayoutAttributeLeading; choices.spacing = 8;
    choices.edgeInsets = NSEdgeInsetsMake(0, 0, 4, 0); // room for the rename field on the last row
    self.trackChoices = choices;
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
        TrackRowButton *b = [TrackRowButton buttonWithTitle:TrackLabel(t) target:self action:@selector(track:)];
        b.parsedLabel = b.title; b.trackTitle = t[@"title"];
        b.identifier = [NSString stringWithFormat:@"%@:%@",sub ? @"sid" : @"aid",t[@"id"]];
        NSString *selected = sub ? self.player.subtitleTrack : self.player.audioTrack;
        b.bordered = NO; b.alignment = NSTextAlignmentLeft; b.font = [NSFont systemFontOfSize:13];
        b.lineBreakMode = NSLineBreakByTruncatingTail;
        [self labelTrackRow:b];
        [b setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow forOrientation:NSLayoutConstraintOrientationHorizontal];
        if ([[t[@"id"] description] isEqual:selected]) {
            b.image = [NSImage imageWithSystemSymbolName:@"checkmark" accessibilityDescription:@"Selected"];
            b.imagePosition = NSImageLeading;
        }
        [b.widthAnchor constraintEqualToConstant:236].active = YES;
        [choices addArrangedSubview:b];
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
    [scroll.heightAnchor constraintEqualToConstant:MIN(listHeight,MAX(40,budget - 52))].active = YES;
    [stack addArrangedSubview:scroll];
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
