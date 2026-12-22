#import <Foundation/Foundation.h>

// Titles are untrusted release metadata. Only extract bounded, recognized tokens.
static NSString *TrackMatch(NSString *text, NSString *pattern) {
    NSRegularExpression *re = [NSRegularExpression regularExpressionWithPattern:pattern options:NSRegularExpressionCaseInsensitive error:NULL];
    NSTextCheckingResult *match = [re firstMatchInString:text options:0 range:NSMakeRange(0, text.length)];
    return match ? [text substringWithRange:match.range] : nil;
}
// Shortens movie-supplied text for the JSON socket. Never splits a character: half of a
// surrogate pair cannot be serialized. Control characters, six bytes each in JSON, become spaces.
static NSString *BoundedText(NSString *text, NSUInteger max) {
    NSCharacterSet *controls = [NSCharacterSet characterSetWithRange:NSMakeRange(0, 32)];
    NSString *clean = [[text componentsSeparatedByCharactersInSet:controls] componentsJoinedByString:@" "];
    if (clean.length <= max) return clean;
    return [clean substringToIndex:[clean rangeOfComposedCharacterSequenceAtIndex:max].location];
}
static NSString *TrackLanguage(NSDictionary *track) {
    static NSDictionary *aliases;
    static NSLocale *english;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        english = [[NSLocale alloc] initWithLocaleIdentifier:@"en_US"];
        aliases = @{@"eng":@"en", @"swe":@"sv", @"hin":@"hi", @"fre":@"fr", @"fra":@"fr",
            @"ger":@"de", @"deu":@"de", @"spa":@"es", @"ita":@"it", @"jpn":@"ja",
            @"kor":@"ko", @"chi":@"zh", @"zho":@"zh", @"dut":@"nl", @"nld":@"nl",
            @"dan":@"da", @"nor":@"no", @"fin":@"fi", @"por":@"pt", @"rus":@"ru",
            @"ara":@"ar", @"pol":@"pl", @"tam":@"ta", @"tel":@"te", @"und":@"", @"mul":@"", @"zxx":@""};
    });
    NSString *tag = [track[@"lang"] lowercaseString] ?: @"";
    NSString *base = [[tag componentsSeparatedByCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"-_"]] firstObject];
    NSString *code = aliases[base] ?: base;
    if (code.length) {
        NSString *name = [english localizedStringForLanguageCode:code];
        if (name.length && ![name.lowercaseString isEqual:code]) return name;
    }
    NSString *title = track[@"title"] ?: @"";
    // Full language names are safer than short codes in filenames (e.g. IT, NO).
    NSString *name = TrackMatch(title, @"(?<![\\p{L}\\p{N}])(?:English|Swedish|Hindi|French|German|Spanish|Italian|Japanese|Korean|Chinese|Dutch|Danish|Norwegian|Finnish|Portuguese|Russian|Arabic|Polish|Tamil|Telugu)(?![\\p{L}\\p{N}])");
    return name ? name.capitalizedString : @"Unknown language";
}
// Reduce a track or TMDB language tag to one comparable code (ISO 639-1 where known).
static NSString *TrackCanonicalLanguage(NSString *raw) {
    static NSDictionary *aliases;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        aliases = @{@"eng":@"en", @"english":@"en", @"swe":@"sv", @"swedish":@"sv",
            @"ara":@"ar", @"ben":@"bn", @"bul":@"bg", @"cat":@"ca", @"ces":@"cs", @"cze":@"cs",
            @"chi":@"zh", @"zho":@"zh", @"cmn":@"zh", @"dan":@"da", @"deu":@"de", @"ger":@"de",
            @"dut":@"nl", @"nld":@"nl", @"ell":@"el", @"gre":@"el", @"est":@"et", @"fas":@"fa",
            @"per":@"fa", @"fin":@"fi", @"fra":@"fr", @"fre":@"fr", @"heb":@"he", @"hin":@"hi",
            @"hrv":@"hr", @"hun":@"hu", @"ind":@"id", @"isl":@"is", @"ice":@"is", @"ita":@"it",
            @"jpn":@"ja", @"kor":@"ko", @"lav":@"lv", @"lit":@"lt", @"mal":@"ml", @"mar":@"mr",
            @"msa":@"ms", @"may":@"ms", @"nor":@"no", @"nob":@"no", @"nno":@"no", @"nb":@"no",
            @"nn":@"no", @"pol":@"pl", @"por":@"pt", @"ron":@"ro", @"rum":@"ro", @"rus":@"ru",
            @"slk":@"sk", @"slo":@"sk", @"slv":@"sl", @"spa":@"es", @"srp":@"sr", @"tam":@"ta",
            @"tel":@"te", @"tha":@"th", @"tur":@"tr", @"ukr":@"uk", @"urd":@"ur", @"vie":@"vi",
            @"kan":@"kn", @"guj":@"gu", @"pan":@"pa", @"tgl":@"tl", @"fil":@"tl"};
    });
    NSString *tag = [raw isKindOfClass:NSString.class] ? raw.lowercaseString : @"";
    NSString *base = [[tag componentsSeparatedByCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"-_"]] firstObject] ?: @"";
    return aliases[base] ?: base;
}

