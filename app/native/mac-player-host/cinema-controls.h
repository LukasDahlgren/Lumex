// Included by main.m only; part of its single translation unit.
// Keep AppKit's slider tracking and keyboard accessibility with the cinema visual geometry.
@interface CinemaSliderCell : NSSliderCell
@property CGFloat visualScale;
@end
@implementation CinemaSliderCell
- (void)drawBarInside:(NSRect)rect flipped:(BOOL)flipped {
    NSPoint mouse = [self.controlView convertPoint:self.controlView.window.mouseLocationOutsideOfEventStream fromView:nil];
    BOOL hover = NSPointInRect(mouse,self.controlView.bounds);
    CGFloat scale = self.visualScale > 0 ? self.visualScale : 1;
    CGFloat thickness = (self.highlighted ? 6 : hover ? 5 : 4) * scale;
    // The knob's centre travels inset from the track by half its slot; the bar spans exactly that
    // travel plus the thumb radius, so the thumb sits flush at both ends and the fill meets it.
    CGFloat diameter = (self.highlighted ? 16 : hover ? 15 : 14) * scale;
    NSRect slot = [self knobRectFlipped:flipped];
    CGFloat minCenter = rect.origin.x + slot.size.width/2;
    CGFloat maxCenter = NSMaxX(rect) - slot.size.width/2;
    double fraction = MIN(1,MAX(0,(self.doubleValue-self.minValue)/MAX(0.001,self.maxValue-self.minValue)));
    CGFloat center = minCenter + (maxCenter-minCenter)*fraction;
    NSRect bar = NSMakeRect(minCenter-diameter/2, NSMidY(rect)-thickness/2, maxCenter-minCenter+diameter, thickness);
    [[NSColor colorWithWhite:0.52 alpha:1] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:bar xRadius:thickness/2 yRadius:thickness/2] fill];
    bar.size.width = center - bar.origin.x;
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
@property NSStackView *root;
// The remote host's rows, above the columns. In the card only while a remote movie plays.
@property NSStackView *remoteSection;
@property NSStackView *remoteLeft;
@property NSView *remoteQualityRow;
// The card's full height for what it shows now.
@property (readonly) CGFloat preferredHeight;
- (void)setRemoteHost:(NSString *)host connection:(NSString *)connection quality:(NSString *)quality;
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
- (void)makeRemoteSection {
    self.remoteLeft = [NSStackView new];
    NSStackView *right = [NSStackView new];
    for (NSStackView *column in @[self.remoteLeft, right]) {
        column.orientation = NSUserInterfaceLayoutOrientationVertical;
        column.alignment = NSLayoutAttributeLeading;
        column.spacing = 4;
        column.translatesAutoresizingMaskIntoConstraints = NO;
    }
    NSView *host = [self makeRow:@"Host" key:@"remote-host"];
    NSView *connection = [self makeRow:@"Connection" key:@"remote-connection"];
    self.remoteQualityRow = [self makeRow:@"Quality" key:@"remote-quality"];
    [self.remoteLeft addArrangedSubview:host];
    [right addArrangedSubview:connection];
    // The same two columns as below, whose divider takes 1pt between two 16pt gaps.
    NSStackView *columns = [NSStackView stackViewWithViews:@[self.remoteLeft, right]];
    columns.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    columns.alignment = NSLayoutAttributeTop;
    columns.distribution = NSStackViewDistributionFill;
    columns.spacing = 33;
    columns.translatesAutoresizingMaskIntoConstraints = NO;
    NSView *header = [self makeSectionHeader:@"Remote host"];
    NSView *divider = [self makeDividerHorizontal:YES];
    NSStackView *section = [NSStackView stackViewWithViews:@[header, columns, divider]];
    section.orientation = NSUserInterfaceLayoutOrientationVertical;
    section.alignment = NSLayoutAttributeLeading;
    section.spacing = 5;
    section.translatesAutoresizingMaskIntoConstraints = NO;
    [section setCustomSpacing:10 afterView:columns];
    [NSLayoutConstraint activateConstraints:@[
        [host.widthAnchor constraintEqualToAnchor:self.remoteLeft.widthAnchor],
        [connection.widthAnchor constraintEqualToAnchor:right.widthAnchor],
        [self.remoteLeft.widthAnchor constraintEqualToAnchor:right.widthAnchor],
        [columns.widthAnchor constraintEqualToAnchor:section.widthAnchor],
        [divider.widthAnchor constraintEqualToAnchor:section.widthAnchor]
    ]];
    self.remoteSection = section;
}
// Rows that do not apply leave the stack, so they take no space or spacing.
- (void)showView:(NSView *)view inStack:(NSStackView *)stack atIndex:(NSUInteger)index visible:(BOOL)visible {
    if (visible == (view.superview != nil)) return;
    if (!visible) { [view removeFromSuperview]; return; }
    [stack insertArrangedSubview:view atIndex:index];
    [view.widthAnchor constraintEqualToAnchor:stack.widthAnchor].active = YES;
}
- (void)setRemoteHost:(NSString *)host connection:(NSString *)connection quality:(NSString *)quality {
    self.valueLabels[@"remote-host"].stringValue = host ?: @"";
    self.valueLabels[@"remote-connection"].stringValue = connection ?: @"";
    self.valueLabels[@"remote-quality"].stringValue = quality ?: @"";
    [self showView:self.remoteQualityRow inStack:self.remoteLeft atIndex:1 visible:quality != nil];
    [self showView:self.remoteSection inStack:self.root atIndex:1 visible:host != nil];
}
- (CGFloat)preferredHeight {
    return 406 + (self.remoteSection.superview ? ceil(self.remoteSection.fittingSize.height) + self.root.spacing : 0);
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
        self.root = root;
        [self makeRemoteSection];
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
        NSTextField *label = self.valueLabels[key];
        NSString *val = values[key];
        if (![label.stringValue isEqualToString:val]) label.stringValue = val;
    }
}
@end
