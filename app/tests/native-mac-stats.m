// Exercise the real Cocoa RPC handler and libmpv event pump without creating a window.
#define main lumexHelperMain
#import "../native/mac/main.m"
#undef main

@interface StatsPlayer : Prototype
@property NSDictionary *reply;
@end
@implementation StatsPlayer
- (void)sendRpcResult:(id)requestId result:(NSDictionary *)result {
    if ([requestId isEqual:@42]) self.reply = result;
}
@end

static void require(BOOL ok, const char *reason) {
    if (!ok) { fprintf(stderr, "%s\n", reason); exit(1); }
}

int main(int argc, char **argv) {
    @autoreleasepool {
        require(argc == 2, "Expected the local test fixture");
        StatsPlayer *player = [StatsPlayer new];
        mpv_handle *mpv = player.mpv = mpv_create();
        require(mpv != NULL, "mpv_create failed");
        check(mpv_set_option_string(mpv, "config", "no"), "config");
        check(mpv_set_option_string(mpv, "vo", "null"), "vo");
        check(mpv_set_option_string(mpv, "ao", "null"), "ao");
        check(mpv_set_option_string(mpv, "hwdec", "no"), "hwdec");
        check(mpv_initialize(mpv), "mpv_initialize");
        const char *load[] = { "loadfile", argv[1], NULL };
        check(mpv_command_async(mpv, 0, load), "loadfile");
        for (;;) {
            mpv_event *event = mpv_wait_event(mpv, 3);
            if (event->event_id == MPV_EVENT_PLAYBACK_RESTART) break;
            require(event->event_id != MPV_EVENT_NONE && event->event_id != MPV_EVENT_END_FILE, "Fixture failed to start");
        }
        NSData *rpc = [@"{\"jsonrpc\":\"2.0\",\"method\":\"getStats\",\"id\":42}" dataUsingEncoding:NSUTF8StringEncoding];
        for (NSNumber *nits in @[@100, @500, @10, @164, @500]) {
            NSDictionary *params = @{@"brightness": nits};
            [player handleRpcLine:[NSJSONSerialization dataWithJSONObject:@{@"jsonrpc": @"2.0",
                @"method": @"setSubBrightness", @"id": @41, @"params": params} options:0 error:nil]];
            player.reply = nil;
            [player handleRpcLine:rpc];
            require(!player.reply && player.statsPending > 0, "Stats RPC blocked for a synchronous result");
            NSUInteger pending = player.statsPending;
            [player requestStats];
            require(player.statsPending == pending, "Second stats call started a duplicate batch");
            for (int i = 0; i < 1000 && !player.reply; i++) { [player pump]; usleep(1000); }
            require(player.reply && !player.statsPending, "Stats did not drain");
            require([player.reply[@"video-format"] length] && [player.reply[@"video-params/w"] doubleValue] > 0,
                    "Missing video properties");
            require([player.reply[@"sub-hdr-peak"] isEqual:nits] && [player.reply[@"image-subs-hdr-peak"] isEqual:nits],
                    "Subtitle brightness did not survive the stats read");
        }
        player.mpv = NULL;
        mpv_terminate_destroy(mpv);
        puts("Headless libmpv stats and HDR subtitle brightness passed");
    }
}
