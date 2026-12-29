#import "../native/mac-player-host/track-labels.h"
static void expect(NSDictionary *track, NSString *label) {
    NSString *actual = TrackLabel(track);
    if (![actual isEqual:label]) { fprintf(stderr, "Expected %s, got %s\n", label.UTF8String, actual.UTF8String); exit(1); }
}
int main(void) { @autoreleasepool {
    expect(@{@"id":@"no"}, @"Off");
    expect(@{@"id":@1, @"type":@"audio", @"lang":@"hin", @"title":@"Hindi DDP 2.0 ~ 224Kbps"}, @"Hindi · Dolby Digital Plus · Stereo");
    expect(@{@"id":@2, @"type":@"audio", @"lang":@"eng", @"codec":@"dts", @"channels":@"7.1", @"codec-profile":@"DTS-HD MA", @"title":@"Blade.Runner.2049.2017.2160p.BluRay.DTS-HD.MA"}, @"English · DTS-HD MA · 7.1");
    expect(@{@"id":@3, @"type":@"sub", @"lang":@"swe", @"codec":@"subrip", @"title":@"Blade.Runner.2049.2017.2160p.BluRay"}, @"Swedish · SRT");
    expect(@{@"id":@4, @"type":@"sub", @"lang":@"eng", @"forced":@YES, @"codec":@"hdmv_pgs_subtitle"}, @"English · Forced · PGS");
    expect(@{@"id":@5, @"type":@"sub", @"title":@"English.SDH"}, @"English · SDH");
    expect(@{@"id":@6, @"type":@"audio", @"lang":@"und", @"codec":@"aac", @"title":@"IT.2017.2160p"}, @"Unknown language · AAC · Track 6");
    expect(@{@"id":@7, @"type":@"sub", @"title":@"Swedishish.Forcefully"}, @"Unknown language · Subtitle 7");
    expect(@{@"id":@8, @"type":@"audio", @"lang":@"en-US", @"commentary":@YES}, @"English · Commentary");
    expect(@{@"id":@9, @"type":@"sub", @"lang":@"en", @"hearing-impaired":@YES}, @"English · SDH");
    for (NSString *lang in @[@"", @"und", @"mul", @"zxx", @"EN", @"eng", @"en_US", @"sv-SE", @"swe", @"Swedish"])
        if (!TrackHasPreferredLanguage(@{@"lang":lang}, @"en")) { fprintf(stderr, "Preferred language hidden: %s\n", lang.UTF8String); return 1; }
    for (NSString *lang in @[@"fr", @"fra", @"de-DE", @"jpn"])
        if (TrackHasPreferredLanguage(@{@"lang":lang}, @"en")) { fprintf(stderr, "Other language visible: %s\n", lang.UTF8String); return 1; }
    if (!TrackHasPreferredLanguage(@{}, nil) || !TrackHasPreferredLanguage(@{@"id":@"no"}, nil)) return 1;
    // The title's original language (TMDB ISO 639-1) is shown too, whatever code the track uses.
    for (NSString *lang in @[@"fr", @"fra", @"fre", @"fr-CA"])
        if (!TrackHasPreferredLanguage(@{@"lang":lang}, @"fr")) { fprintf(stderr, "Original language hidden: %s\n", lang.UTF8String); return 1; }
    if (!TrackHasPreferredLanguage(@{@"lang":@"jpn"}, @"ja") || TrackHasPreferredLanguage(@{@"lang":@"ger"}, @"fr")) return 1;
    if (![TrackPreferredLanguagesLabel(@"fr") isEqual:@"Show English / Swedish / French"]) return 1;
    if (![TrackPreferredLanguagesLabel(@"en") isEqual:@"Show English / Swedish"] || ![TrackPreferredLanguagesLabel(nil) isEqual:@"Show English / Swedish"]) return 1;
    // Movie-supplied text: bounded, never cut inside a character, and small once serialized.
    if (![BoundedText(@"Short", 160) isEqual:@"Short"] || ![BoundedText(@"a\nb\x01", 160) isEqual:@"a b "]) return 1;
    if (![BoundedText(@"abc😀", 4) isEqual:@"abc"] || ![BoundedText(@"abc😀d", 5) isEqual:@"abc😀"]) return 1;
    for (NSString *unit in @[@"\x01", @"字", @"😀", @"\"", @"/"]) {
        NSString *hostile = [@"" stringByPaddingToLength:5000 withString:unit startingAtIndex:0];
        NSMutableArray *tracks = [NSMutableArray array], *chapters = [NSMutableArray array];
        for (int i = 0; i < 128; i++) [tracks addObject:@{@"id":@(i), @"type":@"audio", @"selected":@NO, @"default":@NO, @"forced":@NO,
            @"hearing-impaired":@NO, @"visual-impaired":@NO, @"commentary":@NO, @"external":@NO, @"codec-profile":@"DTS-HD MA + DTS:X IMAX",
            @"title":BoundedText(hostile, 160), @"lang":BoundedText(hostile, 32), @"codec":@"hdmv_pgs_subtitle", @"channels":BoundedText(hostile, 32)}];
        for (int i = 0; i < 256; i++) [chapters addObject:@{@"title":BoundedText(hostile, 160), @"time":@(i * 1234.567891)}];
        NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"tracks":tracks, @"chapters":chapters} options:0 error:NULL];
        if (!json || json.length > 250 * 1024) { fprintf(stderr, "Hostile titles made a %lu-byte message\n", (unsigned long)json.length); return 1; }
    }
    puts("Track label tests passed");
} }