// Match the Windows menu filter without changing labels or playback selection.
// English, Swedish, untagged tracks, and the title's original language are shown by default.
static BOOL TrackHasPreferredLanguage(NSDictionary *track, NSString *originalLanguage) {
    if ([[track[@"id"] description] isEqual:@"no"]) return YES;
    NSString *lang = TrackCanonicalLanguage(track[@"lang"]);
    if ([@[@"", @"und", @"mul", @"zxx", @"en", @"sv"] containsObject:lang]) return YES;
    NSString *original = TrackCanonicalLanguage(originalLanguage);
    return original.length > 0 && [lang isEqual:original];
}

// Label for the toggle that returns to the default-language view.
static NSString *TrackPreferredLanguagesLabel(NSString *originalLanguage) {
    NSString *original = TrackCanonicalLanguage(originalLanguage);
    if ([@[@"", @"und", @"mul", @"zxx", @"en", @"sv"] containsObject:original]) return @"Show English / Swedish";
    NSLocale *english = [[NSLocale alloc] initWithLocaleIdentifier:@"en_US"];
    NSString *name = [english localizedStringForLanguageCode:original];
    return [NSString stringWithFormat:@"Show English / Swedish / %@", name.length ? name : original];
}

static NSString *TrackLabel(NSDictionary *track) {
    if ([[track[@"id"] description] isEqual:@"no"]) return @"Off";
    BOOL sub = [track[@"type"] isEqual:@"sub"];
    NSString *title = track[@"title"] ?: @"";
    NSMutableArray *parts = [NSMutableArray arrayWithObject:TrackLanguage(track)];
    if ([track[@"forced"] boolValue] || TrackMatch(title, @"\\bforced\\b")) [parts addObject:@"Forced"];
    if (sub && ([track[@"hearing-impaired"] boolValue] || TrackMatch(title, @"\\b(?:SDH|hearing[ ._-]+impaired|closed[ ._-]+captions|CC)\\b"))) [parts addObject:@"SDH"];
    if (!sub && ([track[@"visual-impaired"] boolValue] || TrackMatch(title, @"\\b(?:audio[ ._-]+description|descriptive[ ._-]+audio)\\b"))) [parts addObject:@"Audio Description"];
    if ([track[@"commentary"] boolValue] || TrackMatch(title, @"\\bcommentary\\b")) [parts addObject:@"Commentary"];
    NSDictionary *codecs = @{@"eac3":@"Dolby Digital Plus", @"ac3":@"Dolby Digital", @"truehd":@"Dolby TrueHD",
        @"dts":@"DTS", @"aac":@"AAC", @"flac":@"FLAC", @"opus":@"Opus", @"mp3":@"MP3",
        @"subrip":@"SRT", @"srt":@"SRT", @"ass":@"ASS", @"ssa":@"SSA", @"hdmv_pgs_subtitle":@"PGS",
        @"dvd_subtitle":@"VobSub", @"webvtt":@"WebVTT"};
    NSString *rawCodec = [track[@"codec"] lowercaseString];
    NSString *codec = codecs[rawCodec ?: @""] ?: rawCodec.uppercaseString;
    if (!codec.length) {
        NSString *token = TrackMatch(title, @"\\b(?:DDP|EAC3|AC3|TrueHD|DTS|AAC|FLAC|Opus|MP3|SRT|ASS|SSA|PGS)\\b");
        codec = [token.lowercaseString isEqual:@"ddp"] ? @"Dolby Digital Plus" : (codecs[token.lowercaseString ?: @""] ?: token.uppercaseString);
    }
    NSString *profile = [track[@"codec-profile"] lowercaseString] ?: @"";
    if ([rawCodec isEqual:@"dts"] && ([profile containsString:@"master"] || [profile isEqual:@"dts-hd ma"] || TrackMatch(title, @"\\bDTS[ ._-]*HD[ ._-]*(?:MA|Master[ ._-]*Audio)\\b"))) codec = @"DTS-HD MA";
    if (codec.length) [parts addObject:codec];
    if (!sub) {
        NSString *channels = [track[@"channels"] description];
        if (!channels.length) channels = TrackMatch(title, @"(?<![0-9.])(?:1\\.0|2\\.0|5\\.1|7\\.1)(?![0-9.])");
        if (channels.length) [parts addObject:[channels isEqual:@"2.0"] || [channels isEqual:@"stereo"] ? @"Stereo" : channels];
    }
    // Keep an explicit identity when the language is unknown; never merge tracks.
    if ([parts[0] isEqual:@"Unknown language"]) [parts addObject:[NSString stringWithFormat:@"%@ %@", sub ? @"Subtitle" : @"Track", track[@"id"]]];
    return [parts componentsJoinedByString:@" · "];
}
