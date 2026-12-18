// Scarlet's resident frame compositor. AVFoundation supplies frame surfaces and
// Metal combines them at the requested output size without intermediate movies.
#import <AVFoundation/AVFoundation.h>
#import <ImageIO/ImageIO.h>
#import <Metal/Metal.h>
#import <CoreVideo/CoreVideo.h>
#import <simd/simd.h>
#include <cmath>
#include <cstring>
#include <deque>
#include <fcntl.h>
#include <iostream>
#include <memory>
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <string>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <unistd.h>
#include "SampleIndex.h"


static void require(bool success, NSString *message) {
    if (!success) @throw [NSException exceptionWithName:@"FrameError" reason:message userInfo:nil];
}

static id<MTLTexture> texture(CVMetalTextureCacheRef cache, CVPixelBufferRef pixels, MTLPixelFormat format, int plane, NSMutableArray *lease) {
    const bool planar = CVPixelBufferIsPlanar(pixels);
    size_t w = planar ? CVPixelBufferGetWidthOfPlane(pixels, plane) : CVPixelBufferGetWidth(pixels);
    size_t h = planar ? CVPixelBufferGetHeightOfPlane(pixels, plane) : CVPixelBufferGetHeight(pixels);
    CVMetalTextureRef wrapper = nullptr;
    CVReturn status = CVMetalTextureCacheCreateTextureFromImage(nullptr, cache, pixels, nullptr, format, w, h, plane, &wrapper);
    require(status == kCVReturnSuccess && wrapper, @"Could not map the video surface to Metal");
    id<MTLTexture> result = CVMetalTextureGetTexture(wrapper);
    [lease addObject:CFBridgingRelease(wrapper)];
    require(result != nil, @"Empty Metal texture");
    return result;
}

static CVPixelBufferRef newSurface(size_t width, size_t height) {
    CVPixelBufferRef pixels = nullptr;
    NSDictionary *attributes = @{ (id)kCVPixelBufferMetalCompatibilityKey: @YES,
                                   (id)kCVPixelBufferIOSurfacePropertiesKey: @{} };
    CVReturn status = CVPixelBufferCreate(nullptr, width, height, kCVPixelFormatType_32BGRA,
                                          (__bridge CFDictionaryRef)attributes, &pixels);
    require(status == kCVReturnSuccess, @"Cannot allocate video surface");
    return pixels;
}

// A plain color comes as a small PNG in the plan itself, in place of a path.
static NSString *const written = @"data:image/png;base64,";
static bool isImage(NSString *path) {
    return [path hasPrefix:written] || [@[@"png", @"jpg", @"jpeg", @"bmp"] containsObject:path.pathExtension.lowercaseString];
}

static struct stat stampOf(NSString *path) {
    struct stat stamp;
    require(path.isAbsolutePath && stat(path.fileSystemRepresentation, &stamp) == 0 && S_ISREG(stamp.st_mode),
            @"A local media file is required");
    return stamp;
}
static bool unchanged(const struct stat &stamp, NSString *path) {
    struct stat s;
    return stat(path.fileSystemRepresentation, &s) == 0 && s.st_dev == stamp.st_dev && s.st_ino == stamp.st_ino &&
        s.st_size == stamp.st_size && s.st_mtimespec.tv_sec == stamp.st_mtimespec.tv_sec &&
        s.st_mtimespec.tv_nsec == stamp.st_mtimespec.tv_nsec && s.st_ctimespec.tv_sec == stamp.st_ctimespec.tv_sec &&
        s.st_ctimespec.tv_nsec == stamp.st_ctimespec.tv_nsec;
}

// A still is read once, on another core, and stays in memory. All layers that show it share the one surface.
@interface Still : NSObject {
    struct stat stamp;
    CGImageSourceRef file;
    CVPixelBufferRef image;
    dispatch_group_t reading;
    NSException *failure;
}
@property(nonatomic, readonly) size_t bytes;
@property(nonatomic) NSUInteger needed; // The last picture that shows it, as far as is known.
- (instancetype)initWithPath:(NSString *)path;
- (void)readOn:(NSOperationQueue *)queue;
- (BOOL)matches:(NSString *)path;
- (CVPixelBufferRef)pixels;
@end

// A photo or a screenshot may say which colors its numbers mean (a profile, EXIF, cICP, gAMA). FFmpeg draws
// the numbers as they are, so nothing is converted here either. Takes the image and returns one to release.
static CGImageRef withoutColorNote(CGImageRef still) {
    CGColorSpaceRef from = CGImageGetColorSpace(still), rgb = CGColorSpaceCreateDeviceRGB(), to = nullptr;
    CGColorSpaceModel model = from ? CGColorSpaceGetModel(from) : kCGColorSpaceModelUnknown;
    if (model == kCGColorSpaceModelRGB) to = CGColorSpaceRetain(rgb);
    else if (model == kCGColorSpaceModelMonochrome) to = CGColorSpaceCreateDeviceGray();
    else if (model == kCGColorSpaceModelIndexed && CGColorSpaceGetModel(CGColorSpaceGetBaseColorSpace(from)) == kCGColorSpaceModelRGB) {
        std::vector<unsigned char> colors(3 * CGColorSpaceGetColorTableCount(from));
        CGColorSpaceGetColorTable(from, colors.data());
        to = CGColorSpaceCreateIndexed(rgb, CGColorSpaceGetColorTableCount(from) - 1, colors.data());
    }
    CGImageRef plain = to ? CGImageCreateCopyWithColorSpace(still, to) : nullptr;
    CGColorSpaceRelease(rgb);
    CGColorSpaceRelease(to);
    if (!plain) return still;
    CGImageRelease(still);
    return plain;
}

@implementation Still
- (instancetype)initWithPath:(NSString *)path {
    self = [super init];
    if (!self) return nil;
    if ([path hasPrefix:written]) {
        NSData *bytes = [[NSData alloc] initWithBase64EncodedString:[path substringFromIndex:written.length] options:0];
        if (bytes) file = CGImageSourceCreateWithData((__bridge CFDataRef)bytes, nullptr);
    } else {
        stamp = stampOf(path);
        file = CGImageSourceCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:path], nullptr);
    }
    require(file && CGImageSourceGetCount(file), @"Cannot open the still image");
    // The header is enough to make room for it.
    NSDictionary *info = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(file, 0, nullptr));
    _bytes = 4 * [info[(id)kCGImagePropertyPixelWidth] unsignedLongValue] * [info[(id)kCGImagePropertyPixelHeight] unsignedLongValue];
    return self;
}
- (void)readOn:(NSOperationQueue *)queue {
    reading = dispatch_group_create();
    dispatch_group_enter(reading);
    [queue addOperationWithBlock:^{
        @try { [self read]; }
        @catch (NSException *error) { self->failure = error; }
        dispatch_group_leave(self->reading);
    }];
}
- (void)read {
    CGImageRef still = CGImageSourceCreateImageAtIndex(file, 0, nullptr);
    CFRelease(file);
    file = nullptr;
    require(still, @"Cannot read the still image");
    still = withoutColorNote(still);
    size_t w = CGImageGetWidth(still), h = CGImageGetHeight(still);
    @try {
        require(w && h && w <= 16384 && h <= 16384 && w*h <= 64000000, @"Image exceeds the surface limit");
        image = newSurface(w, h);
        CVPixelBufferLockBaseAddress(image, 0);
        CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
        CGContextRef canvas = CGBitmapContextCreate(CVPixelBufferGetBaseAddress(image), w, h, 8,
            CVPixelBufferGetBytesPerRow(image), space, kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst);
        CGColorSpaceRelease(space);
        if (canvas) {
            CGContextSetBlendMode(canvas, kCGBlendModeCopy);
            CGContextDrawImage(canvas, CGRectMake(0, 0, w, h), still);
            CGContextRelease(canvas);
        }
        CVPixelBufferUnlockBaseAddress(image, 0);
        require(canvas, @"Cannot draw the still image");
    } @finally { CGImageRelease(still); }
}
- (BOOL)matches:(NSString *)path { return [path hasPrefix:written] || unchanged(stamp, path); }
- (CVPixelBufferRef)pixels {
    dispatch_group_wait(reading, DISPATCH_TIME_FOREVER);
    if (failure) @throw failure;
    return image;
}
- (void)dealloc {
    if (file) CFRelease(file);
    if (image) CVPixelBufferRelease(image);
}
@end

// Closing a decoder takes some 10 ms, and nothing has to wait for it.
static void letGo(AVAssetReader *reader) {
    if (reader) dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ [reader cancelReading]; });
}

// Whether two layers of one recording ask for the same picture.
static bool samePicture(NSDictionary *a, NSDictionary *b) {
    for (NSString *key in @[@"time", @"seek", @"step", @"sourceStart", @"sourceIn", @"sourceOut"])
        if (a[key] != b[key] && ![a[key] isEqual:b[key]]) return false;
    return true;
}

// Retain only the current sample. Continue decoding over a short forward move,
// but use the file's sync sample index for a jump or reverse seek.
@interface FrameSource : NSObject {
    NSString *file;
    AVURLAsset *asset;
    AVAssetTrack *track;
    AVAssetReader *reader;
    AVAssetReaderTrackOutput *output;
    CMSampleBufferRef sample;
    NSDictionary *asked; // The layer that the sample was read for.
    struct stat stamp;
    double lastPTS, anchor, firstPTS;
    NSInteger index;
    CMTimeMapping clock; // From the file's own picture times to the track's.
    BOOL anchored, indexed;
    BOOL alpha, onSide, fullRange, ownCodes; // Whether its codes use the full range, and are handed over as they are.
    dispatch_group_t reading;
}
@property(nonatomic) BOOL tenBit;
@property(nonatomic, readonly) double rate;
@property(nonatomic, readonly) NSDictionary *next; // The layer that it was last told to read ahead.
@property(nonatomic) NSUInteger shown; // The last picture that it was read for.
- (instancetype)initWithPath:(NSString *)path;
- (instancetype)initWithSource:(FrameSource *)other;
- (BOOL)matches:(NSString *)path;
- (void)readAhead:(NSDictionary *)layer indexedSeek:(BOOL)enabled;
- (void)readFrom:(CMTime)start;
- (CVPixelBufferRef)pixelsForLayer:(NSDictionary *)layer indexedSeek:(BOOL)enabled;
@end

