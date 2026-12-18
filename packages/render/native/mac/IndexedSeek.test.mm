// Exercise the actual frame reader without launching the compositor or app.
#define main scarletFrameWorkerMain
#include "Frames.mm"
#undef main
#include <cassert>

@interface SeekProbe : FrameSource {
@public
    NSInteger seeks;
    double startTime;
    BOOL missFirst;
}
- (double)lastTime;
@end

@implementation SeekProbe
- (void)seek:(double)start {
    ++seeks;
    startTime = start;
    // Simulate a reader landing too late. Only the first seek is displaced.
    [super seek:start + (missFirst && seeks == 1 ? .25 : 0.)];
}
- (double)lastTime { return lastPTS; }
@end

static NSData *pictureBytes(CVPixelBufferRef pixels) {
    assert(CVPixelBufferGetPlaneCount(pixels) == 2);
    assert(!CVPixelBufferLockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly));
    NSMutableData *data = [NSMutableData data];
    for (int plane = 0; plane < 2; ++plane) {
        auto base = (const uint8_t *)CVPixelBufferGetBaseAddressOfPlane(pixels, plane);
        const auto stride = CVPixelBufferGetBytesPerRowOfPlane(pixels, plane);
        for (size_t y = 0; y < CVPixelBufferGetHeightOfPlane(pixels, plane); ++y)
            [data appendBytes:base + y * stride length:CVPixelBufferGetWidth(pixels)];
    }
    CVPixelBufferUnlockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly);
    return data;
}

static NSData *picture(SeekProbe *reader, NSDictionary *layer, BOOL indexed) {
    return pictureBytes([reader pixelsForLayer:layer indexedSeek:indexed]);
}

// Build the real reader cache without initializing Metal or an encoder.
@interface ReaderProbe : Renderer
- (instancetype)initForReading;
@end

@implementation ReaderProbe
- (instancetype)initForReading {
    sources = [NSMutableDictionary new];
    order = [NSMutableArray new];
    return self;
}
@end

static void exercisePair(NSString *a, NSString *b) {
    ReaderProbe *renderer = [[ReaderProbe alloc] initForReading];
    SeekProbe *serial[] = { [[SeekProbe alloc] initWithPath:a], [[SeekProbe alloc] initWithPath:b] };
    auto layers = [&](int left, int right) {
        return @[
            @{@"path": a, @"time": @.027, @"seek": @YES, @"step": @(left)},
            @{@"path": b, @"time": @.028, @"sourceStart": @.001, @"seek": @YES, @"step": @(right)}
        ];
    };
    auto compare = [&](NSArray *pair, BOOL indexed) {
        NSArray *pixels = [renderer firstPictures:pair checked:[NSMutableSet new] indexedSeek:indexed];
        assert(pixels.count == 2);
        for (int i = 0; i < 2; ++i) {
            NSData *actual = pictureBytes((__bridge CVPixelBufferRef)pixels[i]);
            assert([actual isEqual:picture(serial[i], pair[i], NO)]);
        }
    };
    compare(layers(2, 5), NO);
    compare(layers(52, 38), YES);
    // Reject one read while the other has to seek backwards. The exception
    // must reach this caller only after both readers can safely be reused.
    @try {
        [renderer firstPictures:layers(-1, 12) checked:[NSMutableSet new] indexedSeek:YES];
        assert(false);
    } @catch (NSException *error) {
        assert([error.name isEqual:@"FrameError"] && [error.reason isEqual:@"Invalid sample step"]);
    }
    compare(layers(53, 13), YES);
}

