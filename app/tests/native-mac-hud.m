// Exercise actual AppKit target/action dispatch; replacing a cell clears both.
#define main lumexHelperMain
#import "../native/mac/main.m"
#undef main

@interface RecordingPlayer : Prototype
@property NSArray<NSString *> *lastCommand;
@property NSMutableArray<NSArray<NSString *> *> *commands;
@property NSDictionary *mockStats;
@property NSDictionary *lastRename;
@end
@implementation RecordingPlayer
- (void)command:(NSArray<NSString *> *)arguments { self.lastCommand = arguments; if (!self.commands) self.commands = [NSMutableArray new]; [self.commands addObject:arguments]; }
- (void)selectSubtitle:(NSString *)trackId { [self command:@[@"lumex-select-sub", trackId]]; }
- (void)sendNotification:(NSString *)method params:(NSDictionary *)params {
    if ([params[@"type"] isEqual:@"rename-track"]) self.lastRename = params;
}
- (NSDictionary *)currentStatsDictionary { return self.mockStats ?: @{}; }
@end

static void require(BOOL condition, NSString *message) {
    if (!condition) { fprintf(stderr, "%s\n", message.UTF8String); exit(1); }
}
static NSArray<NSButton *> *trackRows(NativeHUD *hud) {
    CinemaMaterialPanel *card = (CinemaMaterialPanel *)hud.popover.contentViewController.view;
    NSStackView *menu = (NSStackView *)card.content.subviews.firstObject;
    for (NSView *view in menu.arrangedSubviews)
        if ([view isKindOfClass:NSScrollView.class])
            return ((NSStackView *)((NSScrollView *)view).documentView).arrangedSubviews;
    return @[];
}
int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        RecordingPlayer *player = [RecordingPlayer new];
        NSWindow *chromeWindow = [[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,640,360)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
        NSVisualEffectView *mpvTitlebar = [[NSVisualEffectView alloc] initWithFrame:NSMakeRect(0,332,640,28)];
        [chromeWindow.contentView addSubview:mpvTitlebar];
        [player styleWindow:chromeWindow];
        require(mpvTitlebar.superview == nil, @"mpv content titlebar remains visible");
        require(chromeWindow.toolbar == nil, @"Native toolbar returned");
        // mpv can reveal its titlebar again on pointer activity.
        mpvTitlebar.hidden = NO; mpvTitlebar.alphaValue = 1;
        [player styleWindow:chromeWindow];
        require(mpvTitlebar.superview == nil, @"mpv titlebar reappeared after activity");

        player.duration = 100; player.position = 10; player.volume = 10;
        player.mediaTitle = @"Dune Part Two"; player.mpvFullscreen = YES;
        NativeHUD *hud = [[NativeHUD alloc] initWithFrame:NSMakeRect(0,0,960,540)];
        hud.player = player;
        // Drag values must remain accepted after reaching the minimum.
        NSSlider *brightnessSlider = [NSSlider sliderWithValue:100 minValue:10 maxValue:500 target:hud action:@selector(brightness:)];
        for (NSNumber *nits in @[@203.37, @10, @349.72]) {
            brightnessSlider.doubleValue = nits.doubleValue;
            [brightnessSlider sendAction:brightnessSlider.action to:brightnessSlider.target];
            NSString *expected = [NSString stringWithFormat:@"%.0f", round(nits.doubleValue)];
            require([player.commands[player.commands.count-2] isEqual:@[@"set", @"sub-hdr-peak", expected]], @"Text brightness must use integer nits");
            require([player.lastCommand isEqual:@[@"set", @"image-subs-hdr-peak", expected]], @"Bitmap brightness must recover after minimum");
            require(player.subBrightness == round(nits.doubleValue), @"Brightness state must match integer nits");
        }

        hud.scrub.doubleValue = 0.7;
        require([hud.scrub sendAction:hud.scrub.action to:hud.scrub.target], @"Seek action disconnected");
        require([player.lastCommand[0] isEqual:@"seek"] && fabs([player.lastCommand[1] doubleValue]-70)<0.001, @"Seek did not dispatch requested position");
        hud.volumeSlider.doubleValue = 0.5;
        require([hud.volumeSlider sendAction:hud.volumeSlider.action to:hud.volumeSlider.target], @"Volume action disconnected");
        require([player.lastCommand[1] isEqual:@"volume"] && fabs([player.lastCommand[2] doubleValue]-75)<0.001, @"Volume did not dispatch requested level");
        // Stale observer values must not overwrite freshly committed input.
        [hud refresh];
        require(fabs(hud.scrub.doubleValue-0.7)<0.001 && fabs(hud.volumeSlider.doubleValue-0.5)<0.001, @"Sliders snapped back before command feedback");
        hud.scrub.feedbackAfter = 0; hud.volumeSlider.feedbackAfter = 0;
        hud.scrub.userTracking = YES; hud.volumeSlider.userTracking = YES;
        [hud refresh];
        require(fabs(hud.scrub.doubleValue-0.7)<0.001 && fabs(hud.volumeSlider.doubleValue-0.5)<0.001, @"Playback feedback overwrote active drag");
        hud.scrub.userTracking = NO; hud.volumeSlider.userTracking = NO;
        player.position = 70; player.volume = 75;
        [hud refresh];
        require(fabs(hud.scrub.doubleValue-0.7)<0.001 && fabs(hud.volumeSlider.doubleValue-0.5)<0.001, @"Sliders failed to accept confirmed playback state");
        for (NSView *panel in hud.subviews) for (NSView *view in panel.subviews)
            if ([view isKindOfClass:NSButton.class]) require(![((NSButton *)view).toolTip isEqual:@"Fullscreen"], @"Fullscreen HUD button still present");
        player.startupTransition = YES;
        [hud updateVisibilityAtPoint:NSZeroPoint now:NSProcessInfo.processInfo.systemUptime + 10];
        require(!hud.transport.hidden, @"Startup loading spinner must remain visible after idle timeout");
        player.startupTransition = NO;
        // Check layout at a narrow window, the reference viewport, and a wide display where the bar is capped.
        for (NSValue *size in @[[NSValue valueWithSize:NSMakeSize(640,360)], [NSValue valueWithSize:NSMakeSize(1600,900)],
                                [NSValue valueWithSize:NSMakeSize(2560,1440)]]) {
            [hud setFrameSize:size.sizeValue]; [hud layout];
            for (CinemaMaterialPanel *surface in hud.transportSurfaces) {
                require(NSContainsRect(hud.transport.bounds,NSInsetRect(surface.frame,-6,-6)), @"Transport must allow press animation overflow");
                require(!surface.clipsToBounds && !hud.transport.clipsToBounds, @"Transport must not clip glass animation");
            }
            CGFloat w = hud.bounds.size.width, scale = hud.hudScale;
            CGFloat expectedBarW = MIN(w - 24*scale, 1080*scale);
            require(fabs(NSMidX(hud.bottom.frame) - w/2) <= 1 && fabs(hud.bottom.frame.size.width - expectedBarW) <= 1,
                @"Timeline column must be centred and capped like the Windows HUD");
            require(hud.scrub.frame.size.width > hud.bottom.frame.size.width*0.8, @"Timeline must span most of the bar");
            require(fabs(NSMaxX(hud.trackPanel.frame) - hud.bottom.bounds.size.width) <= 1, @"Track pill must stay at the right edge of the timeline column");
            require(fabs(hud.volumePanel.frame.size.width - hud.volumePanel.frame.size.height) <= 1, @"Volume must be a speaker circle");
            require(NSMinX(hud.trackPanel.frame) - NSMaxX(hud.volumePanel.frame) >= 4*scale && fabs(NSMidY(hud.volumePanel.frame) - NSMidY(hud.trackPanel.frame)) <= 1,
                @"Speaker circle must sit left of the track pill with a gap");
            require(NSMaxX(hud.mediaLabel.frame) <= NSMinX(hud.volumePanel.frame), @"Title must not run under the volume control");
            require(NSMaxX(hud.inspector.frame) <= NSMaxX(hud.bottom.frame) + 1, @"Playback info card must not overhang the timeline column");
            require(NSMaxX(hud.clock.frame) <= NSMinX(hud.scrub.frame) && NSMinX(hud.remaining.frame) >= NSMaxX(hud.scrub.frame), @"Timestamp labels overlap the scrubber");
        }
        if (@available(macOS 26.0, *)) {
            for (CinemaMaterialPanel *panel in @[hud.volumePanel,hud.seekPanel,hud.trackPanel]) {
                require([panel.material isKindOfClass:NSGlassEffectView.class], @"HUD surface must use native Liquid Glass");
                require(((NSGlassEffectView *)panel.material).contentView == panel.content, @"Controls must be inside glass content view");
            }
            for (CinemaMaterialPanel *surface in hud.transportSurfaces)
                require([surface.material isKindOfClass:NSGlassEffectView.class] && ((NSGlassEffectView *)surface.material).style == NSGlassEffectViewStyleClear, @"Transport must use clear native glass");
        }
        require(hud.scrub.superview == hud.seekPanel.content && hud.volumeSlider.superview == hud.volumePanel.content, @"Sliders must remain inside glass content");
        // Hovering the speaker stretches its circle over the track pill; leaving collapses it again.
        require(hud.volumeSlider.hidden && hud.trackPanel.alphaValue == 1, @"Volume slider must start collapsed behind the speaker");
        NSPoint speakerPoint = [hud convertPoint:NSMakePoint(NSMidX(hud.muteButton.bounds),NSMidY(hud.muteButton.bounds)) fromView:hud.muteButton];
        hud.pointerActivity = YES; [hud wake];
        [hud updateVolumeHoverAtPoint:speakerPoint now:hud.activity];
        require(hud.volumeExpanded, @"Hovering the speaker must expand the volume slider");
        [hud setVolumeExpanded:NO animated:NO]; [hud setVolumeExpanded:YES animated:NO];
        require(!hud.volumeSlider.hidden && hud.trackPanel.alphaValue == 0 && NSMaxX(hud.volumePanel.frame) >= NSMaxX(hud.trackPanel.frame) - 1,
            @"Expanded volume must cover the track pill");
        require(NSContainsRect(hud.volumePanel.bounds, hud.volumeSlider.frame) && hud.volumeSlider.frame.size.width > 80
            && NSMinX(hud.volumeSlider.frame) >= NSMaxX(hud.muteButton.frame) && NSMinX(hud.muteButton.frame) == 0,
            @"Expanded slider must be fully revealed right of the speaker");
        [hud updateVolumeHoverAtPoint:NSMakePoint(-1,-1) now:hud.activity+0.1];
        require(hud.volumeExpanded, @"Volume must not collapse the instant the pointer leaves");
        [hud updateVolumeHoverAtPoint:NSMakePoint(-1,-1) now:hud.activity+1];
        require(!hud.volumeExpanded, @"Volume must collapse after the pointer leaves");
        [hud setVolumeExpanded:YES animated:NO]; [hud setVolumeExpanded:NO animated:NO];   // settle without waiting on the animation
        require(hud.volumeSlider.hidden && hud.trackPanel.alphaValue == 1 && NSMinX(hud.volumeSlider.frame) >= hud.volumePanel.bounds.size.width,
            @"Collapsing must restore the track pill and tuck the slider away");
        hud.pointerActivity = NO;
        NSPoint transportPoint = NSMakePoint(NSMidX(hud.transport.frame), NSMidY(hud.transport.frame));
        [hud wake];
        [hud updateVisibilityAtPoint:transportPoint now:hud.activity+2.375];
        if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion)
            require(fabs(hud.bottom.alphaValue-0.5)<0.01 && fabs(hud.fade.opacity-0.5)<0.01, @"HUD surfaces must fade together smoothly");
        [hud updateVisibilityAtPoint:transportPoint now:hud.activity+2.6];
        require(hud.transport.hidden && hud.bottom.hidden && hud.fade.hidden, @"Untouched startup must hide all HUD surfaces even beneath the pointer");
        hud.pointerActivity = YES; [hud wake];
        [hud updateVisibilityAtPoint:transportPoint now:hud.activity+2.6];
        require(!hud.transport.hidden, @"Actual pointer interaction must preserve control hover");
        [hud updateVisibilityAtPoint:NSMakePoint(-1,-1) now:hud.activity+2.6];
        require(hud.transport.hidden, @"Leaving controls must allow idle hiding");
        [hud updateVisibilityAtPoint:transportPoint now:hud.activity+2.7];
        require(hud.transport.hidden, @"Hidden controls must not capture hover");
        [hud wake];
        require(hud.bottom.alphaValue == 1 && !hud.ownsHiddenCursor, @"Wake must restore opacity and balance cursor hiding");
        require(!hud.transport.hidden && !hud.bottom.hidden, @"Activity must restore hidden controls");
        const char *snapshot = getenv("LUMEX_HUD_TEST_SNAPSHOT");
        if (snapshot) {
            [hud wake]; [hud display];
            NSBitmapImageRep *bitmap = [hud bitmapImageRepForCachingDisplayInRect:hud.bounds];
            [hud cacheDisplayInRect:hud.bounds toBitmapImageRep:bitmap];
            [[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:[NSString stringWithUTF8String:snapshot] atomically:YES];
        }
        CinemaSlider *subtitle = [hud subtitleSlider:100 min:10 max:500 label:@"HDR brightness" action:@selector(brightness:)];
        require([subtitle.cell isKindOfClass:CinemaSliderCell.class], @"Subtitle slider uses native appearance");
        subtitle.doubleValue = 120;
        require([subtitle sendAction:subtitle.action to:subtitle.target], @"Subtitle slider action disconnected");
        require([player.lastCommand[1] isEqual:@"image-subs-hdr-peak"] && [player.lastCommand[2] doubleValue] == 120, @"Subtitle brightness dispatch failed");
        NSWindow *window = [[NSWindow alloc] initWithContentRect:hud.bounds styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        window.contentView = hud; [window makeKeyAndOrderFront:nil];
        NSVisualEffectView *sentinel = [[NSVisualEffectView alloc] initWithFrame:NSMakeRect(0,0,20,20)];
        [hud addSubview:sentinel];
        [player hideTitlebarBackdropIn:window.contentView.superview];
        require(!sentinel.hidden && sentinel.alphaValue == 1 && sentinel.frame.size.width == 20, @"Titlebar cleanup damaged playback material");
        [sentinel removeFromSuperview];
        NSButton *anchor = [NSButton new]; anchor.frame = NSMakeRect(600,40,30,30); [hud addSubview:anchor];
        for (NSString *type in @[@"audio", @"sub"]) {
            BOOL sub = [type isEqual:@"sub"];
            anchor.tag = sub ? 2 : 1;
            player.trackList = @[
                @{@"id":@1, @"type":type, @"lang":@"eng"},
                @{@"id":@2, @"type":type, @"lang":@"sv-SE", @"default":@YES},
                @{@"id":@3, @"type":type, @"lang":@"fra"},
                @{@"id":@4, @"type":type, @"lang":@"und"}
            ];
            player.audioTrack = @"3"; player.subtitleTrack = @"3";
            [hud tracks:anchor];
            NSArray<NSButton *> *rows = trackRows(hud);
            require(rows.count == 5 && [rows.lastObject.title isEqual:@"Show all tracks"], @"Default menu must filter other languages and expose toggle");
            require([rows[1].identifier isEqual:sub ? @"sid:2" : @"aid:1"], @"Filtering must preserve default subtitle and audio order");
            require([rows[3].identifier isEqual:sub ? @"sid:4" : @"aid:4"], @"Unknown languages must stay visible");
            NSPopover *originalPopover = hud.popover;
            NSUInteger commandCount = player.commands.count;
            [rows.lastObject performClick:nil];
            rows = trackRows(hud);
            require(hud.popover == originalPopover && hud.activeTrackButton == anchor, @"Language toggle must retain native popover and trigger highlight");
            require(rows.count == 6 && [rows.lastObject.title isEqual:@"Show English / Swedish"], @"Show all must reveal other languages");
            require(sub ? !hud.showAllAudioTracks : !hud.showAllSubtitleTracks, @"Audio and subtitle language toggles must be independent");
            require(player.commands.count == commandCount && [player.audioTrack isEqual:@"3"] && [player.subtitleTrack isEqual:@"3"], @"Filtering must not change playback selection");
            [rows.lastObject performClick:nil];
            rows = trackRows(hud);
            require(rows.count == 5, @"Restoring filter must hide other languages");
            // Right-click turns a row into a text field holding its label.
            NSString *renameId = @"4", *renameKey = sub ? @"sub:4" : @"audio:4";
            TrackRowButton *unknown = (TrackRowButton *)rows[3];
            NSString *parsed = unknown.title;
            NSTextView *editor = [NSTextView new];
            NSEvent *rightClick = [NSEvent mouseEventWithType:NSEventTypeRightMouseDown location:NSZeroPoint modifierFlags:0
                timestamp:0 windowNumber:0 context:nil eventNumber:0 clickCount:1 pressure:1];
            [(TrackRowButton *)rows[0] rightMouseDown:rightClick];
            require(!hud.renameField, @"Off cannot be renamed");
            commandCount = player.commands.count;
            [unknown rightMouseDown:rightClick];
            require([hud.renameField.stringValue isEqual:parsed], @"The rename field must hold the shown label");
            hud.renameField.stringValue = @"  Director commentary ";
            [hud control:hud.renameField textView:editor doCommandBySelector:@selector(insertNewline:)];
            require(!hud.renameField && unknown.alphaValue == 1 && [unknown.title isEqual:@"Director commentary"] && [unknown.toolTip containsString:parsed], @"Enter must show the new name");
            NSDictionary *sent = @{@"type":@"rename-track", @"track":sub ? @"sub" : @"audio", @"id":renameId, @"name":@"Director commentary"};
            require([player.lastRename isEqual:sent], @"Enter must report the new name");
            require(player.commands.count == commandCount && hud.popover == originalPopover, @"Renaming must not select a track");
            player.lastRename = nil;
            [unknown rightMouseDown:rightClick];
            hud.renameField.stringValue = @"Discarded";
            [hud control:hud.renameField textView:editor doCommandBySelector:@selector(cancelOperation:)];
            require(!hud.renameField && !player.lastRename && [unknown.title isEqual:@"Director commentary"], @"Esc must keep the old name");
            [unknown rightMouseDown:rightClick];
            [hud finishTrackRename:YES];
            require(!player.lastRename, @"An unchanged name must not be sent");
            [unknown rightMouseDown:rightClick];
            hud.renameField.stringValue = @"";
            [hud finishTrackRename:YES];
            require([player.lastRename[@"name"] isEqual:@""] && [unknown.title isEqual:parsed], @"An empty name must restore the parsed label");
            player.trackNames = @{renameKey:@"From another computer"};
            [hud refreshTrackNames];
            require([unknown.title isEqual:@"From another computer"], @"Synced names must show in the open list");
            player.trackNames = nil; [hud refreshTrackNames];
            NSButton *choice = rows[1];
            NSString *expectedId = sub ? @"2" : @"1";
            [choice performClick:nil];
            NSArray *expectedCommand = sub ? @[@"lumex-select-sub", expectedId] : @[@"set", @"aid", expectedId];
            require([player.lastCommand isEqual:expectedCommand], @"Filtered row must select its original track ID");
            [hud popoverWillClose:[NSNotification notificationWithName:NSPopoverWillCloseNotification object:originalPopover]];
            [hud popoverDidClose:[NSNotification notificationWithName:NSPopoverDidCloseNotification object:originalPopover]];
        }
        for (NSString *type in @[@"sub", @"audio"]) {
            NSMutableArray *tracks = [NSMutableArray new];
            for (int i=0; i<40; i++) [tracks addObject:@{@"id":@(i), @"title":@"Original extended audio commentary / a very long track name that must fit inside the menu", @"type":type, @"default":@(i == 20)}];
            player.trackList = tracks; anchor.tag = [type isEqual:@"sub"] ? 2 : 1;
            [hud tracks:anchor];
            require(hud.activeTrackButton == anchor && anchor.state == NSControlStateValueOn && !anchor.isBordered, @"Open track picker must highlight its trigger");
            CinemaMaterialPanel *card = (CinemaMaterialPanel *)hud.popover.contentViewController.view;
            require([card isKindOfClass:CinemaMaterialPanel.class], @"Popover must have a native material card");
            if (@available(macOS 26.0, *)) require(((NSGlassEffectView *)card.material).style == NSGlassEffectViewStyleClear, @"Popover must use clear translucent glass");
            NSStackView *menu = (NSStackView *)card.content.subviews.firstObject;
            [menu layoutSubtreeIfNeeded];
            require(hud.popover.contentSize.height <= 420, @"Track menu exceeds height cap");
            NSScrollView *list = nil;
            for (NSView *view in menu.arrangedSubviews) if ([view isKindOfClass:NSScrollView.class]) list = (NSScrollView *)view;
            require(list && list.documentView.frame.size.height > list.contentSize.height, @"Long track list does not scroll");
            NSArray *rows = ((NSStackView *)list.documentView).arrangedSubviews;
            require([((NSButton *)rows[0]).identifier isEqual:[type isEqual:@"sub"] ? @"sid:no" : @"aid:no"], @"Off must stay first");
            require([((NSButton *)rows[1]).identifier isEqual:[type isEqual:@"sub"] ? @"sid:20" : @"aid:0"], @"Default subtitle must lead; audio order must stay unchanged");
            if ([type isEqual:@"sub"]) require([((NSButton *)rows[2]).identifier isEqual:@"sid:0"], @"Remaining subtitles must retain their order");
            NSButton *row = (NSButton *)((NSStackView *)list.documentView).arrangedSubviews.lastObject;
            require(row.frame.size.width <= 236 && row.lineBreakMode == NSLineBreakByTruncatingTail && [row.title isEqual:TrackLabel(tracks.lastObject)] && [row.toolTip containsString:tracks.lastObject[@"title"]], @"Long track names must truncate with full tooltip");
            require(menu.frame.origin.x >= 12, @"Menu content missing horizontal padding");
            if ([type isEqual:@"sub"]) {
                [hud openSubtitleSettings:nil];
                CinemaMaterialPanel *settingsCard = (CinemaMaterialPanel *)hud.popover.contentViewController.view;
                NSStackView *settings = (NSStackView *)settingsCard.content.subviews.firstObject;
                [settings layoutSubtreeIfNeeded];
                NSUInteger count = 0;
                for (NSView *view in settings.arrangedSubviews) {
                    if (![view isKindOfClass:CinemaMaterialPanel.class]) continue;
                    CinemaMaterialPanel *panel = (CinemaMaterialPanel *)view;
                    if (@available(macOS 26.0, *)) require([panel.material isKindOfClass:NSGlassEffectView.class], @"Subtitle setting must use native glass");
                    CinemaSlider *setting = (CinemaSlider *)panel.content.subviews.firstObject;
                    require([setting isKindOfClass:CinemaSlider.class], @"Subtitle slider missing from glass content");
                    require(setting.frame.origin.x >= 16 && setting.frame.origin.y >= 4, @"Slider missing padding");
                    BOOL brightness = setting.action == @selector(brightness:), size = setting.action == @selector(subtitleSize:);
                    setting.doubleValue = brightness ? 200 : size ? 150 : 20;
                    require([setting sendAction:setting.action to:setting.target], @"Glass subtitle slider action disconnected");
                    if (brightness) {
                        require([player.commands containsObject:@[@"set",@"sub-hdr-peak",@"200"]], @"Text subtitle brightness dispatch failed");
                        require([player.commands containsObject:@[@"set",@"image-subs-hdr-peak",@"200"]], @"Image subtitle brightness dispatch failed");
                    } else {
                        NSArray *expected = size ? @[@"set",@"sub-scale",@"1.50"] : @[@"set",@"sub-pos",@"80"];
                        require([player.lastCommand isEqual:expected], size ? @"Glass subtitle size dispatch failed" : @"Glass subtitle position dispatch failed");
                    }
                    count++;
                }
                require(count == 3, @"Subtitle size, position and brightness must have glass surfaces");
                [hud closeSubtitleSettings:nil];
                require(trackRows(hud).count == 41, @"Back must return to the subtitle list");
            }
            NSPopover *closed = hud.popover;
            [hud popoverWillClose:[NSNotification notificationWithName:NSPopoverWillCloseNotification object:closed]];
            require(!hud.activeTrackButton && anchor.state == NSControlStateValueOff, @"Highlight must clear at the start of dismissal");
            require([hud.trackHighlight hitTest:NSMakePoint(1,1)] == nil, @"Selection glass must not intercept clicks");
            [closed close];
            [hud popoverDidClose:[NSNotification notificationWithName:NSPopoverDidCloseNotification object:closed]];
            require(!hud.activeTrackButton && anchor.state == NSControlStateValueOff && !anchor.isBordered, @"Closed picker must clear its trigger highlight");
        }
        [hud tracks:anchor]; NSPopover *toggled = hud.popover;
        [hud tracks:anchor];
        // AppKit may still report shown during its closing animation.
        require(hud.popover == toggled && !hud.activeTrackButton && anchor.state == NSControlStateValueOff, @"Clicking the active picker trigger must dismiss rather than reopen it");
        NSButton *other = [NSButton new]; other.frame = NSMakeRect(640,40,30,30); other.tag = 2; [hud addSubview:other];
        [hud tracks:anchor]; NSPopover *previous = hud.popover; [hud tracks:other];
        [hud popoverDidClose:[NSNotification notificationWithName:NSPopoverDidCloseNotification object:previous]];
        require(hud.activeTrackButton == other && other.state == NSControlStateValueOn && anchor.state == NSControlStateValueOff, @"Switching pickers must highlight only the new trigger");
        [hud.popover close];
        [hud.popover close];
        NSButton *realTrigger = nil;
        for (NSView *view in hud.trackPanel.content.subviews)
            if (view.tag == 2) realTrigger = (NSButton *)view;
        require(realTrigger != nil, @"Subtitle trigger missing");
        [hud layout];
        NSRect original = realTrigger.frame;
        require(fabs(original.size.width-original.size.height)<0.001, @"Track trigger must be square");
        for (int i=0; i<20; i++) {
            [hud selectTrackButton:realTrigger];
            require(NSEqualRects(hud.trackHighlight.frame,original), @"Repeated selection changed circle bounds");
            [hud selectTrackButton:nil];
            require(NSEqualRects(hud.trackHighlight.frame,original), @"Dismissal changed circle bounds");
        }
        if (@available(macOS 27.0, *)) {
            if ([hud.trackPanel.material respondsToSelector:NSSelectorFromString(@"setEffectIsInteractive:")]) {
                require([[hud.trackPanel.material valueForKey:@"effectIsInteractive"] boolValue], @"Track pill must have interactive glass animation");
                require([[hud.trackHighlight.material valueForKey:@"effectIsInteractive"] boolValue], @"Track selection circle must have interactive glass animation");
            }
        }
        // Shift+I playback inspector: starts hidden, formats stats, passes hits through, and stays visible when HUD hides.
        require(hud.inspector.hidden, @"Playback inspector must start hidden");
        player.mockStats = @{
            @"video-format": @"hevc",
            @"video-params/w": @3840,
            @"video-params/h": @2160,
            @"container-fps": @23.976,
            @"video-bitrate": @24500000,
            @"video-params/gamma": @"pq",
            @"audio-codec-name": @"eac3",
            @"audio-bitrate": @768000,
            @"demuxer-cache-duration": @12.4,
            @"frame-drop-count": @0,
        };
        [hud toggleInspector];
        require(!hud.inspector.hidden, @"toggleInspector must show the inspector");
        require([hud.inspector.valueLabels[@"video-codec"].stringValue isEqualToString:@"hevc"], @"Inspector must show video codec");
        require([hud.inspector.valueLabels[@"video-resolution"].stringValue isEqualToString:@"3840 × 2160"], @"Inspector must format resolution");
        require([hud.inspector.valueLabels[@"video-bitrate"].stringValue isEqualToString:@"24.5 Mbps"], @"Inspector must format video bitrate");
        require([hud.inspector.valueLabels[@"hdr-source-format"].stringValue isEqualToString:@"HDR (PQ)"], @"Inspector must derive HDR (PQ) format");
        require([hud.inspector.valueLabels[@"audio-bitrate"].stringValue isEqualToString:@"768 kbps"], @"Inspector must format audio bitrate");
        require([hud.inspector.valueLabels[@"stream-buffer"].stringValue isEqualToString:@"12.4 s"], @"Inspector must format buffer duration");
        require([hud.inspector.valueLabels[@"video-hwdec"].stringValue isEqualToString:@"—"], @"Missing stats must display em dash");
        require([hud.inspector hitTest:NSMakePoint(10, 10)] == nil, @"Inspector must not intercept pointer events");
        hud.popover = nil;
        [hud updateVisibilityAtPoint:NSMakePoint(-1, -1) now:hud.activity + 10];
        require(hud.bottom.hidden && !hud.inspector.hidden, @"Inspector must stay visible after HUD idle hide");
        [hud toggleInspector];
        require(hud.inspector.hidden, @"Second toggleInspector must hide the inspector");
        // Info button sits to the right of Subtitles and opens the same transient native popover.
        require(hud.infoButton != nil && hud.infoButton.superview == hud.trackPanel.content, @"Info button missing from track pill");
        require(NSMinX(hud.infoButton.frame) > NSMaxX(realTrigger.frame), @"Info button must sit to the right of Subtitles");
        require(fabs(hud.infoButton.frame.size.width - hud.infoButton.frame.size.height) < 0.001, @"Info button must be square");
        [hud showInspectorPopover:hud.infoButton];
        require(hud.activeTrackButton == hud.infoButton && hud.popoverInspector != nil, @"Info button must open inspector popover and highlight trigger");
        require([hud.popoverInspector.valueLabels[@"video-codec"].stringValue isEqualToString:@"hevc"], @"Popover inspector must populate live stats");
        [hud showInspectorPopover:hud.infoButton];
        require(hud.activeTrackButton == nil, @"Second click on info button must dismiss popover");
        // A remote movie adds its host and connection above the columns, and only then makes the card taller.
        [hud toggleInspector];
        CGFloat localHeight = hud.inspector.preferredHeight;
        require(hud.inspector.remoteSection.superview == nil, @"Local movies must not show a remote host");
        player.remoteHost = @"lumex.example.com"; player.remoteConnection = @"84 Mbps · 23 ms";
        [hud updateRemoteConnection];
        CGFloat remoteHeight = hud.inspector.preferredHeight;
        require(hud.inspector.remoteSection.superview != nil && remoteHeight > localHeight, @"Remote section must be added with its own height");
        require([hud.inspector.valueLabels[@"remote-host"].stringValue isEqualToString:@"lumex.example.com"], @"Remote section must name the host");
        require(hud.inspector.remoteQualityRow.superview == nil, @"Quality must be left out when it cannot be chosen");
        player.remoteQualityEnabled = YES; player.remoteQuality = @"12mbps";
        [hud updateRemoteQuality];
        require([hud.inspector.valueLabels[@"remote-quality"].stringValue isEqualToString:@"12 Mbps"], @"Remote section must show the chosen quality");
        require(hud.inspector.preferredHeight > remoteHeight, @"The quality row must get its own height");
        player.remoteQualityEnabled = NO; player.remoteHost = nil; player.remoteConnection = nil;
        [hud updateRemoteQuality];
        require(hud.inspector.remoteSection.superview == nil && hud.inspector.preferredHeight == localHeight, @"The next local movie must remove the remote section");
        [hud toggleInspector];
        // Cmd+W closes the player on macOS (ignoring Caps Lock, rejecting other modifiers/keys).
        NSEvent *(^keyEvent)(NSString *, NSEventModifierFlags) = ^(NSString *chars, NSEventModifierFlags flags) {
            return [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint modifierFlags:flags
                timestamp:0 windowNumber:0 context:nil characters:chars charactersIgnoringModifiers:chars
                isARepeat:NO keyCode:13];
        };
        require(isClosePlayerShortcut(keyEvent(@"w", NSEventModifierFlagCommand)), @"Cmd+W must match close shortcut");
        require(isClosePlayerShortcut(keyEvent(@"W", NSEventModifierFlagCommand | NSEventModifierFlagCapsLock)), @"Cmd+W with Caps Lock must match close shortcut");
        require(!isClosePlayerShortcut(keyEvent(@"w", 0)), @"Plain W must not match close shortcut");
        require(!isClosePlayerShortcut(keyEvent(@"w", NSEventModifierFlagControl)), @"Ctrl+W must not match macOS close shortcut");
        require(!isClosePlayerShortcut(keyEvent(@"w", NSEventModifierFlagCommand | NSEventModifierFlagShift)), @"Cmd+Shift+W must not match close shortcut");
        require(!isClosePlayerShortcut(keyEvent(@"w", NSEventModifierFlagCommand | NSEventModifierFlagOption)), @"Cmd+Opt+W must not match close shortcut");
        require(!isClosePlayerShortcut(keyEvent(@"q", NSEventModifierFlagCommand)), @"Cmd+Q must not match close shortcut");
        require([player respondsToSelector:@selector(closePlayer:)], @"Player must implement closePlayer:");
        puts("PASS: native HUD seek/volume dispatch, drag feedback protection and fullscreen button removal");
    }
    return 0;
}