@implementation FrameSource
@synthesize rate;
- (instancetype)initWithPath:(NSString *)path {
    self = [super init];
    if (!self) return nil;
    stamp = stampOf(path);
    require([@[@"mp4", @"mov", @"m4v"] containsObject:path.pathExtension.lowercaseString], @"Unsupported movie type");
    file = path;
    return self;
}
// Another place in the same recording.
- (instancetype)initWithSource:(FrameSource *)other {
    self = [super init];
    if (!self) return nil;
    file = other->file;
    asset = other->asset;
    track = other->track;
    stamp = other->stamp;
    rate = other->rate;
    clock = other->clock;
    indexed = other->indexed;
    alpha = other->alpha;
    onSide = other->onSide;
    fullRange = other->fullRange;
    _tenBit = other.tenBit;
    return self;
}
- (void)open {
    asset = [AVURLAsset URLAssetWithURL:[NSURL fileURLWithPath:file] options:@{AVURLAssetPreferPreciseDurationAndTimingKey:@YES}];
    track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
    // A phone held upright records on its side, and notes how to turn that. The reader leaves it to the plan.
    const CGAffineTransform turn = track.preferredTransform;
    onSide = turn.a == turn.d && turn.b == -turn.c && ((turn.a == -1 && !turn.b) || (!turn.a && fabs(turn.b) == 1));
    require(track && (onSide || CGAffineTransformIsIdentity(turn)), @"Missing, mirrored or scaled picture track");
    CMFormatDescriptionRef desc = (__bridge CMFormatDescriptionRef)track.formatDescriptions.firstObject;
    require(desc, @"Unknown video format");
    FourCharCode codec = CMFormatDescriptionGetMediaSubType(desc);
    alpha = codec == kCMVideoCodecType_AppleProRes4444 || codec == kCMVideoCodecType_AppleProRes4444XQ;
    fullRange = [(__bridge id)CMFormatDescriptionGetExtension(desc, kCMFormatDescriptionExtension_FullRangeVideo) boolValue];
    require(alpha || codec == kCMVideoCodecType_H264 || codec == kCMVideoCodecType_HEVC,
            @"Movie requires the compatibility renderer");
    require(alpha || ![track hasMediaCharacteristic:AVMediaCharacteristicContainsAlphaChannel],
            @"A movie with auxiliary alpha needs the compatibility renderer");
    // The index can be used where the track is the whole file, from its first picture on.
    AVAssetTrackSegment *whole = track.segments.lastObject;
    if (whole && !whole.empty && track.canProvideSampleCursors &&
        (track.segments.count == 1 || (track.segments.count == 2 && track.segments.firstObject.empty))) {
        clock = whole.timeMapping;
        indexed = !CMTimeCompare([track makeSampleCursorAtFirstSampleInDecodeOrder].presentationTimeStamp, clock.source.start);
    }
    const double pictures = track.nominalFrameRate;
    require(pictures > 0 && pictures < 500, @"Unsupported frame rate");
    rate = pictures;
}
- (BOOL)matches:(NSString *)path { return unchanged(stamp, path); }
- (void)dealloc {
    letGo(reader);
    if (sample) CFRelease(sample);
}
// Open, seek and decode on another core. The call for this picture waits for it. If it failed, that call starts over.
- (void)readAhead:(NSDictionary *)layer indexedSeek:(BOOL)enabled {
    _next = layer;
    reading = dispatch_group_create();
    dispatch_group_async(reading, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ @autoreleasepool {
        @try { [self read:layer indexedSeek:enabled]; }
        @catch (...) { [self forget]; }
    } });
}
- (CVPixelBufferRef)pixelsForLayer:(NSDictionary *)layer indexedSeek:(BOOL)enabled {
    if (reading) dispatch_group_wait(reading, DISPATCH_TIME_FOREVER);
    reading = nil;
    return [self read:layer indexedSeek:enabled];
}
- (void)forget {
    anchored = NO;
    asked = nil;
    if (sample) { CFRelease(sample); sample = nullptr; }
}
- (void)seek:(double)start { [self readFrom:CMTimeMakeWithSeconds(fmax(0., start), 1000000)]; }
- (void)readFrom:(CMTime)start {
    letGo(reader);
    if (sample) { CFRelease(sample); sample = nullptr; }
    NSError *error = nil;
    reader = [[AVAssetReader alloc] initWithAsset:asset error:&error];
    require(reader, error.localizedDescription ?: @"Cannot create media reader");
    NSDictionary *settings = @{
        (id)kCVPixelBufferPixelFormatTypeKey: @(alpha ? kCVPixelFormatType_32BGRA :
            self.tenBit ? (ownCodes ? kCVPixelFormatType_420YpCbCr10BiPlanarFullRange : kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange) :
            ownCodes ? kCVPixelFormatType_420YpCbCr8BiPlanarFullRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
        (id)kCVPixelBufferMetalCompatibilityKey: @YES, (id)kCVPixelBufferIOSurfacePropertiesKey: @{}
    };
    output = [AVAssetReaderTrackOutput assetReaderTrackOutputWithTrack:track outputSettings:settings];
    output.alwaysCopiesSampleData = NO;
    require([reader canAddOutput:output], @"Unsupported decoder output");
    [reader addOutput:output];
    reader.timeRange = CMTimeRangeMake(start, kCMTimePositiveInfinity);
    require([reader startReading], reader.error.localizedDescription ?: @"Cannot start media reader");
}
// Reading begins a little before its target. Where that reaches back over the independent picture that the target
// needs, the whole group before it would be decoded for nothing. Begin exactly there instead.
- (BOOL)readIndependentAfter:(double)start before:(double)threshold {
    if (!indexed) return NO;
    auto time = [&](AVSampleCursor *at) { return CMTimeMapTimeFromRangeToRange(at.presentationTimeStamp, clock.source, clock.target); };
    AVSampleCursor *at = [track makeSampleCursorWithPresentationTimeStamp:CMTimeMapTimeFromRangeToRange(
        CMTimeMakeWithSeconds(fmax(0., threshold), track.naturalTimeScale), clock.target, clock.source)];
    if (!at || (CMTimeGetSeconds(time(at)) < threshold - 1e-7 && [at stepInPresentationOrderByCount:1] != 1)) return NO;
    while (!at.currentSampleSyncInfo.sampleIsFullSync)
        if ([at stepInPresentationOrderByCount:-1] != -1 || CMTimeGetSeconds(time(at)) <= start) return NO;
    const CMTime independent = time(at);
    if (CMTimeGetSeconds(independent) <= start) return NO;
    [self readFrom:independent];
    sample = [output copyNextSampleBuffer];
    lastPTS = sample ? CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)) : INFINITY;
    return indexed = fabs(lastPTS - CMTimeGetSeconds(independent)) <= 1e-7; // Never trust an index that was wrong once.
}
- (CVPixelBufferRef)pixelsAt:(double)seconds seek:(BOOL)seek step:(NSInteger)step
                    sourceIn:(double)begin sourceOut:(double)end {
    const double half = 0.5 / rate;
    require(step >= 0 && step <= 4096, @"Invalid sample step");
    const double threshold = seek ? CMTimeGetSeconds(CMTimeMakeWithSeconds(seconds, track.naturalTimeScale)) : seconds - half;
    bool continuing = seek && anchored && anchor == seconds && index <= step && lastPTS < end;
    // Read one extra sample before a random target. A time-range start can
    // truncate a sample's presentation time, so never use it as a seek match.
    if (!continuing) {
        if (!sample || !output || lastPTS >= end || lastPTS > threshold + 1e-7 || seconds > lastPTS + 8. / rate) {
            // A short tail can need the picture immediately before the seek.
            const bool tail = end - seconds < 1.5 / rate;
            const double start = seconds - (tail ? 2.25 : 1.25) / rate;
            if (tail || ![self readIndependentAfter:start before:threshold]) [self seek:start];
        }
        index = -1;
        anchor = seconds;
        anchored = seek;
        if (sample && lastPTS >= threshold - 1e-7) { index = 0; firstPTS = lastPTS; }
    }
    while (index < step) {
        CMSampleBufferRef next = [output copyNextSampleBuffer];
        // A seek can land just across a trim even when the requested picture
        // starts inside it. Hold the final legal picture, including at EOF.
        // Discard the cursor after consuming lookahead so the next clip can
        // still read the first excluded sample.
        if (std::isfinite(end) && (next ? CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(next)) >= end
                                        : reader.status == AVAssetReaderStatusCompleted)) {
            if (next) CFRelease(next);
            anchored = NO;
            output = nil;
            require(sample && lastPTS >= begin && lastPTS < end && end - lastPTS <= 1.5 / rate + .001,
                    @"No picture inside source trim");
            CVPixelBufferRef held = CMSampleBufferGetImageBuffer(sample);
            require(held, @"No decoded picture");
            return held;
        }
        require(next, reader.error.localizedDescription ?: [NSString stringWithFormat:@"No picture at %.8f step %ld (last %.8f, index %ld, end %.8f)", seconds, (long)step, lastPTS, (long)index, CMTimeGetSeconds(asset.duration)]);
        if (sample) CFRelease(sample);
        sample = next;
        lastPTS = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample));
        require(std::isfinite(lastPTS), @"Missing frame time");
        if (lastPTS >= threshold - 1e-7 && ++index == 0) firstPTS = lastPTS;
    }
    // A seek can land almost a frame beyond its target. That initial phase
    // must remain stable as we advance. A missing picture must not shift the rest.
    require(!seek || fabs(lastPTS - firstPTS - step / rate) <= .25 / rate + .001, @"Irregular source timing");
    require(fabs(firstPTS - seconds) <= (seek ? 1. / rate : half) + 0.001,
            [NSString stringWithFormat:@"Expected source %.8f step %ld at rate %.6f, decoded %.8f", seconds, (long)step, rate, lastPTS]);
    CVPixelBufferRef result = CMSampleBufferGetImageBuffer(sample);
    require(result, @"No decoded picture");
    return result;
}
// The same picture is asked for again after it was read ahead, and wherever a clip is slower than the video.
- (CVPixelBufferRef)read:(NSDictionary *)layer indexedSeek:(BOOL)enabled {
    if (!rate) [self open];
    require(!onSide || layer[@"rotation"], @"A recording on its side needs its turn");
    // The reader would turn full range into video range. A color table is made for the codes in the file.
    if (ownCodes != (fullRange && layer[@"look"])) {
        ownCodes = !ownCodes;
        [self forget];
    }
    if (asked && samePicture(asked, layer)) return CMSampleBufferGetImageBuffer(sample);
    asked = nil;
    CVPixelBufferRef pixels = [self find:layer indexedSeek:enabled];
    asked = [layer copy];
    return pixels;
}
- (CVPixelBufferRef)find:(NSDictionary *)layer indexedSeek:(BOOL)enabled {
    const double seconds = [layer[@"time"] doubleValue];
    const BOOL seek = [layer[@"seek"] boolValue];
    const NSInteger step = [layer[@"step"] integerValue];
    const double begin = [layer[@"sourceIn"] doubleValue];
    const double end = layer[@"sourceOut"] ? [layer[@"sourceOut"] doubleValue] : INFINITY;
    require(begin >= 0 && begin < end, @"Invalid source trim");
    require(std::isfinite(seconds) && seconds >= 0, @"Invalid frame time");
    const bool continuing = anchored && anchor == seconds && index <= step;
    if (enabled && seek && !alpha && step >= 8 && step <= 4096 &&
        (!continuing || step - index >= 8) && asset.providesPreciseDurationAndTiming && track.formatDescriptions.count == 1) {
        SamplePosition position;
        if (position.locate(track, layer) && position.time() < end && CMTIME_IS_NUMERIC(position.cursor.decodeTimeStamp) &&
            !CMTimeCompare(position.cursor.presentationTimeStamp, position.cursor.decodeTimeStamp) &&
            fabs(position.time() - position.anchor - step / rate) <= .25 / rate + .001) {
            const double target = position.time();
            @try {
                CVPixelBufferRef pixels = [self pixelsAt:target seek:YES step:0 sourceIn:begin sourceOut:end];
                if (fabs(lastPTS - target) <= 1e-7) {
                    // Keep the original phase for following steps and later requests.
                    anchor = seconds;
                    firstPTS = position.anchor;
                    index = step;
                    return pixels;
                }
            } @catch (NSException *error) {
                if (![error.name isEqual:@"FrameError"]) @throw;
            }
            // A clipped or missing sample cannot seed the regular decode.
            [self forget];
        }
    }
    return [self pixelsAt:seconds seek:seek step:step sourceIn:begin sourceOut:end];
}
@end

