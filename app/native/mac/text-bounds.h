#import <Foundation/Foundation.h>

// Shortens movie-supplied text for the JSON socket. Never splits a character: half of a
// surrogate pair cannot be serialized. Control characters, six bytes each in JSON, become spaces.
static NSString *BoundedText(NSString *text, NSUInteger max) {
    if (!text) return @"";
    NSCharacterSet *controls = [NSCharacterSet characterSetWithRange:NSMakeRange(0, 32)];
    NSString *clean = [[text componentsSeparatedByCharactersInSet:controls] componentsJoinedByString:@" "];
    if (clean.length <= max) return clean;
    return [clean substringToIndex:[clean rangeOfComposedCharacterSequenceAtIndex:max].location];
}
