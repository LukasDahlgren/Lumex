// Included by main.m only; part of its single translation unit.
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