// One draw per layer. The transfer curve stays in video space, matching
// Scarlet's existing SDR overlays. The blend stage takes premultiplied color.
static NSString *shader = @R"METAL(
#include <metal_stdlib>
using namespace metal;
struct Params {
    float4 dest, crop, canvas, style, border, shadow, tint, check;
    float4 turn;   // Cosine and sine of the clockwise turn about the middle, then 1 where the picture is mirrored, each way.
    float4 mask;   // The middle and half the size of a rounded rectangle that the finished layer is seen through.
    float4 window; // Its corner radius, how much its edge fades in a pixel, and the cosine and sine of its turn.
    float4 fade;   // A color that the finished layer is on its way to, and how much of its own brightness is left.
    float4 left;   // How much of its own color is left.
};
// A clip's color adjustments: how a recording's codes become a color, and where that is in the table. shared/look.hpp
// describes the file. `codes` turns a sample into a code from 0 to 1. Without a table there are no shades.
struct Look { float from, to, offset, scale, chroma, rv, gu, gv, bu, codes, shades; };
struct Vertex { float4 position [[position]]; };
bool turned(constant Params &p) { return any(p.turn.xy != float2(1, 0)); }
vertex Vertex vertexMain(uint id [[vertex_id]], constant Params &p [[buffer(0)]]) {
    float2 corner = float2(id & 1, id >> 1);
    float pad = p.style.z > 0 ? 3 * p.shadow.z + (turned(p) ? length(p.shadow.xy) : max(abs(p.shadow.x), abs(p.shadow.y))) : 0.;
    pad += 1 + p.style.w; // An edge between two pixels covers part of the outer one.
    float2 box = abs(p.turn.x) * p.dest.zw + abs(p.turn.y) * p.dest.wz;
    float2 xy = p.dest.xy + (p.dest.zw - box) * .5 - pad + (box + 2 * pad) * corner;
    return { float4(xy / p.canvas.xy * float2(2,-2) + float2(-1,1), 0, 1) };
}
// A place on the canvas as the layer lay before its turn, from its corner.
float2 upright(float2 at, constant Params &p) {
    float2 q = at - p.dest.xy;
    if (!turned(p)) return q;
    float2 c = q - p.dest.zw * .5;
    return float2(dot(c, p.turn.xy), dot(c, float2(-p.turn.y, p.turn.x))) + p.dest.zw * .5;
}
// The same place in the picture.
float2 mirrored(float2 q, constant Params &p) { return select(q, p.dest.zw - q, p.turn.zw > 0); }
// How far a point is from the edge of a rounded rectangle around zero, given half its size. Negative inside.
float rounded(float2 q, float2 size, float radius) {
    float2 d = abs(q) - size + radius;
    return length(max(d,0.f)) + min(max(d.x,d.y),0.f) - radius;
}
// The same for the outside of the border, which is round only around a rounded picture.
float outer(float2 q, float2 size, constant Params &p) {
    return p.style.y > 0 ? rounded(q, size, p.style.y) - p.style.w : rounded(q, size + p.style.w, 0);
}
// How much of a shadow falls at a distance from the edge of what casts it. Normal CDF approximation.
float fallen(float whole, float distance, constant Params &p) { return whole / (1. + exp(1.702 * (distance / p.shadow.z))); }
float4 weights(float t) {
    float u = 1 - t;
    return float4(-.6*t*u*u, 1 - 2.4*t*t + 1.4*t*t*t, 1 - 2.4*u*u + 1.4*u*u*u, -.6*u*t*t);
}
// A movie with alpha stores the full color of each pixel. It counts for as much as the pixel covers, so that is
// multiplied in before pixels are mixed, or the black of clear ones would darken a soft edge.
float4 pixel(texture2d<float> input, int2 at, bool straight) {
    float4 color = input.read(uint2(at));
    if (straight) color.rgb *= color.a;
    return color;
}
float4 linear(texture2d<float> input, float2 uv, bool straight) {
    constexpr sampler linearSampler(coord::normalized, address::clamp_to_edge, filter::linear);
    if (!straight) return input.sample(linearSampler, uv);
    int2 size = int2(input.get_width(), input.get_height());
    float2 pos = uv * float2(size) - .5, f = fract(pos);
    int2 a = clamp(int2(floor(pos)), int2(0), size - 1), b = min(a + 1, size - 1);
    return mix(mix(pixel(input, a, true), pixel(input, int2(b.x, a.y), true), f.x),
               mix(pixel(input, int2(a.x, b.y), true), pixel(input, b, true), f.x), f.y);
}
float4 cubic(texture2d<float> input, float2 uv, float4 crop, bool straight = false) {
    float2 size = float2(input.get_width(), input.get_height());
    float2 pos = uv * size - .5, f = fract(pos);
    float4 wx = weights(f.x), wy = weights(f.y);
    int2 base = int2(floor(pos)) - 1;
    int2 first = clamp(int2(round(crop.xy * size)), int2(0), int2(size)-1);
    int2 last = max(first, min(int2(size),int2(round((crop.xy + crop.zw) * size))) - 1);
    float4 value = 0;
    for (int y = 0; y < 4; y++) {
        float4 row = 0;
        for (int x = 0; x < 4; x++)
            row += pixel(input, clamp(base + int2(x,y), first, last), straight) * wx[x];
        value += row * wy[y];
    }
    return value;
}
// Four samples skip pixels past a reduction of four, and a small picture shimmers. There, everything under a pixel of the
// canvas counts, by how much of it lies there. One sample between two pixels takes both of them, each by its share.
bool isFar(float2 span) { return span.x >= .999 && max(span.x, span.y) > 4.01; }
float2 share(float at, float pair, float from, float to) {
    float begin = clamp(at, from, to), middle = clamp(at + pair * .5f, from, to), end = clamp(at + pair, from, to);
    return float2(end - begin, at + pair * .5f - .5f + (end - middle) / max(end - begin, 1e-6f));
}
float4 averaged(texture2d<float> input, float2 uv, float2 step, float4 crop, bool straight = false) {
    float2 size = float2(input.get_width(), input.get_height());
    float2 from = max(uv - step * .5, crop.xy) * size, to = min(uv + step * .5, crop.xy + crop.zw) * size;
    float2 pair = max(ceil((to - from) / 64), 2); // A dot of a picture need not read all of it.
    float4 total = 0;
    for (float y = floor(from.y); y < to.y; y += pair.y) {
        float2 down = share(y, pair.y, from.y, to.y);
        for (float x = floor(from.x); x < to.x; x += pair.x) {
            float2 across = share(x, pair.x, from.x, to.x);
            total += linear(input, float2(across.y, down.y) / size, straight) * (across.x * down.x);
        }
    }
    return total / ((to.x - from.x) * (to.y - from.y));
}
// Premultiplied RGBA into premultiplied 709 codes. The offsets must
// scale with alpha for "over" blending in the same render pass.
float3 videoCode(float3 rgb, float a) {
    float y = dot(rgb,float3(.2126,.7152,.0722));
    return (float3(16.,128.,128.) * a + float3(219.*y,224.*(rgb.br-y)/float2(1.8556,1.5748))) / 255.;
}
float3 decoded(float y, float2 chroma) {
    y = (y * 255. - 16.) / 219.;
    float2 c = (chroma * 255. - 128.) / 224.;
    return saturate(y + float3(1.5748*c.y, -.187324*c.x - .468124*c.y, 1.8556*c.x));
}
// The table says in codes what becomes of a color. It is a cube, and this mixes the four entries around the color,
// which keeps every grey a grey.
float3 looked(texture3d<float> table, constant Look &look, float3 color) {
    float last = look.shades - 1;
    float3 at = clamp((color - look.from) / (look.to - look.from) * last, 0.f, last), base = min(floor(at), last - 1), part = at - base;
    float big = max3(part.x, part.y, part.z), small = min3(part.x, part.y, part.z), middle = part.x + part.y + part.z - big - small;
    uint3 first = uint3(base);
    return table.read(first).rgb * (1 - big) + table.read(first + uint3(part == big)).rgb * (big - middle) +
           table.read(first + uint3(part > small)).rgb * (middle - small) + table.read(first + 1).rgb * small;
}
// Match hdrConversion.ts in display light. Keep the 10-bit YCbCr code values
// in a 16-bit float attachment so compositing does not quantize to SDR.
float3 toHDR(float3 rgb, bool pq) {
    float3 light = 203.f * pow(saturate(rgb), float3(2.4f));
    float3 wide = float3(dot(light,float3(.627404,.329283,.043313)),
                         dot(light,float3(.069097,.919540,.011363)),
                         dot(light,float3(.016391,.088013,.895596)));
    float3 encoded;
    if (pq) {
        float3 y = pow(wide / 10000.f, float3(2610.f / 16384.f));
        encoded = pow((.8359375f + 18.8515625f*y) / (1.f + 18.6875f*y), float3(2523.f/32.f));
    } else {
        float luma = dot(wide, float3(.2627,.678,.0593));
        float3 y = min(1.f, wide * (pow(max(1.e-12f, luma / 1000.f), -1.f/6.f) / 1000.f));
        encoded = select(.17883277f * log(max(1.e-8f,12.f*y-.28466892f)) + .55991073f, sqrt(3.f*y), y <= 1.f/12.f);
    }
    float y = dot(encoded, float3(.2627,.678,.0593));
    return float3(64.f + 876.f*y, 512.f + 896.f*(encoded.br-y)/float2(1.8814,1.4746));
}
// Opaque graded cuts arrive as bounded planar 4:2:0 frames from FFmpeg.
// Convert a 2x2 block and write directly into the compression pool.
kernel void liftGrade(device const uchar *input [[buffer(0)]], constant uint &pq [[buffer(1)]],
                      texture2d<float, access::write> yPlane [[texture(0)]],
                      texture2d<float, access::write> uvPlane [[texture(1)]],
                      uint2 tid [[thread_position_in_grid]]) {
    uint w = yPlane.get_width(), h = yPlane.get_height();
    uint2 p = tid * 2;
    if (p.x >= w || p.y >= h) return;
    uint offset = w*h + tid.y*(w/2) + tid.x;
    float2 c = (float2(input[offset], input[offset + w*h/4]) - 128.f) / 224.f;
    float3 delta = float3(1.5748*c.y, -.187324*c.x - .468124*c.y, 1.8556*c.x);
    float2 chroma = 0;
    for (uint j = 0; j < 2; ++j) for (uint i = 0; i < 2; ++i) {
        uint2 q = p + uint2(i,j);
        float y = (float(input[q.y*w + q.x]) - 16.f) / 219.f;
        float3 code = toHDR(y + delta, pq != 0);
        yPlane.write(float4(round(code.r)*(64.f/65535.f)), q);
        chroma += code.gb;
    }
    uvPlane.write(float4(round(chroma*.25)*(64.f/65535.f),0,1),tid);
}
// One pixel of a layer with its edge, border and shadow, in RGB or in the codes of the canvas it is for.
float4 drawn(Vertex in, constant Params &p, texture2d<float> primary, texture2d<float> chroma, float mode,
             constant Look &look, texture3d<float> table) {
    constexpr sampler linearSampler(coord::normalized, address::clamp_to_edge, filter::linear);
    float2 q = upright(in.position.xy, p);
    float2 uv = (mirrored(q, p) / p.dest.zw) * p.crop.zw + p.crop.xy;
    float2 step = p.crop.zw / p.dest.zw;
    float2 inset = .5 / float2(primary.get_width(), primary.get_height());
    float2 lo = p.crop.xy + inset, hi = p.crop.xy + p.crop.zw - inset;
    uv = clamp(uv,lo,hi);
    float4 color;
    bool zoom = step.x * primary.get_width() < .999;
    bool reduce = step.x * primary.get_width() > 1.6;
    bool small = isFar(step * float2(primary.get_width(), primary.get_height()));
    float2 dx = float2(step.x,0)*.25, dy = float2(0,step.y)*.25;
    // A check is a small picture of a large one, and four samples skip whole lines of it past a reduction of four.
    // It averages every source pixel instead, each with its own alpha: a thin line on a clear ground stays as bright.
    bool every = reduce && p.check.x > 0;
    bool straight = p.canvas.z == 0 && p.canvas.w == 0;
    float2 mean = 0;
    if (every) {
        int2 count = int2(clamp(ceil(step * float2(primary.get_width(), primary.get_height())), 1., p.check.x));
        color = 0;
        for (int y = 0; y < count.y; y++) for (int x = 0; x < count.x; x++) {
            float2 at = clamp(uv + ((float2(x,y) + .5) / float2(count) - .5) * step, lo, hi);
            color += linear(primary, at, straight);
            if (p.canvas.z > 0) mean += chroma.sample(linearSampler, at).rg;
        }
        color /= count.x * count.y;
        mean /= count.x * count.y;
    } else if (small) {
        color = averaged(primary, uv, step, p.crop, straight);
        if (p.canvas.z > 0) mean = averaged(chroma, uv, step, p.crop).rg;
    } else if (reduce) {
        color = (linear(primary, clamp(uv - dx - dy,lo,hi), straight) + linear(primary, clamp(uv + dx - dy,lo,hi), straight)
               + linear(primary, clamp(uv - dx + dy,lo,hi), straight) + linear(primary, clamp(uv + dx + dy,lo,hi), straight)) * .25;
    } else color = zoom ? cubic(primary, uv, p.crop, straight) : linear(primary, uv, straight);
    // For NV12 the canvas stores Y, Cb, Cr and alpha in its
    // four channels. Keep one chroma sample at the center of each 2x2 block
    // so scaling and repacking do not filter the camera's color twice.
    bool hdr = mode >= 2;
    bool planar = mode == 1 || (hdr && p.canvas.z == 2);
    if (look.shades > 0) {
        float3 rgb = color.rgb / max(color.a, 1e-4f);
        if (p.canvas.z > 0) {
            // The table takes brightness and color together, so this is the color at the pixel's own place.
            float2 c = every || small ? mean : zoom ? cubic(chroma, uv, p.crop).rg : chroma.sample(linearSampler, uv).rg;
            float y = (color.r * look.codes - look.offset) * look.scale;
            c = (c * look.codes - 128.f / 255.f) * look.chroma;
            rgb = y + float3(look.rv * c.y, -look.gu * c.x - look.gv * c.y, look.bu * c.x);
            color.a = 1;
        }
        rgb = looked(table, look, rgb);
        color.rgb = (planar ? rgb : decoded(rgb.r, rgb.gb)) * color.a;
    } else if (p.canvas.z > 0) {
        float2 cuv = uv;
        if (planar) {
            float2 center = floor(in.position.xy * .5) * 2. + 1.;
            cuv = mirrored(upright(center, p), p) * step + p.crop.xy;
        }
        float2 encoded = every || small ? mean : zoom ? cubic(chroma, cuv, p.crop).rg : chroma.sample(linearSampler, cuv).rg;
        if (planar && reduce && !small) {
            // As the scaler does for a lone recording, so a caption changes nothing below it.
            float2 a = 2 * (dx + dy), b = a * float2(1,-1);
            encoded = (chroma.sample(linearSampler, clamp(cuv+a,lo,hi)).rg + chroma.sample(linearSampler, clamp(cuv-a,lo,hi)).rg +
                       chroma.sample(linearSampler, clamp(cuv+b,lo,hi)).rg + chroma.sample(linearSampler, clamp(cuv-b,lo,hi)).rg) * .25;
        }
        if (p.canvas.z == 2) color = float4(float3(color.r, encoded) * (65535.f/64.f), 1.);
        else if (planar) color = float4(color.r, encoded, 1.);
        else color = float4(decoded(color.r, encoded), 1.);
    } else if (planar) color.rgb = videoCode(color.rgb, color.a);
    if (hdr && p.canvas.z != 2 && color.a > 0)
        color.rgb = toHDR(color.rgb / color.a, mode == 3) * color.a;
    float2 size = p.dest.zw * .5;
    float distance = rounded(q - size, size, p.style.y);
    float edge = p.style.y > 0 || turned(p) ? saturate(.5 - distance) : float(distance <= 0);
    color *= edge;
    if (p.style.w > 0) {
        float rim = p.style.y > 0 ? .5 + p.style.w - distance : .5 - outer(q - size, size, p);
        float coverage = saturate(rim) * (1. - edge) * p.border.a;
        color += float4(planar ? videoCode(p.border.rgb,1.) : p.border.rgb, 1) * coverage;
    }
    color *= p.style.x;
    if (p.style.z > 0) {
        float2 s = q - p.shadow.xy - size;
        // The layer hides its own, also while both can be seen through.
        float whole = (p.style.x - color.a) * p.shadow.w, opacity = fallen(whole, rounded(s, size, p.style.y), p);
        // A border casts one too, as far as it can't be seen through.
        if (p.style.w > 0) opacity = mix(opacity, fallen(whole, outer(s, size, p), p), p.border.a);
        color += float4(planar ? videoCode(p.tint.rgb,1.) : p.tint.rgb, 1) * opacity;
    }
    if (p.fade.w != 1 || p.left.x != 1) {
        float3 to = p.fade.rgb * color.a;
        if (planar) color.rgb = mix(videoCode(to, color.a), color.rgb, float3(p.fade.w, p.left.xx));
        else {
            float y = dot(color.rgb,float3(.2126,.7152,.0722)), end = dot(to,float3(.2126,.7152,.0722));
            color.rgb = mix(end, y, p.fade.w) + mix(to - end, color.rgb - y, p.left.x);
        }
    }
    if (p.check.w != 0) {
        float2 m = in.position.xy - p.mask.xy;
        m = float2(dot(m, p.window.zw), dot(m, float2(-p.window.w, p.window.z)));
        float seen = saturate(.5 - p.window.y * rounded(m, p.mask.zw, p.window.x));
        color *= p.check.w > 0 ? seen : 1 - seen;
    }
    if (p.check.y > 0) {
        // FFmpeg's check pictures hold 709 samples in a JPEG, which is read as 601: orange 255/107/26 shows as 241/98/32.
        // A model compares them with these, so these come out the same.
        float y = dot(color.rgb,float3(.2126,.7152,.0722));
        float2 rb = color.rb - y;
        color.rgb = y + float3(.8903*rb.x, -.4535*rb.x - .1855*rb.y, .9549*rb.y);
    }
    return color;
}
fragment float4 picture(Vertex in [[stage_in]], constant Params &p [[buffer(0)]], constant Look &look [[buffer(1)]],
                        texture2d<float> primary [[texture(0)]], texture2d<float> chroma [[texture(1)]], texture3d<float> table [[texture(2)]]) {
    return drawn(in, p, primary, chroma, p.tint.w, look, table);
}

