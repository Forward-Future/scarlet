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

// Retain only the current sample. Continue decoding over a short forward move,
// but use the file's sync sample index for a jump or reverse seek.
@interface FrameSource : NSObject {
    AVURLAsset *asset;
    AVAssetTrack *track;
    AVAssetReader *reader;
    AVAssetReaderTrackOutput *output;
    CMSampleBufferRef sample;
    CVPixelBufferRef image;
    struct stat stamp;
    double lastPTS, rate, anchor, firstPTS;
    NSInteger index;
    BOOL anchored;
    BOOL alpha;
}
@property(nonatomic) BOOL tenBit;
- (instancetype)initWithPath:(NSString *)path;
- (BOOL)matches:(NSString *)path;
- (CVPixelBufferRef)pixelsForLayer:(NSDictionary *)layer indexedSeek:(BOOL)enabled;
@end

static BOOL isImage(NSString *path) {
    return [@[@"png", @"jpg", @"jpeg", @"bmp"] containsObject:path.pathExtension.lowercaseString];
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

@implementation FrameSource
- (instancetype)initWithPath:(NSString *)path {
    self = [super init];
    if (!self) return nil;
    require(path.isAbsolutePath && stat(path.fileSystemRepresentation, &stamp) == 0 && S_ISREG(stamp.st_mode),
            @"A local media file is required");
    NSURL *url = [NSURL fileURLWithPath:path];
    if (isImage(path)) {
        CGImageSourceRef data = CGImageSourceCreateWithURL((__bridge CFURLRef)url, nullptr);
        require(data && CGImageSourceGetCount(data), @"Cannot open the still image");
        CGImageRef still = CGImageSourceCreateImageAtIndex(data, 0, nullptr);
        CFRelease(data);
        require(still, @"Cannot read the still image");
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
        return self;
    }
    require([@[@"mp4", @"mov", @"m4v"] containsObject:path.pathExtension.lowercaseString], @"Unsupported movie type");
    asset = [AVURLAsset URLAssetWithURL:url options:@{AVURLAssetPreferPreciseDurationAndTimingKey:@YES}];
    track = [asset tracksWithMediaType:AVMediaTypeVideo].firstObject;
    require(track && CGAffineTransformIsIdentity(track.preferredTransform), @"Missing or rotated picture track");
    CMFormatDescriptionRef desc = (__bridge CMFormatDescriptionRef)track.formatDescriptions.firstObject;
    require(desc, @"Unknown video format");
    FourCharCode codec = CMFormatDescriptionGetMediaSubType(desc);
    alpha = codec == kCMVideoCodecType_AppleProRes4444 || codec == kCMVideoCodecType_AppleProRes4444XQ;
    require(alpha || codec == kCMVideoCodecType_H264 || codec == kCMVideoCodecType_HEVC,
            @"Movie requires the compatibility renderer");
    require(alpha || ![track hasMediaCharacteristic:AVMediaCharacteristicContainsAlphaChannel],
            @"A movie with auxiliary alpha needs the compatibility renderer");
    rate = track.nominalFrameRate;
    require(rate > 0 && rate < 500, @"Unsupported frame rate");
    return self;
}
- (BOOL)matches:(NSString *)path {
    struct stat s;
    return stat(path.fileSystemRepresentation, &s) == 0 && s.st_dev == stamp.st_dev && s.st_ino == stamp.st_ino &&
        s.st_size == stamp.st_size && s.st_mtimespec.tv_sec == stamp.st_mtimespec.tv_sec &&
        s.st_mtimespec.tv_nsec == stamp.st_mtimespec.tv_nsec && s.st_ctimespec.tv_sec == stamp.st_ctimespec.tv_sec &&
        s.st_ctimespec.tv_nsec == stamp.st_ctimespec.tv_nsec;
}
- (void)dealloc {
    [reader cancelReading];
    if (sample) CFRelease(sample);
    if (image) CVPixelBufferRelease(image);
}
- (void)seek:(double)start {
    [reader cancelReading];
    if (sample) { CFRelease(sample); sample = nullptr; }
    NSError *error = nil;
    reader = [[AVAssetReader alloc] initWithAsset:asset error:&error];
    require(reader, error.localizedDescription ?: @"Cannot create media reader");
    NSDictionary *settings = @{
        (id)kCVPixelBufferPixelFormatTypeKey: @(alpha ? kCVPixelFormatType_32BGRA :
            self.tenBit ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
        (id)kCVPixelBufferMetalCompatibilityKey: @YES, (id)kCVPixelBufferIOSurfacePropertiesKey: @{}
    };
    output = [AVAssetReaderTrackOutput assetReaderTrackOutputWithTrack:track outputSettings:settings];
    output.alwaysCopiesSampleData = NO;
    require([reader canAddOutput:output], @"Unsupported decoder output");
    [reader addOutput:output];
    reader.timeRange = CMTimeRangeMake(CMTimeMakeWithSeconds(fmax(0., start), 1000000), kCMTimePositiveInfinity);
    require([reader startReading], reader.error.localizedDescription ?: @"Cannot start media reader");
}
- (CVPixelBufferRef)pixelsAt:(double)seconds seek:(BOOL)seek step:(NSInteger)step
                    sourceIn:(double)begin sourceOut:(double)end {
    if (image) return image;
    const double half = 0.5 / rate;
    require(step >= 0 && step <= 4096, @"Invalid sample step");
    const double threshold = seek ? CMTimeGetSeconds(CMTimeMakeWithSeconds(seconds, track.naturalTimeScale)) : seconds - half;
    bool continuing = seek && anchored && anchor == seconds && index <= step && lastPTS < end;
    // Read one extra sample before a random target. A time-range start can
    // truncate a sample's presentation time, so never use it as a seek match.
    if (!continuing) {
        if (!sample || !output || lastPTS >= end || lastPTS > threshold + 1e-7 || seconds > lastPTS + 8. / rate) {
            // A short tail can need the picture immediately before the seek.
            [self seek:seconds - (end - seconds < 1.5 / rate ? 2.25 : 1.25) / rate];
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
- (CVPixelBufferRef)pixelsForLayer:(NSDictionary *)layer indexedSeek:(BOOL)enabled {
    const double seconds = [layer[@"time"] doubleValue];
    const BOOL seek = [layer[@"seek"] boolValue];
    const NSInteger step = [layer[@"step"] integerValue];
    const double begin = [layer[@"sourceIn"] doubleValue];
    const double end = layer[@"sourceOut"] ? [layer[@"sourceOut"] doubleValue] : INFINITY;
    require(begin >= 0 && begin < end, @"Invalid source trim");
    require(std::isfinite(seconds) && seconds >= 0, @"Invalid frame time");
    const bool continuing = anchored && anchor == seconds && index <= step;
    if (enabled && seek && !image && !alpha && step >= 8 && step <= 4096 &&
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
            anchored = NO;
            if (sample) { CFRelease(sample); sample = nullptr; }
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
struct Params { float4 dest, crop, canvas, style, border, shadow, tint, check; };
struct Vertex { float4 position [[position]]; };
vertex Vertex vertexMain(uint id [[vertex_id]], constant Params &p [[buffer(0)]]) {
    float2 corner = float2(id & 1, id >> 1);
    float pad = p.style.z > 0 ? 3 * p.shadow.z + max(abs(p.shadow.x), abs(p.shadow.y)) : 0.;
    pad += p.style.w;
    float2 xy = p.dest.xy - pad + (p.dest.zw + 2 * pad) * corner;
    return { float4(xy / p.canvas.xy * float2(2,-2) + float2(-1,1), 0, 1) };
}
float rounded(float2 q, float2 size, float radius) {
    float2 d = abs(q - size * .5) - size * .5 + radius;
    return length(max(d,0.f)) + min(max(d.x,d.y),0.f) - radius;
}
float4 weights(float t) {
    float u = 1 - t;
    return float4(-.6*t*u*u, 1 - 2.4*t*t + 1.4*t*t*t, 1 - 2.4*u*u + 1.4*u*u*u, -.6*u*t*t);
}
float4 cubic(texture2d<float> input, float2 uv, float4 crop) {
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
            row += input.read(uint2(clamp(base + int2(x,y), first, last))) * wx[x];
        value += row * wy[y];
    }
    return value;
}
// Premultiplied RGBA into premultiplied 709 codes. The offsets must
// scale with alpha for "over" blending in the same render pass.
float3 videoCode(float3 rgb, float a) {
    float y = dot(rgb,float3(.2126,.7152,.0722));
    return (float3(16.,128.,128.) * a + float3(219.*y,224.*(rgb.br-y)/float2(1.8556,1.5748))) / 255.;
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
fragment float4 picture(Vertex in [[stage_in]], constant Params &p [[buffer(0)]],
                        texture2d<float> primary [[texture(0)]], texture2d<float> chroma [[texture(1)]]) {
    constexpr sampler linearSampler(coord::normalized, address::clamp_to_edge, filter::linear);
    float2 q = in.position.xy - p.dest.xy;
    float2 uv = (q / p.dest.zw) * p.crop.zw + p.crop.xy;
    float2 step = p.crop.zw / p.dest.zw;
    float2 inset = .5 / float2(primary.get_width(), primary.get_height());
    float2 lo = p.crop.xy + inset, hi = p.crop.xy + p.crop.zw - inset;
    uv = clamp(uv,lo,hi);
    float4 color;
    bool zoom = step.x * primary.get_width() < .999;
    bool reduce = step.x * primary.get_width() > 1.6;
    float2 dx = float2(step.x,0)*.25, dy = float2(0,step.y)*.25;
    // A check is a small picture of a large one, and four samples skip whole lines of it past a reduction of four.
    // It averages every source pixel instead, each with its own alpha: a thin line on a clear ground stays as bright.
    bool every = reduce && p.check.x > 0;
    float2 averaged = 0;
    if (every) {
        int2 count = int2(clamp(ceil(step * float2(primary.get_width(), primary.get_height())), 1., p.check.x));
        color = 0;
        for (int y = 0; y < count.y; y++) for (int x = 0; x < count.x; x++) {
            float2 at = clamp(uv + ((float2(x,y) + .5) / float2(count) - .5) * step, lo, hi);
            float4 pixel = primary.sample(linearSampler, at);
            if (p.canvas.z > 0) averaged += chroma.sample(linearSampler, at).rg;
            else if (p.canvas.w == 0) pixel.rgb *= pixel.a;
            color += pixel;
        }
        color /= count.x * count.y;
        averaged /= count.x * count.y;
    } else if (reduce) {
        color = (primary.sample(linearSampler, clamp(uv - dx - dy,lo,hi)) + primary.sample(linearSampler, clamp(uv + dx - dy,lo,hi))
               + primary.sample(linearSampler, clamp(uv - dx + dy,lo,hi)) + primary.sample(linearSampler, clamp(uv + dx + dy,lo,hi))) * .25;
    } else color = zoom ? cubic(primary, uv, p.crop) : primary.sample(linearSampler, uv);
    // In a planar export the canvas stores Y, Cb, Cr and alpha in its
    // four channels. Keep one chroma sample at the center of each 2x2 block
    // so scaling and repacking do not filter the camera's color twice.
    bool hdr = p.tint.w >= 2;
    bool planar = p.tint.w == 1 || (hdr && p.canvas.z == 2);
    if (p.canvas.z > 0) {
        float2 cuv = uv;
        if (planar) {
            float2 center = floor(in.position.xy * .5) * 2. + 1.;
            cuv = (center - p.dest.xy) * step + p.crop.xy;
        }
        float2 encoded = every ? averaged : zoom ? cubic(chroma, cuv, p.crop).rg : chroma.sample(linearSampler, cuv).rg;
        if (p.canvas.z == 2) color = float4(float3(color.r, encoded) * (65535.f/64.f), 1.);
        else if (planar) color = float4(color.r, encoded, 1.);
        else {
            float y = (color.r * 255. - 16.) / 219.;
            float2 c = (encoded * 255. - 128.) / 224.;
            float3 rgb = y + float3(1.5748*c.y, -.187324*c.x - .468124*c.y, 1.8556*c.x);
            color = float4(saturate(rgb), 1.);
        }
    } else {
        if (p.canvas.w == 0 && !every) color.rgb *= color.a;
        if (planar) color.rgb = videoCode(color.rgb, color.a);
    }
    if (hdr && p.canvas.z != 2 && color.a > 0)
        color.rgb = toHDR(color.rgb / color.a, p.tint.w == 3) * color.a;
    float distance = rounded(q, p.dest.zw, p.style.y);
    float edge = p.style.y > 0 ? saturate(.5 - distance) : float(distance <= 0);
    color *= edge;
    if (p.style.w > 0) {
        float coverage = saturate(.5 + p.style.w - distance) * (1. - edge) * p.border.a;
        color += float4(planar ? videoCode(p.border.rgb,1.) : p.border.rgb, 1) * coverage;
    }
    color *= p.style.x;
    if (p.style.z > 0) {
        float sd = rounded(q - p.shadow.xy, p.dest.zw, p.style.y) / p.shadow.z;
        // Normal CDF approximation for the soft edge of a rounded rectangle.
        float opacity = (1. - color.a) * p.shadow.w * p.style.x / (1. + exp(1.702 * sd));
        color += float4(planar ? videoCode(p.tint.rgb,1.) : p.tint.rgb, 1) * opacity;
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

// Keep a lone, opaque camera image in its original color planes. Scaling
// each plane independently preserves chroma detail and out-of-gamut samples.
kernel void scalePlane(texture2d<float> input [[texture(0)]],
                       texture2d<float, access::write> output [[texture(1)]],
                       constant float4 *params [[buffer(0)]], uint2 tid [[thread_position_in_grid]]) {
    constexpr sampler linearSampler(coord::normalized, address::clamp_to_edge, filter::linear);
    float4 dest = params[0], crop = params[1];
    float2 size = float2(input.get_width(), input.get_height());
    float2 step = crop.zw/dest.zw;
    float2 uv = crop.xy + (float2(tid) + .5 - dest.xy) * step;
    float2 lo = crop.xy + .5 / size, hi = crop.xy + crop.zw - .5 / size;
    float4 value;
    if (step.x * size.x > 1.6) {
        float2 a = step * .25, b = a * float2(1,-1);
        value = (input.sample(linearSampler,clamp(uv+a,lo,hi)) + input.sample(linearSampler,clamp(uv-a,lo,hi)) +
                 input.sample(linearSampler,clamp(uv+b,lo,hi)) + input.sample(linearSampler,clamp(uv-b,lo,hi))) * .25;
    } else {
        value = cubic(input, uv, crop);
    }
    output.write(value,tid);
}

// Convert a 2x2 block into four studio-range Y samples and one interleaved
// chroma sample. A single shared buffer lets the encoder read packed NV12.
kernel void packVideo(texture2d<float, access::read> input [[texture(0)]],
                      device uchar *dst [[buffer(0)]],
                      texture2d<float, access::write> yPlane [[texture(1)]],
                      texture2d<float, access::write> uvPlane [[texture(2)]],
                      constant uint &packing [[buffer(1)]], uint2 tid [[thread_position_in_grid]]) {
    uint2 p = tid * 2;
    uint w = input.get_width(), h = input.get_height();
    if (p.x >= w || p.y >= h) return;
    if (packing == 2 || packing == 3) {
        float2 chroma = 0;
        for (uint y = 0; y < 2; ++y) for (uint x = 0; x < 2; ++x) {
            float3 yuv = input.read(p + uint2(x,y)).rgb;
            float code = packing == 3 ? round(yuv.r)*(64.f/65535.f) : yuv.r;
            yPlane.write(float4(code),p+uint2(x,y));
            chroma += yuv.gb;
        }
        chroma *= .25;
        if (packing == 3) chroma = round(chroma)*(64.f/65535.f);
        uvPlane.write(float4(chroma,0,1),tid);
        return;
    }
    const bool direct = packing != 0;
    float3 total = 0;
    for (uint y = 0; y < 2; ++y) for (uint x = 0; x < 2; ++x) {
        float3 rgb = input.read(p + uint2(x,y)).rgb;
        float luma = dot(rgb, float3(.2126,.7152,.0722));
        float code = round(16.+219.*luma);
        if (direct) yPlane.write(float4(code/255.),p+uint2(x,y));
        else dst[(p.y+y)*w+p.x+x] = uchar(code);
        total += rgb;
    }
    float3 rgb = total * .25;
    float luma = dot(rgb, float3(.2126,.7152,.0722));
    uint uv = w*h + tid.y*w + p.x;
    float2 c = round(128.+224.*(rgb.br-luma)/float2(1.8556,1.5748));
    if (direct) uvPlane.write(float4(c/255.,0,1),tid);
    else { dst[uv] = uchar(c.x); dst[uv+1] = uchar(c.y); }
}
)METAL";

struct Params { simd_float4 dest, crop, canvas, style, border, shadow, tint, check; };

// The input and output surfaces remain leased through GPU completion. A few
// in-flight frames let the decoder, GPU and encoder run concurrently in order.
struct Flight {
    id<MTLCommandBuffer> command;
    id target;
    NSArray *inputs;
};

static bool originalSize(NSDictionary *layer, int w, int h) {
    return [layer[@"opacity"] doubleValue] == 1 && ![layer[@"radius"] doubleValue] &&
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

@interface Renderer : NSObject {
    id<MTLDevice> device;
    id<MTLCommandQueue> queue;
    id<MTLRenderPipelineState> pipeline, hdrPipeline;
    MTLRenderPipelineDescriptor *hdrDescriptor;
    id<MTLComputePipelineState> converter, scaler, lift;
    id<MTLBuffer> packed;
    CVMetalTextureCacheRef textures;
    CVPixelBufferRef canvas;
    NSMutableDictionary<NSString *, FrameSource *> *sources;
    NSMutableArray<NSString *> *order;
}
- (void)render:(NSDictionary *)request;
@end

@implementation Renderer
- (instancetype)init {
    self = [super init];
    if (!self) return nil;
    sources = [NSMutableDictionary new];
    order = [NSMutableArray new];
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
    return self;
}
- (void)dealloc {
    if (textures) CFRelease(textures);
    if (canvas) CVPixelBufferRelease(canvas);
}
- (FrameSource *)sourceForLayer:(NSDictionary *)layer checked:(NSMutableSet *)checked occurrence:(NSInteger)occurrence {
    NSString *file = layer[@"path"];
    // Two layers can show different times of one movie. Each needs a cursor
    // so that reading the inset never rewinds the background decode.
    NSString *key = occurrence ? [NSString stringWithFormat:@"%ld:%@", (long)occurrence, file] : file;
    const BOOL tenBit = [layer[@"tenBit"] boolValue];
    if (tenBit) key = [@"10:" stringByAppendingString:key];
    FrameSource *source = sources[key];
    if (!source || (![checked containsObject:key] && ![source matches:file])) {
        source = [[FrameSource alloc] initWithPath:file];
        source.tenBit = tenBit;
        sources[key] = source;
    }
    [checked addObject:key];
    [order removeObject:key];
    [order addObject:key];
    if (order.count > 6) { [sources removeObjectForKey:order.firstObject]; [order removeObjectAtIndex:0]; }
    return source;
}
- (CVPixelBufferRef)readLayer:(NSDictionary *)layer checked:(NSMutableSet *)checked occurrence:(NSInteger)occurrence
                    indexedSeek:(BOOL)indexedSeek {
    FrameSource *source = [self sourceForLayer:layer checked:checked occurrence:occurrence];
    return [source pixelsForLayer:layer indexedSeek:indexedSeek];
}

// First reads can both need a seek from the previous keyframe. Resolve the
// LRU serially. Only the two independent cursors touch their readers in parallel.
- (NSArray *)firstPictures:(NSArray *)layers checked:(NSMutableSet *)checked indexedSeek:(BOOL)indexedSeek {
    NSDictionary *a = layers[0], *b = layers[1];
    if (![a isKindOfClass:NSDictionary.class] || ![b isKindOfClass:NSDictionary.class]) return nil;
    NSString *left = a[@"path"], *right = b[@"path"];
    if (![left isKindOfClass:NSString.class] || ![right isKindOfClass:NSString.class] ||
        [left isEqual:right] || isImage(left) || isImage(right)) return nil;
    struct Read {
        FrameSource *source;
        NSDictionary *layer;
        id pixels = nil;
        NSException *error = nil;
        bool failed = false;
    } pair[2] = { { [self sourceForLayer:a checked:checked occurrence:0], a },
                  { [self sourceForLayer:b checked:checked occurrence:0], b } };
    Read *reads = pair;
    dispatch_apply(2, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t i) {
        Read &r = reads[i];
        try {
            @autoreleasepool {
                @try { r.pixels = (__bridge id)[r.source pixelsForLayer:r.layer indexedSeek:indexedSeek]; }
                @catch (NSException *error) { r.error = error; }
            }
        } catch (...) { r.failed = true; }
    });
    // dispatch_apply has joined both reads. Report failures in layer order.
    for (auto &r : pair) {
        if (r.error) @throw r.error;
        require(!r.failed && r.pixels, @"Could not read the first picture");
    }
    return @[pair[0].pixels, pair[1].pixels];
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
    // The most samples a side for one pixel of a check picture. Playback keeps the pictures its cached sections hold.
    const float check = compressed && request[@"check"] == (__bridge id)kCFBooleanTrue ? 64 : 0;
    HardwareEncoder writer;
    uint32_t direct = nv12 && request[@"avc"] != nil;
    if (hdr) {
        require(request[@"hevc"][@"transfer"] && !direct, @"Expected a Main 10 session");
        if (!hdrPipeline) hdrPipeline = [device newRenderPipelineStateWithDescriptor:hdrDescriptor error:nullptr];
        require(hdrPipeline, @"Cannot build HDR compositor");
        writer.start(w, h, request[@"hevc"], frames.count);
        direct = true;
    } else if (direct) writer.start(w,h,request[@"avc"],frames.count);
    const bool planar = direct && request[@"avc"][@"planar"] == (__bridge id)kCFBooleanTrue;
    const uint32_t packing = hdr ? 3 : planar ? 2 : direct;
    const float colorMode = hdr ? ([request[@"hevc"][@"transfer"] isEqual:@"hlg"] ? 2.f : 3.f) : float(planar);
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
    for (size_t i = 0; i < frames.count; ++i) @autoreleasepool {
        NSArray *layers = frames[i];
        require([layers isKindOfClass:NSArray.class] && layers.count <= 64, @"Too many layers");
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
            const uint32_t pq = colorMode == 3;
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
        NSMutableArray *held = [NSMutableArray new];
        NSArray *first = nil;
        if (!i && direct && layers.count == 2 && !copy && !planar &&
            request[@"parallelFirstFrame"] == (__bridge id)kCFBooleanTrue && !request[@"avc"][@"boundaries"])
            first = [self firstPictures:layers checked:checked indexedSeek:indexedSeek];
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
            if (direct && !hdr && videoRange && [layer[@"opacity"] doubleValue] == 1 && ![layer[@"radius"] doubleValue] &&
                x <= 0 && y <= 0 && x+width >= w && y+height >= h) {
                if (unchanged) {
                    queueing.push_back({nil, (__bridge id)single, nil});
                } else {
                    [held addObject:(__bridge id)single];
                    id target = CFBridgingRelease(writer.surface());
                    auto commands = [queue commandBuffer];
                    auto scale = [commands computeCommandEncoder];
                    require(scale, @"Cannot scale a camera frame");
                    @try {
                        [scale setComputePipelineState:scaler];
                        for (int plane = 0; plane < 2; ++plane) {
                            auto format = plane ? MTLPixelFormatRG8Unorm : MTLPixelFormatR8Unorm;
                            auto output = texture(textures, (__bridge CVPixelBufferRef)target, format, plane, held);
                            [scale setTexture:texture(textures, single, format, plane, held) atIndex:0];
                            [scale setTexture:output atIndex:1];
                            simd_float4 params[2] = {
                                simd_make_float4(x,y,width,height) * (plane ? .5f : 1.f),
                                {[layer[@"sx"] floatValue], [layer[@"sy"] floatValue], [layer[@"sw"] floatValue], [layer[@"sh"] floatValue]}
                            };
                            [scale setBytes:params length:sizeof(params) atIndex:0];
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
        [held addObject:canvasLease];
        MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
        auto attachment = pass.colorAttachments[0];
        attachment.texture = canvasTexture;
        attachment.loadAction = MTLLoadActionClear;
        attachment.clearColor = hdr ? MTLClearColorMake(64,512,512,1) : planar ? MTLClearColorMake(16./255.,128./255.,128./255.,1.) : MTLClearColorMake(0,0,0,1);
        attachment.storeAction = MTLStoreActionStore;
        id<MTLCommandBuffer> commands = [queue commandBuffer];
        id<MTLRenderCommandEncoder> encoder = [commands renderCommandEncoderWithDescriptor:pass];
        require(encoder, @"Cannot make render encoder");
        [encoder setRenderPipelineState:hdr ? hdrPipeline : pipeline];
        // Keep IOSurfaces leased until the GPU has finished sampling every layer,
        // even if one file appears at multiple times in this same composite.
        @try {
            NSMutableDictionary *seen = layers.count > 1 ? [NSMutableDictionary new] : nil;
            NSUInteger slot = 0;
            // A recording's samples are the ones that show shifted in a check, with everything laid over it. A picture
            // under every recording and drawn graphic keeps its own colors.
            bool shifted = false;
            for (NSDictionary *layer in layers) {
                NSString *file = layer[@"path"];
                shifted |= check && !isImage(file);
                NSInteger occurrence = [seen[file] integerValue];
                seen[file] = @(occurrence + 1);
                CVPixelBufferRef pixels = first ? (__bridge CVPixelBufferRef)first[slot++] :
                    single ?: [self readLayer:layer checked:checked occurrence:occurrence indexedSeek:indexedSeek];
                [held addObject:(__bridge id)pixels];
                bool yuv = CVPixelBufferIsPlanar(pixels);
                bool tenBit = hdr && [layer[@"tenBit"] boolValue];
                if (tenBit) require(CVPixelBufferGetPixelFormatType(pixels) == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange,
                                    @"Expected a ten-bit video surface");
                auto primary = texture(textures, pixels, tenBit ? MTLPixelFormatR16Unorm :
                    yuv ? MTLPixelFormatR8Unorm : MTLPixelFormatBGRA8Unorm, 0, held);
                auto secondary = yuv ? texture(textures, pixels, tenBit ? MTLPixelFormatRG16Unorm : MTLPixelFormatRG8Unorm, 1, held) : primary;
                [encoder setFragmentTexture:primary atIndex:0];
                [encoder setFragmentTexture:secondary atIndex:1];
                NSArray *border = layer[@"borderRGBA"] ?: @[@0,@0,@0,@0];
                NSArray *shadow = layer[@"shadowStyle"] ?: @[@0,@(round(10.*h/1080)),@(fmax(.5,18.*h/1080)),@.45,@0,@0,@0];
                Params params = {
                    {[layer[@"x"] floatValue], [layer[@"y"] floatValue], [layer[@"w"] floatValue], [layer[@"h"] floatValue]},
                    {[layer[@"sx"] floatValue], [layer[@"sy"] floatValue], [layer[@"sw"] floatValue], [layer[@"sh"] floatValue]},
                    {(float)w, (float)h, tenBit ? 2.f : float(yuv), (float)isImage(file)},
                    {[layer[@"opacity"] floatValue], [layer[@"radius"] floatValue], [layer[@"shadow"] boolValue] ? 1.f : 0.f, [layer[@"border"] floatValue]},
                    {[border[0] floatValue], [border[1] floatValue], [border[2] floatValue], [border[3] floatValue]},
                    {[shadow[0] floatValue], [shadow[1] floatValue], [shadow[2] floatValue], [shadow[3] floatValue]},
                    {[shadow[4] floatValue], [shadow[5] floatValue], [shadow[6] floatValue], colorMode},
                    {check, (float)shifted, 0, 0}
                };
                [encoder setVertexBytes:&params length:sizeof(params) atIndex:0];
                [encoder setFragmentBytes:&params length:sizeof(params) atIndex:0];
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
        // Full-resolution HDR readers can each retain a decode queue while the worker is idle.
        if (hdr) { [sources removeAllObjects]; [order removeAllObjects]; CVMetalTextureCacheFlush(textures, 0); }
        const uint32_t finished = copy ? UINT32_MAX - 1 : UINT32_MAX;
        writeBytes(&finished, 4);
        if (copy) {
            const uint32_t copied = writer.copiedFrames();
            writeBytes(&copied, 4);
        }
        fflush(stdout);
    }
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