static void exercise(NSString *path, double origin) {
    auto create = [&] { return [[SeekProbe alloc] initWithPath:path]; };
    SeekProbe *normal = create(), *fast = create();
    auto layer = [&](int step) {
        return @{@"time": @(origin + .027), @"sourceStart": @(origin), @"seek": @YES, @"step": @(step)};
    };
    auto compare = [&](int step) {
        auto expected = picture(normal, layer(step), NO);
        assert([expected isEqual:picture(fast, layer(step), YES)]);
        // First eligible picture is sample one. The 90 kHz source stores
        // alternating 33 and 34 ms intervals, including a leading edit.
        const double pts = origin + round((step + 1) * 1001. / 30.) / 1000.;
        assert(fabs(fast.lastTime - pts) < 1e-7 && fabs(normal.lastTime - pts) < 1e-7);
    };
    compare(52);
    assert(normal->startTime < .03 && fast->startTime > 1.6);
    compare(52);
    compare(53);
    compare(54);
    assert(fast->seeks == 1);
    compare(68);
    assert(fast->seeks == 2 && fast->startTime > 2.);
    compare(14);
    assert(fast->seeks == 3 && fast->startTime > .4);
    compare(15);
    compare(3);
    assert(fast->startTime < .03);

    // The reader fills the moment before a late first picture with a black one of its own.
    for (id seek : { @YES, @NO }) {
        SeekProbe *opening = create();
        auto at = [&](int step) { return @{@"time": @0., @"sourceStart": @(origin), @"seek": seek, @"step": @(step)}; };
        picture(opening, at(0), NO);
        assert(fabs(opening.lastTime - origin) < 1e-7);
        if (![seek boolValue]) continue;
        auto expected = picture(opening, at(12), NO);
        assert(fabs(opening.lastTime - origin - round(12 * 1001. / 30.) / 1000.) < 1e-7);
        assert([expected isEqual:picture(create(), at(12), YES)]);
    }

    // Slow motion, and footage at a lower rate than the video, show one picture on several frames. It is in hand by then.
    SeekProbe *slow = create();
    auto named = [&](int n) { return @{@"time": @(origin + round(n * 1001. / 30.) / 1000.)}; };
    for (int n = 40; n < 46; ++n) for (int times = 0; times < 3; ++times)
        assert([picture(slow, named(n), YES) isEqual:picture(normal, layer(n - 1), NO)]);
    assert(slow->seeks == 1);
    assert([picture(slow, named(41), YES) isEqual:picture(normal, layer(40), NO)] && slow->seeks == 2);

    // An irregularly rounded PTS can be legal even if the nominal sample
    // rate puts it outside the trim. Compare both sides of the actual tick.
    for (BOOL indexed : { NO, YES }) {
        SeekProbe *bounded = create();
        NSMutableDictionary *trim = [layer(52) mutableCopy];
        const double at = origin + round(53 * 1001. / 30.) / 1000.;
        trim[@"sourceOut"] = @(at + .000001);
        assert([picture(bounded, trim, indexed) isEqual:picture(normal, layer(52), NO)]);
        trim[@"sourceOut"] = @(at);
        assert([picture(bounded, trim, indexed) isEqual:picture(normal, layer(51), NO)]);
        assert([picture(bounded, layer(52), indexed) isEqual:picture(normal, layer(52), NO)]);
        // Only a fraction of sample 52 remains when the section begins.
        trim[@"time"] = @(at - .006);
        trim[@"step"] = @0;
        trim[@"sourceIn"] = @(at - .1);
        trim[@"sourceOut"] = @(at - .002);
        assert([picture(bounded, trim, indexed) isEqual:picture(normal, layer(51), NO)]);
        trim[@"sourceIn"] = @(at - .008);
        @try {
            picture(bounded, trim, indexed);
            assert(false);
        } @catch (NSException *error) {
            assert([error.name isEqual:@"FrameError"]);
        }
    }

    SeekProbe *badOffset = create();
    NSMutableDictionary *ambiguous = [layer(52) mutableCopy];
    ambiguous[@"sourceStart"] = @(.05);
    auto expected = picture(normal, layer(52), NO);
    assert([expected isEqual:picture(badOffset, ambiguous, YES)] && badOffset->startTime < .03);

    SeekProbe *miss = create();
    miss->missFirst = YES;
    assert([expected isEqual:picture(miss, layer(52), YES)]);
    assert(miss->seeks == 2 && miss->startTime < .03);
    assert([picture(normal, layer(53), NO) isEqual:picture(miss, layer(53), YES)]);
    assert(miss->seeks == 2);

    SeekProbe *nearest = create();
    NSDictionary *unanchored = @{@"time": @(origin + .027), @"step": @52};
    assert([picture(create(), unanchored, NO) isEqual:picture(nearest, unanchored, YES)]);
    assert(nearest->startTime < .03);
}

// A clock can tick once a picture. A read from a little before one begins with it, as FFmpeg's does, and not a whole
// picture early. So does one from its own time, which can be a hair under a whole tick.
static void exerciseCoarse(NSString *path) {
    SeekProbe *normal = [[SeekProbe alloc] initWithPath:path], *fast = [[SeekProbe alloc] initWithPath:path];
    for (int n = 1; n < 70; ++n) for (double early : { .25, 0. }) for (int step : { 0, 12 }) {
        NSDictionary *layer = @{@"time": @((n - early) / 30.), @"sourceStart": @0., @"seek": @YES, @"step": @(step)};
        NSData *expected = picture(normal, layer, NO);
        assert(fabs(normal.lastTime - (n + step) / 30.) < 1e-7);
        assert([expected isEqual:picture(fast, layer, YES)] && fabs(fast.lastTime - normal.lastTime) < 1e-7);
    }
}

int main(int argc, char **argv) {
    assert(argc == 4);
    @autoreleasepool { exercise(@(argv[1]), 0.); }
    @autoreleasepool { exercise(@(argv[2]), .001); }
    @autoreleasepool { exercisePair(@(argv[1]), @(argv[2])); }
    @autoreleasepool { exerciseCoarse(@(argv[3])); }
    puts("Indexed, sequential and concurrent reads returned matching NV12 pictures");
}