// Keep a lone, opaque camera image in its original color planes, also one on its side or mirrored.
// Scaling each plane independently preserves chroma detail and out-of-gamut samples.
kernel void scalePlane(texture2d<float> input [[texture(0)]],
                       texture2d<float, access::write> output [[texture(1)]],
                       constant Params &p [[buffer(0)]], uint2 tid [[thread_position_in_grid]]) {
    constexpr sampler linearSampler(coord::normalized, address::clamp_to_edge, filter::linear);
    float4 crop = p.crop;
    float2 size = float2(input.get_width(), input.get_height());
    float2 step = crop.zw/p.dest.zw;
    float2 uv = crop.xy + mirrored(upright(float2(tid) + .5, p), p) * step;
    float2 lo = crop.xy + .5 / size, hi = crop.xy + crop.zw - .5 / size;
    float4 value;
    if (isFar(step * size)) value = averaged(input, uv, step, crop);
    else if (step.x * size.x > 1.6) {
        float2 a = step * .25, b = a * float2(1,-1);
        value = (input.sample(linearSampler,clamp(uv+a,lo,hi)) + input.sample(linearSampler,clamp(uv-a,lo,hi)) +
                 input.sample(linearSampler,clamp(uv+b,lo,hi)) + input.sample(linearSampler,clamp(uv-b,lo,hi))) * .25;
    } else {
        value = cubic(input, uv, crop);
    }
    output.write(value,tid);
}

// Turn each 2x2 block of codes into four Y samples and one interleaved chroma sample. They go to the encoder's surface,
// for HDR in ten bits, or into a single shared buffer of packed NV12.
kernel void packVideo(texture2d<float, access::read> input [[texture(0)]],
                      device uchar *dst [[buffer(0)]],
                      texture2d<float, access::write> yPlane [[texture(1)]],
                      texture2d<float, access::write> uvPlane [[texture(2)]],
                      constant uint &packing [[buffer(1)]], uint2 tid [[thread_position_in_grid]]) {
    uint2 p = tid * 2;
    uint w = input.get_width(), h = input.get_height();
    if (p.x >= w || p.y >= h) return;
    float2 chroma = 0;
    for (uint y = 0; y < 2; ++y) for (uint x = 0; x < 2; ++x) {
        float3 yuv = input.read(p + uint2(x,y)).rgb;
        float code = packing == 2 ? round(yuv.r)*(64.f/65535.f) : yuv.r;
        if (packing) yPlane.write(float4(code),p+uint2(x,y));
        else dst[(p.y+y)*w+p.x+x] = uchar(round(code*255.f));
        chroma += yuv.gb;
    }
    chroma *= .25;
    if (!packing) {
        uint uv = w*h + tid.y*w + p.x;
        uchar2 c = uchar2(round(chroma*255.f));
        dst[uv] = c.x;
        dst[uv+1] = c.y;
        return;
    }
    if (packing == 2) chroma = round(chroma)*(64.f/65535.f);
    uvPlane.write(float4(chroma,0,1),tid);
}
)METAL";

// A blend mode combines the layer with the canvas in RGB, as FFmpeg's blend filter does. Its draw reads the canvas,
// which only Apple's own graphics chips can do, so this is compiled on its own when a picture needs it.
static NSString *blendShader = @R"METAL(
fragment float4 blend(Vertex in [[stage_in]], constant Params &p [[buffer(0)]], constant Look &look [[buffer(1)]], float4 canvas [[color(0)]],
                      texture2d<float> primary [[texture(0)]], texture2d<float> chroma [[texture(1)]], texture3d<float> table [[texture(2)]]) {
    bool planar = p.tint.w == 1;
    float4 top = drawn(in, p, primary, chroma, 0, look, table);
    float3 a = planar ? decoded(canvas.r, canvas.gb) : canvas.rgb, b = saturate(top.rgb / max(top.a, 1e-4)), mixed;
    if (p.check.z == 1) mixed = a + b - a * b;
    else if (p.check.z == 2) mixed = a * b;
    else if (p.check.z == 3) mixed = select(1 - 2 * (1 - a) * (1 - b), 2 * a * b, a < .5);
    else mixed = min(a + b, 1.f);
    mixed *= top.a;
    return float4(canvas.rgb * (1 - top.a) + (planar ? videoCode(mixed, top.a) : mixed), 1);
}
)METAL";

struct Params { simd_float4 dest, crop, canvas, style, border, shadow, tint, check, turn, mask, window, fade, left; };
struct LookValues { float from, to, offset, scale, chroma, rv, gu, gv, bu, codes, shades; };

// A clip's color adjustments. The path names what is in the file, so it never changes.
@interface Look : NSObject
@property(nonatomic, readonly) id<MTLTexture> table;
@property(nonatomic, readonly) LookValues values;
- (instancetype)initWithPath:(NSString *)path device:(id<MTLDevice>)device;
@end

@implementation Look
- (instancetype)initWithPath:(NSString *)path device:(id<MTLDevice>)device {
    self = [super init];
    if (!self) return nil;
    NSData *file = [NSData dataWithContentsOfFile:path];
    require(file.length > 64, @"Missing color table");
    uint32_t header[2];
    float numbers[9];
    memcpy(header, file.bytes, sizeof(header));
    memcpy(numbers, (const char *)file.bytes + 8, sizeof(numbers));
    const NSUInteger n = header[1];
    require(header[0] == 0x6b6f6f6c && n >= 2 && n <= 256 && file.length == 64 + n*n*n*8 && numbers[1] > numbers[0], @"Invalid color table");
    for (float number : numbers) require(fabsf(number) < 100, @"Invalid color table");
    memcpy(&_values, numbers, sizeof(numbers));
    _values.shades = n;
    MTLTextureDescriptor *desc = [MTLTextureDescriptor new];
    desc.textureType = MTLTextureType3D;
    desc.pixelFormat = MTLPixelFormatRGBA16Unorm;
    desc.width = desc.height = desc.depth = n;
    _table = [device newTextureWithDescriptor:desc];
    require(_table, @"Cannot allocate a color table");
    [_table replaceRegion:MTLRegionMake3D(0, 0, 0, n, n, n) mipmapLevel:0 slice:0
                withBytes:(const char *)file.bytes + 64 bytesPerRow:n*8 bytesPerImage:n*n*8];
    return self;
}
@end

// The input and output surfaces remain leased through GPU completion. A few
// in-flight frames let the decoder, GPU and encoder run concurrently in order.
struct Flight {
    id<MTLCommandBuffer> command;
    id target;
    NSArray *inputs;
};
// What one layer is drawn from.
struct Input { id<MTLTexture> planes[2]; bool yuv, tenBit; };

// The number that the shader knows a layer's blend mode by, or 0.
static int blendMode(NSDictionary *layer) {
    NSString *name = layer[@"blend"];
    if (!name || [name isEqual:@"normal"]) return 0;
    const NSUInteger mode = [@[@"screen", @"multiply", @"overlay", @"add"] indexOfObject:name];
    require(mode != NSNotFound, @"Unknown blend mode");
    return (int)mode + 1;
}

// The cosine and sine of a clockwise turn. Quarter turns are exact.
static simd_float2 turning(double degrees) {
    const double quarters = fmod(degrees / 90, 4);
    if (quarters != floor(quarters)) return simd_make_float2(cos(degrees * M_PI / 180), sin(degrees * M_PI / 180));
    const int n = ((int)quarters + 4) % 4;
    return simd_make_float2((n == 0) - (n == 2), (n == 1) - (n == 3));
}
static simd_float4 turnOf(NSDictionary *layer) {
    return simd_make_float4(turning([layer[@"rotation"] doubleValue]), [layer[@"flipX"] boolValue], [layer[@"flipY"] boolValue]);
}
// Whether a layer is turned, mirrored or seen through a mask.
static bool shaped(NSDictionary *layer) {
    return fmod([layer[@"rotation"] doubleValue], 360) || [layer[@"flipX"] boolValue] || [layer[@"flipY"] boolValue] || layer[@"mask"];
}

static bool originalSize(NSDictionary *layer, int w, int h) {
    return [layer[@"opacity"] doubleValue] == 1 && ![layer[@"radius"] doubleValue] && !blendMode(layer) && !layer[@"look"] && !layer[@"blur"] && !layer[@"fade"] && !shaped(layer) &&
        ![layer[@"sx"] doubleValue] && ![layer[@"sy"] doubleValue] &&
        [layer[@"sw"] doubleValue] == 1 && [layer[@"sh"] doubleValue] == 1 &&
        ![layer[@"x"] doubleValue] && ![layer[@"y"] doubleValue] &&
        [layer[@"w"] doubleValue] == w && [layer[@"h"] doubleValue] == h;
}

static NSData *jpeg(CVPixelBufferRef pixels, double quality) {
    size_t width = CVPixelBufferGetWidth(pixels), height = CVPixelBufferGetHeight(pixels);
    size_t stride = CVPixelBufferGetBytesPerRow(pixels);
    CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
    CGDataProviderRef provider = CGDataProviderCreateWithData(nullptr, CVPixelBufferGetBaseAddress(pixels), height*stride, nullptr);
    CGImageRef image = CGImageCreate(width, height, 8, 32, stride, space,
        kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little, provider, nullptr, false, kCGRenderingIntentDefault);
    CGDataProviderRelease(provider);
    CGColorSpaceRelease(space);
    require(image, @"Cannot prepare JPEG");
    NSMutableData *result = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)result, CFSTR("public.jpeg"), 1, nullptr);
    if (dest) CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)@{(id)kCGImageDestinationLossyCompressionQuality:@(quality)});
    CGImageRelease(image);
    bool ok = dest && CGImageDestinationFinalize(dest);
    if (dest) CFRelease(dest);
    require(ok, @"JPEG encoding failed");
    return result;
}

static void writeBytes(const void *bytes, size_t length) {
    if (fwrite(bytes, 1, length, stdout) != length) exit(1);
}

// A raw encoder feed can use the same untouched camera planes as VideoToolbox.
// Omit padding after each row and at the end of the luma plane.
static void writeNV12(CVPixelBufferRef pixels, size_t width, size_t height) {
    require(CVPixelBufferLockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly) == kCVReturnSuccess,
            @"Cannot read camera planes");
    @try {
        uint32_t length = (uint32_t)(width * height * 3 / 2);
        writeBytes(&length, 4);
        for (size_t plane = 0; plane < 2; ++plane) {
            auto base = (const char *)CVPixelBufferGetBaseAddressOfPlane(pixels, plane);
            size_t stride = CVPixelBufferGetBytesPerRowOfPlane(pixels, plane);
            size_t rows = plane ? height / 2 : height;
            if (stride == width) writeBytes(base, width * rows);
            else for (size_t i = 0; i < rows; ++i) writeBytes(base + i * stride, width);
        }
        fflush(stdout);
    } @finally { CVPixelBufferUnlockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly); }
}

#include "HardwareEncoder.h"
#include "Softener.h"

@interface Renderer : NSObject {
    dispatch_group_t opening;
    NSException *refused;
    id<MTLDevice> device;
    id<MTLCommandQueue> queue;
    id<MTLRenderPipelineState> pipeline, hdrPipeline, blendPipeline;
    MTLRenderPipelineDescriptor *hdrDescriptor;
    id<MTLComputePipelineState> converter, scaler, lift;
    id<MTLBuffer> packed;
    CVMetalTextureCacheRef textures;
    CVPixelBufferRef canvas;
    HardwareEncoder writer;
    std::unique_ptr<Softener> softener; // Few requests need it.
    NSMutableDictionary<NSString *, FrameSource *> *sources, *coming; // Coming clips are read ahead of their turn.
    NSMutableArray<NSString *> *order;
    NSMutableDictionary<NSString *, NSDictionary *> *planned; // Each recording's last layer, as far as the plan was looked at.
    NSUInteger ahead;
    NSMutableDictionary<NSString *, Still *> *stills;
    NSCache<NSString *, Look *> *looks;
    NSOperationQueue *stillReaders;
    NSUInteger drawing;
}
@property(nonatomic) size_t stillLimit;
@property(nonatomic, readonly) size_t stillBytes;
- (void)openCaches;
- (void)startRequest;
- (void)startPicture;
- (void)readAhead:(NSArray *)frames from:(NSUInteger)i to:(NSUInteger)last checked:(NSMutableSet *)checked indexedSeek:(BOOL)indexedSeek;
- (void)render:(NSDictionary *)request;
@end

// Two layers can show different times of one movie. Each needs a cursor
// so that reading the inset never rewinds the background decode.
static NSString *sourceKey(NSDictionary *layer, NSInteger occurrence) {
    NSString *key = layer[@"path"];
    if (occurrence) key = [NSString stringWithFormat:@"%ld:%@", (long)occurrence, key];
    return [layer[@"tenBit"] boolValue] ? [@"10:" stringByAppendingString:key] : key;
}
// The earlier layer of a picture that shows just what this one does, like a mirrored copy or a recording over its own
// blur. What was read for that one does for both.
static NSUInteger twin(NSArray<NSDictionary *> *layers, NSUInteger i) {
    NSDictionary *a = layers[i];
    return [layers indexOfObjectAtIndexes:[NSIndexSet indexSetWithIndexesInRange:NSMakeRange(0, i)] options:0 passingTest:^(NSDictionary *b, NSUInteger, BOOL *) {
        return (BOOL)([a[@"path"] isEqual:b[@"path"]] && samePicture(a, b) && [a[@"tenBit"] boolValue] == [b[@"tenBit"] boolValue] &&
                      !a[@"look"] == !b[@"look"] && !a[@"rotation"] == !b[@"rotation"]);
    }];
}
// Whether a recording's next layer follows its last one closely enough to decode on. Its rate is 0 until it is open.
static bool goesOn(NSDictionary *last, NSDictionary *layer, double rate) {
    if (!last) return false;
    const double jump = [layer[@"time"] doubleValue] - [last[@"time"] doubleValue];
    const NSInteger steps = [layer[@"step"] integerValue] - [last[@"step"] integerValue];
    if (!jump && [last[@"seek"] boolValue] && [layer[@"seek"] boolValue]) return steps >= 0;
    return rate && jump + steps / rate >= 0 && jump * rate + steps <= 8;
}

@implementation Renderer
- (instancetype)init {
    self = [super init];
    if (!self) return nil;
    [self openCaches];
    // The first picture is read meanwhile.
    opening = dispatch_group_create();
    dispatch_group_async(opening, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ @autoreleasepool {
        @try { [self openMetal]; }
        @catch (NSException *error) { self->refused = error; }
    } });
    return self;
}
- (void)ready {
    dispatch_group_wait(opening, DISPATCH_TIME_FOREVER);
    if (refused) @throw refused;
}
- (void)openMetal {
    device = MTLCreateSystemDefaultDevice();
    queue = [device newCommandQueue];
    require(device && queue, @"Metal unavailable");
    NSError *error = nil;
    id<MTLLibrary> library = [device newLibraryWithSource:shader options:nil error:&error];
    require(library, error.localizedDescription ?: @"Cannot compile layer shader");
    MTLRenderPipelineDescriptor *desc = [MTLRenderPipelineDescriptor new];
    desc.vertexFunction = [library newFunctionWithName:@"vertexMain"];
    desc.fragmentFunction = [library newFunctionWithName:@"picture"];
    auto attachment = desc.colorAttachments[0];
    attachment.pixelFormat = MTLPixelFormatBGRA8Unorm;
    attachment.blendingEnabled = YES;
    attachment.sourceRGBBlendFactor = attachment.sourceAlphaBlendFactor = MTLBlendFactorOne;
    attachment.destinationRGBBlendFactor = attachment.destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    pipeline = [device newRenderPipelineStateWithDescriptor:desc error:&error];
    require(pipeline, error.localizedDescription ?: @"Cannot build Metal compositor");
    attachment.pixelFormat = MTLPixelFormatRGBA16Float;
    hdrDescriptor = desc;
    lift = [device newComputePipelineStateWithFunction:[library newFunctionWithName:@"liftGrade"] error:&error];
    converter = [device newComputePipelineStateWithFunction:[library newFunctionWithName:@"packVideo"] error:&error];
    require(converter, error.localizedDescription ?: @"Cannot build Metal converter");
    scaler = [device newComputePipelineStateWithFunction:[library newFunctionWithName:@"scalePlane"] error:&error];
    require(scaler, error.localizedDescription ?: @"Cannot build Metal scaler");
    require(CVMetalTextureCacheCreate(nullptr, nullptr, device, nullptr, &textures) == kCVReturnSuccess,
            @"Cannot build Metal texture cache");
}
- (id<MTLRenderPipelineState>)blender {
    if (blendPipeline) return blendPipeline;
    NSError *error = nil;
    id<MTLLibrary> library = [device newLibraryWithSource:[shader stringByAppendingString:blendShader] options:nil error:&error];
    require(library, error.localizedDescription ?: @"Cannot compile blend shader");
    MTLRenderPipelineDescriptor *desc = [MTLRenderPipelineDescriptor new];
    desc.vertexFunction = [library newFunctionWithName:@"vertexMain"];
    desc.fragmentFunction = [library newFunctionWithName:@"blend"];
    desc.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm;
    blendPipeline = [device newRenderPipelineStateWithDescriptor:desc error:&error];
    require(blendPipeline, error.localizedDescription ?: @"Cannot build blend compositor");
    return blendPipeline;
}
// The planes of a layer's picture, or what its blurs make of them before anything is drawn.
- (void)soften:(NSDictionary *)layer from:(CVPixelBufferRef)pixels planes:(id<MTLTexture> __strong *)planes on:(id<MTLCommandBuffer>)commands {
    if (!layer[@"blur"]) return;
    if (!softener) softener = std::make_unique<Softener>(device);
    const bool graphic = planes[0] == planes[1] && !isImage(layer[@"path"]);
    softener->soften(layer[@"blur"], (__bridge id)pixels, planes, graphic, drawing, commands);
}
- (void)dealloc {
    if (textures) CFRelease(textures);
    if (canvas) CVPixelBufferRelease(canvas);
}
- (void)openCaches {
    sources = [NSMutableDictionary new];
    coming = [NSMutableDictionary new];
    planned = [NSMutableDictionary new];
    order = [NSMutableArray new];
    stills = [NSMutableDictionary new];
    looks = [NSCache new];
    looks.countLimit = 16;
    stillReaders = [NSOperationQueue new];
    stillReaders.maxConcurrentOperationCount = 4;
    stillReaders.qualityOfService = NSQualityOfServiceUserInitiated;
    _stillLimit = 256 << 20; // Seven canvases in 4K, or some two hundred captions.
}
- (void)startRequest {
    ahead = 0;
    [planned removeAllObjects];
    [coming removeAllObjects];
}
- (void)startPicture { ++drawing; }
// Stills have a store of their own, so a page of captions never closes the recording under it. Old ones make
// room for a new one. Those that this picture or a later one is known to show stay. Without room, a later one waits.
- (Still *)stillAt:(NSString *)path checked:(NSMutableSet *)checked needed:(NSUInteger)needed {
    Still *still = stills[path];
    if (!still || (![checked containsObject:path] && ![still matches:path])) {
        if (still) { _stillBytes -= still.bytes; [stills removeObjectForKey:path]; }
        still = [[Still alloc] initWithPath:path];
        while (_stillBytes + still.bytes > _stillLimit) {
            NSString *oldest = nil;
            for (NSString *other in stills)
                if (stills[other].needed < drawing && (!oldest || stills[other].needed < stills[oldest].needed)) oldest = other;
            if (!oldest) break;
            _stillBytes -= stills[oldest].bytes;
            [stills removeObjectForKey:oldest];
        }
        if (needed > drawing && _stillBytes + still.bytes > _stillLimit) return nil;
        stills[path] = still;
        _stillBytes += still.bytes;
        [still readOn:stillReaders];
    }
    [checked addObject:path];
    still.needed = MAX(still.needed, needed);
    return still;
}
// Read what a later picture needs while earlier ones are drawn: its images, and the first picture of each clip that
// starts there. That one takes a seek of some 100 ms, so the clips of one picture start together and a cut finds the
// next clip ready. This only saves time: whatever is missing or fails here is read again, and reported, in its own turn.
- (void)readAhead:(NSArray *)frames from:(NSUInteger)i to:(NSUInteger)last checked:(NSMutableSet *)checked indexedSeek:(BOOL)indexedSeek {
    @try {
        for (ahead = MAX(ahead, i); ahead <= MIN(last, frames.count - 1); ++ahead)
            if (![self prepare:frames[ahead] in:ahead - i checked:checked indexedSeek:indexedSeek]) return;
    } @catch (NSException *error) {}
}
- (BOOL)prepare:(NSArray *)layers in:(NSUInteger)pictures checked:(NSMutableSet *)checked indexedSeek:(BOOL)indexedSeek {
    NSMutableDictionary<NSString *, NSDictionary *> *shown = [NSMutableDictionary new];
    NSCountedSet *seen = [NSCountedSet new];
    NSUInteger i = 0;
    for (NSDictionary *layer in layers) {
        NSString *file = layer[@"path"];
        const NSUInteger place = i++;
        if (isImage(file)) {
            if (![self stillAt:file checked:checked needed:drawing + pictures]) return NO;
            continue;
        }
        if ([seen containsObject:file] && twin(layers, place) != NSNotFound) continue;
        NSString *key = sourceKey(layer, [seen countForObject:file]);
        [seen addObject:file];
        shown[key] = layer;
        if (goesOn(planned[key], layer, coming[key] ? 0 : sources[key].rate) || coming[key].next == layer) continue;
        // One clip ahead for a recording, and few in all: each holds a decoder and its pictures.
        if (coming[key] || (pictures && coming.count > 2)) return NO;
        FrameSource *source = sources[key];
        if (source && ![checked containsObject:key] && ![source matches:file]) source = nil;
        if (source && planned[key]) source = [[FrameSource alloc] initWithSource:source]; // The last clip is still showing.
        if (!source) source = [[FrameSource alloc] initWithPath:file];
        source.tenBit = [layer[@"tenBit"] boolValue];
        [checked addObject:key];
        coming[key] = source;
        [source readAhead:layer indexedSeek:indexedSeek];
    }
    [planned addEntriesFromDictionary:shown];
    return YES;
}
// All tables that a request needs. A file that is missing stops it before the first picture is out.
- (NSDictionary<NSString *, Look *> *)looksFor:(NSArray *)frames {
    NSMutableDictionary<NSString *, Look *> *found = [NSMutableDictionary new];
    NSMutableSet<NSString *> *files = [NSMutableSet new];
    for (NSArray *layers in frames) for (NSDictionary *layer in layers) {
        NSString *file = layer[@"path"];
        if (![files containsObject:file]) {
            if (![file hasPrefix:written]) stampOf(file);
            [files addObject:file];
        }
        NSString *path = layer[@"look"];
        if (!path || found[path]) continue;
        [self ready];
        found[path] = [looks objectForKey:path] ?: [[Look alloc] initWithPath:path device:device];
        [looks setObject:found[path] forKey:path];
    }
    return found;
}
- (FrameSource *)sourceForLayer:(NSDictionary *)layer checked:(NSMutableSet *)checked occurrence:(NSInteger)occurrence {
    NSString *file = layer[@"path"], *key = sourceKey(layer, occurrence);
    if (coming[key] && coming[key].next == layer) {
        sources[key] = coming[key];
        [coming removeObjectForKey:key];
    }
    FrameSource *source = sources[key];
    if (!source || (![checked containsObject:key] && ![source matches:file])) {
        source = [[FrameSource alloc] initWithPath:file];
        source.tenBit = [layer[@"tenBit"] boolValue];
        sources[key] = source;
    }
    [checked addObject:key];
    [order removeObject:key];
    [order addObject:key];
    source.shown = drawing;
    // Those of the last picture stay open, however many. This one mostly shows them again.
    while (order.count > 6 && sources[order.firstObject].shown + 1 < drawing) { [sources removeObjectForKey:order.firstObject]; [order removeObjectAtIndex:0]; }
    return source;
}
- (CVPixelBufferRef)readLayer:(NSDictionary *)layer checked:(NSMutableSet *)checked occurrence:(NSInteger)occurrence
                    indexedSeek:(BOOL)indexedSeek {
    NSString *file = layer[@"path"];
    if (isImage(file)) return [self stillAt:file checked:checked needed:drawing].pixels;
    FrameSource *source = [self sourceForLayer:layer checked:checked occurrence:occurrence];
    return [source pixelsForLayer:layer indexedSeek:indexedSeek];
}

- (void)render:(NSDictionary *)request {
    int w = [request[@"width"] intValue], h = [request[@"height"] intValue];
    NSArray *frames = request[@"frames"];
    BOOL hdr = [request[@"packing"] isEqual:@"p010"];
    BOOL nv12 = [request[@"packing"] isEqual:@"nv12"] || hdr;
    BOOL compressed = [request[@"format"] isEqual:@"jpeg"];
    require(w > 0 && h > 0 && w <= 8192 && h <= 8192 && w*h <= 36000000 &&
            [frames isKindOfClass:NSArray.class] && frames.count && frames.count <= 4096 &&
            (compressed || [request[@"format"] isEqual:@"bgra"]), @"Invalid frame request");
    if (nv12) require(!compressed && !(w % 2) && !(h % 2), @"Invalid 4:2:0 request");
    NSDictionary<NSString *, Look *> *tables = [self looksFor:frames];
    require(!hdr || !tables.count, @"Color tables are for 8-bit pictures");
    // The most samples a side for one pixel of a check picture. Playback keeps the pictures its cached sections hold.
    const float check = compressed && request[@"check"] == (__bridge id)kCFBooleanTrue ? 64 : 0;
    uint32_t direct = nv12 && request[@"avc"] != nil;
    if (hdr) {
        require(request[@"hevc"][@"transfer"] && !direct, @"Expected a Main 10 session");
        [self ready];
        if (!hdrPipeline) hdrPipeline = [device newRenderPipelineStateWithDescriptor:hdrDescriptor error:nullptr];
        require(hdrPipeline, @"Cannot build HDR compositor");
        writer.start(w, h, request[@"hevc"], frames.count);
        direct = true;
    } else if (direct) writer.start(w,h,request[@"avc"],frames.count);
    const float hdrMode = hdr ? ([request[@"hevc"][@"transfer"] isEqual:@"hlg"] ? 2.f : 3.f) : 0;
    const bool copy = direct && request[@"avc"][@"copy"] == (__bridge id)kCFBooleanTrue;
    const BOOL indexedSeek = request[@"indexedSeek"] == (__bridge id)kCFBooleanTrue;
    std::deque<Flight> queueing;
    auto sendFirst = [&] {
        const auto &frame = queueing.front();
        if (frame.command) {
            [frame.command waitUntilCompleted];
            require(frame.command.status == MTLCommandBufferStatusCompleted, @"GPU rendering failed");
        }
        writer.encode((__bridge CVPixelBufferRef)frame.target);
        queueing.pop_front();
    };
    NSMutableSet<NSString *> *checked = [NSMutableSet new];
    NSMutableArray *canvasLease = [NSMutableArray new];
    id<MTLTexture> canvasTexture = nil;
    const BOOL graded = [request[@"planarInput"] boolValue];
    if (graded) require(hdr && lift, @"Cannot convert the graded picture");
    id<MTLBuffer> inputs[3] = {nil, nil, nil};
    size_t prepareAt = 0;
    SmartCopy::Run candidate{};
    [self startRequest];
    for (size_t i = 0; i < frames.count; ++i) @autoreleasepool {
        NSArray *layers = frames[i];
        require([layers isKindOfClass:NSArray.class] && layers.count <= 64, @"Too many layers");
        [self startPicture];
        if (graded) {
            // Reuse a buffer only after sendFirst has waited for its commands.
            NSMutableArray *held = [NSMutableArray new];
            auto &input = inputs[i % 3];
            if (!input) input = [device newBufferWithLength:w*h*3/2 options:MTLResourceStorageModeShared];
            require(input && fread(input.contents, 1, input.length, stdin) == input.length, @"Incomplete graded picture");
            id target = CFBridgingRelease(writer.surface());
            auto surface = (__bridge CVPixelBufferRef)target;
            auto commands = [queue commandBuffer];
            auto kernel = [commands computeCommandEncoder];
            require(kernel, @"Cannot start the HDR converter");
            const uint32_t pq = hdrMode == 3;
            @try {
                [kernel setComputePipelineState:lift];
                [kernel setBuffer:input offset:0 atIndex:0];
                [kernel setBytes:&pq length:sizeof(pq) atIndex:1];
                [kernel setTexture:texture(textures, surface, MTLPixelFormatR16Unorm, 0, held) atIndex:0];
                [kernel setTexture:texture(textures, surface, MTLPixelFormatRG16Unorm, 1, held) atIndex:1];
                [kernel dispatchThreads:MTLSizeMake(w/2,h/2,1) threadsPerThreadgroup:MTLSizeMake(16,16,1)];
            } @finally { [kernel endEncoding]; }
            [commands commit];
            queueing.push_back({commands, target, held});
            if (queueing.size() >= 3) sendFirst();
            continue;
        }
        if (copy && w == 3840 && h == 2160 && i == prepareAt) {
            auto eligible = [&](size_t k) -> NSDictionary * {
                NSArray *group = frames[k];
                if (![group isKindOfClass:NSArray.class] || group.count != 1) return nil;
                NSDictionary *layer = group.firstObject;
                if (![layer isKindOfClass:NSDictionary.class] || layer[@"seek"] != (__bridge id)kCFBooleanTrue ||
                    !originalSize(layer, w, h) || [layer[@"shadow"] boolValue] || [layer[@"border"] doubleValue] ||
                    layer[@"shadowStyle"]) return nil;
                double step = [layer[@"step"] doubleValue];
                return step >= 0 && step <= 4096 && std::floor(step) == step ? layer : nil;
            };
            NSDictionary *first = eligible(i);
            prepareAt = i + 1;
            while (first && prepareAt < frames.count && prepareAt - i < 480 && !writer.sectionStart(prepareAt)) {
                NSDictionary *next = eligible(prepareAt);
                if (!next || ![first[@"path"] isEqual:next[@"path"]] || ![first[@"time"] isEqual:next[@"time"]] ||
                    [next[@"step"] integerValue] != [first[@"step"] integerValue] + (NSInteger)(prepareAt - i)) break;
                ++prepareAt;
            }
            // Start every section with the encoder's own configuration and
            // avoid placing two independent encoders' IDRs back to back.
            const size_t start = i + (writer.sectionStart(i) ? 2 : 0);
            if (first && prepareAt >= start + 2) {
                try { SmartCopy::select(candidate, frames, start, prepareAt); }
                catch (SmartCopy::Skip) { candidate = {}; }
            }
        }
        if (!candidate.frames.empty() && candidate.first == i) {
            while (!queueing.empty()) sendFirst();
            const auto insertion = writer.insert(candidate);
            if (insertion == HardwareEncoder::Insertion::Copied) {
                i += candidate.frames.size() - 1;
                candidate = {};
                continue;
            }
            if (insertion != HardwareEncoder::Insertion::AdjacentIDR || !candidate.advanceToNextSync()) candidate = {};
        }
        // Pictures that may be copied need no decoder.
        [self readAhead:frames from:i to:copy ? i : i + 60 checked:checked indexedSeek:indexedSeek];
        [self ready];
        NSMutableArray *held = [NSMutableArray new];
        CVPixelBufferRef single = nullptr;
        if (nv12 && layers.count == 1) {
            NSDictionary *layer = layers.firstObject;
            single = [self readLayer:layer checked:checked occurrence:0 indexedSeek:indexedSeek];
            float x = [layer[@"x"] floatValue], y = [layer[@"y"] floatValue];
            float width = [layer[@"w"] floatValue], height = [layer[@"h"] floatValue];
            const bool videoRange = CVPixelBufferGetPixelFormatType(single) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
            const bool unchanged = videoRange && originalSize(layer, w, h) &&
                CVPixelBufferGetWidth(single) == w && CVPixelBufferGetHeight(single) == h;
            if (hdr && [layer[@"tenBit"] boolValue] && originalSize(layer, w, h) &&
                CVPixelBufferGetPixelFormatType(single) == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange &&
                CVPixelBufferGetWidth(single) == w && CVPixelBufferGetHeight(single) == h) {
                queueing.push_back({nil, (__bridge id)single, nil});
                if (queueing.size() >= 3) sendFirst();
                continue;
            }
            if (unchanged && !direct) {
                writeNV12(single, w, h);
                continue;
            }
            const simd_float4 turn = turnOf(layer);
            const float aside = turn.y ? (width - height) / 2 : 0; // A quarter turn swaps the sides, about the same middle.
            if (direct && !hdr && videoRange && [layer[@"opacity"] doubleValue] == 1 && ![layer[@"radius"] doubleValue] && !blendMode(layer) && !layer[@"look"] &&
                !layer[@"mask"] && !layer[@"fade"] && !(turn.x * turn.y) && x + aside <= 0 && y - aside <= 0 && x+width - aside >= w && y+height + aside >= h) {
                if (unchanged) {
                    queueing.push_back({nil, (__bridge id)single, nil});
                } else {
                    [held addObject:(__bridge id)single];
                    id target = CFBridgingRelease(writer.surface());
                    auto commands = [queue commandBuffer];
                    id<MTLTexture> planes[] = {texture(textures, single, MTLPixelFormatR8Unorm, 0, held), texture(textures, single, MTLPixelFormatRG8Unorm, 1, held)};
                    [self soften:layer from:single planes:planes on:commands];
                    auto scale = [commands computeCommandEncoder];
                    require(scale, @"Cannot scale a camera frame");
                    @try {
                        [scale setComputePipelineState:scaler];
                        for (int plane = 0; plane < 2; ++plane) {
                            auto format = plane ? MTLPixelFormatRG8Unorm : MTLPixelFormatR8Unorm;
                            auto output = texture(textures, (__bridge CVPixelBufferRef)target, format, plane, held);
                            [scale setTexture:planes[plane] atIndex:0];
                            [scale setTexture:output atIndex:1];
                            Params params = {};
                            params.dest = simd_make_float4(x,y,width,height) * (plane ? .5f : 1.f);
                            params.crop = {[layer[@"sx"] floatValue], [layer[@"sy"] floatValue], [layer[@"sw"] floatValue], [layer[@"sh"] floatValue]};
                            params.turn = turn;
                            [scale setBytes:&params length:sizeof(params) atIndex:0];
                            [scale dispatchThreads:MTLSizeMake(output.width, output.height, 1)
                                threadsPerThreadgroup:MTLSizeMake(16,16,1)];
                        }
                    } @finally { [scale endEncoding]; }
                    [commands commit];
                    queueing.push_back({commands, target, held});
                }
                if (queueing.size() >= 3) sendFirst();
                continue;
            }
        }
        if (hdr && !canvasTexture) {
            auto desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA16Float
                width:w height:h mipmapped:NO];
            desc.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
            desc.storageMode = MTLStorageModePrivate;
            canvasTexture = [device newTextureWithDescriptor:desc];
            require(canvasTexture, @"Cannot allocate HDR canvas");
            if (!packed) packed = [device newBufferWithLength:4 options:MTLResourceStorageModeShared];
        }
        if (!canvasTexture) {
            if (!canvas || CVPixelBufferGetWidth(canvas) != w || CVPixelBufferGetHeight(canvas) != h) {
                if (canvas) { CVPixelBufferRelease(canvas); canvas = nullptr; }
                canvas = newSurface(w, h);
            }
            canvasTexture = texture(textures, canvas, MTLPixelFormatBGRA8Unorm, 0, canvasLease);
            // A Metal buffer must be bound even when both outputs are textures.
            NSUInteger length = direct ? 4 : w*h*3/2;
            if (nv12 && (!packed || packed.length != length)) {
                packed = [device newBufferWithLength:length options:MTLResourceStorageModeShared];
                require(packed, @"Cannot allocate encoder surface");
            }
        }
        // A canvas that holds codes keeps a recording's own samples, with all that RGB has no place for.
        const bool coded = nv12 && !hdr;
        const uint32_t packing = hdr ? 2 : direct;
        [held addObject:canvasLease];
        MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
        auto attachment = pass.colorAttachments[0];
        attachment.texture = canvasTexture;
        attachment.loadAction = MTLLoadActionClear;
        attachment.clearColor = hdr ? MTLClearColorMake(64,512,512,1) : coded ? MTLClearColorMake(16./255.,128./255.,128./255.,1.) : MTLClearColorMake(0,0,0,1);
        attachment.storeAction = MTLStoreActionStore;
        id<MTLCommandBuffer> commands = [queue commandBuffer];
        // Keep IOSurfaces leased until the GPU has finished sampling every layer,
        // even if one file appears at multiple times in this same composite.
        std::vector<Input> given;
        std::vector<CVPixelBufferRef> read;
        NSMutableDictionary *seen = layers.count > 1 ? [NSMutableDictionary new] : nil;
        for (NSDictionary *layer in layers) {
            NSString *file = layer[@"path"];
            NSInteger occurrence = [seen[file] integerValue];
            const NSUInteger same = occurrence ? twin(layers, read.size()) : NSNotFound;
            if (same == NSNotFound) seen[file] = @(occurrence + 1);
            CVPixelBufferRef pixels = single ?: same != NSNotFound ? read[same] : [self readLayer:layer checked:checked occurrence:occurrence indexedSeek:indexedSeek];
            read.push_back(pixels);
            [held addObject:(__bridge id)pixels];
            const bool yuv = CVPixelBufferIsPlanar(pixels), tenBit = [layer[@"tenBit"] boolValue];
            const OSType format = CVPixelBufferGetPixelFormatType(pixels);
            require(!tenBit || hdr || layer[@"look"], @"A ten-bit recording needs a color table");
            if (tenBit) require(format == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange || (layer[@"look"] && format == kCVPixelFormatType_420YpCbCr10BiPlanarFullRange),
                                @"Expected a ten-bit video surface");
            auto primary = texture(textures, pixels, tenBit ? MTLPixelFormatR16Unorm : yuv ? MTLPixelFormatR8Unorm : MTLPixelFormatBGRA8Unorm, 0, held);
            given.push_back({{primary, yuv ? texture(textures, pixels, tenBit ? MTLPixelFormatRG16Unorm : MTLPixelFormatRG8Unorm, 1, held) : primary}, yuv, tenBit});
            [self soften:layer from:pixels planes:given.back().planes on:commands];
        }
        id<MTLRenderCommandEncoder> encoder = [commands renderCommandEncoderWithDescriptor:pass];
        require(encoder, @"Cannot make render encoder");
        [encoder setRenderPipelineState:hdr ? hdrPipeline : pipeline];
        @try {
            // A recording's samples are the ones that show shifted in a check, with everything laid over it. A picture
            // under every recording and drawn graphic keeps its own colors.
            bool shifted = false, blending = false;
            const Input *input = given.data();
            for (NSDictionary *layer in layers) {
                NSString *file = layer[@"path"];
                shifted |= check && !isImage(file);
                const auto &[planes, yuv, tenBit] = *input++;
                const int blend = blendMode(layer);
                require(!hdr || (!blend && !layer[@"fade"]), @"Blend modes and fades are for 8-bit pictures");
                if (blending != (blend > 0)) [encoder setRenderPipelineState:(blending = blend) ? [self blender] : pipeline];
                Look *look = tables[layer[@"look"] ?: @""];
                [encoder setFragmentTexture:planes[0] atIndex:0];
                [encoder setFragmentTexture:planes[1] atIndex:1];
                NSArray *border = layer[@"borderRGBA"] ?: @[@0,@0,@0,@0];
                NSArray *shadow = layer[@"shadowStyle"] ?: @[@0,@(round(10.*h/1080)),@(fmax(.5,18.*h/1080)),@.45,@0,@0,@0];
                NSArray *mask = layer[@"mask"] ?: @[@0,@0,@0,@0,@0,@0,@1,@0];
                require(mask.count == 8 && [mask[6] floatValue] > 0, @"Invalid mask");
                NSArray *fade = layer[@"fade"] ?: @[@1,@1,@0,@0,@0];
                require(fade.count == 5 && [fade[0] floatValue] >= 0 && [fade[0] floatValue] <= 1 && [fade[1] floatValue] >= 0 && [fade[1] floatValue] <= 1, @"Invalid fade");
                const simd_float4 turn = turnOf(layer);
                const simd_float2 window = turning([mask[5] doubleValue]);
                const float across = [shadow[0] floatValue], down = [shadow[1] floatValue];
                Params params = {
                    {[layer[@"x"] floatValue], [layer[@"y"] floatValue], [layer[@"w"] floatValue], [layer[@"h"] floatValue]},
                    {[layer[@"sx"] floatValue], [layer[@"sy"] floatValue], [layer[@"sw"] floatValue], [layer[@"sh"] floatValue]},
                    // Colors are already multiplied by their alpha in an image, and in what was blurred.
                    {(float)w, (float)h, hdr && tenBit ? 2.f : float(yuv), (float)(isImage(file) || layer[@"blur"])},
                    {[layer[@"opacity"] floatValue], [layer[@"radius"] floatValue], [layer[@"shadow"] boolValue] ? 1.f : 0.f, [layer[@"border"] floatValue]},
                    {[border[0] floatValue], [border[1] floatValue], [border[2] floatValue], [border[3] floatValue]},
                    // It falls the same way however the layer is turned.
                    {across * turn.x + down * turn.y, down * turn.x - across * turn.y, [shadow[2] floatValue], [shadow[3] floatValue]},
                    {[shadow[4] floatValue], [shadow[5] floatValue], [shadow[6] floatValue], hdr ? hdrMode : float(coded)},
                    {check, (float)(shifted && !blend), (float)blend, !layer[@"mask"] ? 0.f : [mask[7] boolValue] ? -1.f : 1.f},
                    turn,
                    {[mask[0] floatValue], [mask[1] floatValue], [mask[2] floatValue], [mask[3] floatValue]},
                    {[mask[4] floatValue], 1 / [mask[6] floatValue], window.x, window.y},
                    {[fade[2] floatValue], [fade[3] floatValue], [fade[4] floatValue], [fade[0] floatValue]},
                    {[fade[1] floatValue]}
                };
                [encoder setVertexBytes:&params length:sizeof(params) atIndex:0];
                [encoder setFragmentBytes:&params length:sizeof(params) atIndex:0];
                LookValues values = look ? look.values : LookValues{};
                values.codes = tenBit ? 65535.f / 65280 : 1; // 255 in eight bits is 65280 in sixteen.
                [encoder setFragmentBytes:&values length:sizeof(values) atIndex:1];
                if (look) [encoder setFragmentTexture:look.table atIndex:2];
                [encoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4];
            }
        } @finally { [encoder endEncoding]; }
        id target = direct ? CFBridgingRelease(writer.surface()) : nil;
        if (nv12) {
            id<MTLComputeCommandEncoder> pack = [commands computeCommandEncoder];
            require(pack, @"No color converter");
            [pack setComputePipelineState:converter];
            [pack setTexture:attachment.texture atIndex:0];
            [pack setBuffer:packed offset:0 atIndex:0];
            [pack setBytes:&packing length:sizeof(packing) atIndex:1];
            if (direct) {
                auto surface = (__bridge CVPixelBufferRef)target;
                [pack setTexture:texture(textures, surface, hdr ? MTLPixelFormatR16Unorm : MTLPixelFormatR8Unorm, 0, held) atIndex:1];
                [pack setTexture:texture(textures, surface, hdr ? MTLPixelFormatRG16Unorm : MTLPixelFormatRG8Unorm, 1, held) atIndex:2];
            }
            [pack dispatchThreads:MTLSizeMake(w/2,h/2,1) threadsPerThreadgroup:MTLSizeMake(16,16,1)];
            [pack endEncoding];
        }
        [commands commit];
        if (direct) {
            queueing.push_back({commands, target, held});
            if (queueing.size() >= 3) sendFirst();
            continue;
        }
        [commands waitUntilCompleted];
        [held removeAllObjects];
        require(commands.status == MTLCommandBufferStatusCompleted, @"GPU rendering failed");
        if (nv12) {
            uint32_t size = (uint32_t)packed.length;
            writeBytes(&size, 4);
            writeBytes(packed.contents, size);
            fflush(stdout);
            continue;
        }
        require(CVPixelBufferLockBaseAddress(canvas, kCVPixelBufferLock_ReadOnly) == kCVReturnSuccess, @"Cannot read rendered frame");
        @try {
            if (compressed) {
                // A check goes to a model with every later turn. This holds as much detail as FFmpeg's at 1.4 times its size,
                // where the player's quality takes 2.2 times.
                NSData *bytes = jpeg(canvas, check ? .65 : .93);
                uint32_t size = (uint32_t)bytes.length;
                writeBytes(&size, 4);
                writeBytes(bytes.bytes, size);
            } else {
                uint32_t size = w*h*4;
                writeBytes(&size, 4);
                auto row = (const char *)CVPixelBufferGetBaseAddress(canvas);
                size_t stride = CVPixelBufferGetBytesPerRow(canvas);
                if (stride == w*4) writeBytes(row, size);
                else for (int i = 0; i < h; ++i) writeBytes(row + stride*i, w*4);
            }
            fflush(stdout);
        } @finally { CVPixelBufferUnlockBaseAddress(canvas, kCVPixelBufferLock_ReadOnly); }
    }
    if (direct) {
        while (!queueing.empty()) sendFirst();
        writer.finish();
        writer.rest();
        // Full-resolution HDR readers can each retain a decode queue while the worker is idle.
        if (hdr) { [sources removeAllObjects]; [order removeAllObjects]; CVMetalTextureCacheFlush(textures, 0); }
        const uint32_t finished = copy ? UINT32_MAX - 1 : UINT32_MAX;
        writeBytes(&finished, 4);
        if (copy) {
            const uint32_t copied = writer.copiedFrames();
            writeBytes(&copied, 4);
        }
        fflush(stdout);
    } else writer.close(); // A worker lent to a paused player holds no encoder.
}
@end

// A locked Mac can leave ordinary reads of Movies pending. Pin the file by
// metadata only, so the object we checked cannot become a directory before
// cloning. The kernel creates a new file atomically or fails without copying.
static int cloneVideo(const char *source, const char *destination) {
    if (source[0] != '/' || destination[0] != '/') return 1;
    const int fd = open(source, O_EVTONLY | O_NONBLOCK | O_NOFOLLOW_ANY | O_CLOEXEC);
    if (fd < 0) return 1;
    struct stat info;
    const bool cloned = fstat(fd, &info) == 0 && S_ISREG(info.st_mode) &&
        fclonefileat(fd, AT_FDCWD, destination, CLONE_NOFOLLOW_ANY | CLONE_ACL) == 0;
    close(fd);
    return cloned ? 0 : 1;
}

// Resident size misses compressed model weights precisely when memory runs short.
// Read only the processes selected by the engine, without starting a renderer.
static int memoryFootprint(int count, char **pids) {
    uint64_t bytes = 0;
    for (int i = 0; i < count; ++i) {
        char *end = nullptr;
        const long pid = strtol(pids[i], &end, 10);
        if (*end || pid <= 0 || pid > INT_MAX) return 1;
        rusage_info_v0 usage = {};
        if (proc_pid_rusage((int)pid, RUSAGE_INFO_V0, (rusage_info_t *)&usage) == 0)
            bytes += usage.ri_phys_footprint;
        else if (i == 0) return 1; // The engine must be readable. A helper may already have exited.
    }
    std::cout << bytes << std::endl;
    return 0;
}

// A count of processor time that only grows: each process's own, and that of the helpers it started which have ended.
// Most FFmpeg runs are shorter than the time between two readings, so a list of what is running misses their work.
static int processorSeconds(int count, char **pids) {
    mach_timebase_info_data_t tick = {};
    if (mach_timebase_info(&tick) != KERN_SUCCESS || !tick.denom) return 1;
    uint64_t ticks = 0;
    for (int i = 0; i < count; ++i) {
        char *end = nullptr;
        const long pid = strtol(pids[i], &end, 10);
        if (*end || pid <= 0 || pid > INT_MAX) return 1;
        rusage_info_v1 usage = {};
        if (proc_pid_rusage((int)pid, RUSAGE_INFO_V1, (rusage_info_t *)&usage) == 0)
            ticks += usage.ri_user_time + usage.ri_system_time + usage.ri_child_user_time + usage.ri_child_system_time;
        else if (i == 0) return 1; // The engine must be readable. A helper may already have exited.
    }
    std::cout << std::fixed << (double)ticks * tick.numer / tick.denom / 1e9 << std::endl;
    return 0;
}

int main(int argc, char **argv) {
    if (argc > 2 && std::strcmp(argv[1], "--processor-seconds") == 0)
        return processorSeconds(argc - 2, argv + 2);
    if (argc > 2 && std::strcmp(argv[1], "--memory-footprint") == 0)
        return memoryFootprint(argc - 2, argv + 2);
    if (argc > 1 && std::strcmp(argv[1], "--clone-video") == 0)
        return argc == 4 ? cloneVideo(argv[2], argv[3]) : 1;
    signal(SIGPIPE, SIG_IGN);
    @autoreleasepool {
        Renderer *renderer = nil;
        std::string line;
        while (std::getline(std::cin, line)) @autoreleasepool {
            @try {
                NSData *data = [NSData dataWithBytesNoCopy:line.data() length:line.size() freeWhenDone:NO];
                NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
                require([request isKindOfClass:NSDictionary.class], @"Invalid frame plan");
                if (!renderer) renderer = [Renderer new];
                [renderer render:request];
            } @catch (NSException *error) {
                fprintf(stderr, "%s\n", error.reason.UTF8String);
                renderer = nil;
                uint32_t marker = 0;
                writeBytes(&marker, 4);
                fflush(stdout);
            }
        }
    }
    return 0;
}
