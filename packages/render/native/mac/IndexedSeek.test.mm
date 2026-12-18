// Exercise the actual frame reader without launching the compositor or app.
#define main scarletFrameWorkerMain
#include "Frames.mm"
#undef main
#include <atomic>
#include <cassert>
#import <objc/runtime.h>

@interface SeekProbe : FrameSource {
@public
    NSInteger seeks;
    double startTime;
    BOOL missFirst;
}
- (double)lastTime;
@end

@implementation SeekProbe
- (void)readFrom:(CMTime)start {
    ++seeks;
    startTime = CMTimeGetSeconds(start);
    // Simulate a reader landing too late. Only the first seek is displaced.
    [super readFrom:missFirst && seeks == 1 ? CMTimeAdd(start, CMTimeMake(1, 4)) : start];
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
    [self openCaches];
    return self;
}
@end

// Count the files that the engine opens.
static NSMutableArray<NSString *> *opened;
static void countOpened(Class reader) {
    Method open = class_getInstanceMethod(reader, @selector(initWithPath:));
    auto original = (id (*)(id, SEL, NSString *))method_getImplementation(open);
    method_setImplementation(open, imp_implementationWithBlock(^(__unsafe_unretained id self, NSString *path) {
        [opened addObject:path.lastPathComponent];
        return original(self, @selector(initWithPath:), path);
    }));
}

// Count the engine's seeks, and those that the picture being drawn has to wait for.
static std::atomic<int> seeks, waits;
static void countSeeks() {
    Method seek = class_getInstanceMethod(FrameSource.class, @selector(readFrom:));
    auto original = (void (*)(id, SEL, CMTime))method_getImplementation(seek);
    method_setImplementation(seek, imp_implementationWithBlock(^(__unsafe_unretained id self, CMTime start) {
        seeks += [self class] == FrameSource.class;
        waits += NSThread.isMainThread && [self class] == FrameSource.class;
        original(self, @selector(readFrom:), start);
    }));
}

// A jump reads from the independent picture that its target needs, never from the group before that one,
// and shows what reading the file in order shows.
static void exerciseJumps(NSString *path, int count, int group, double (^at)(int)) {
    SeekProbe *ordered = [[SeekProbe alloc] initWithPath:path];
    for (int i = 0; i < count; ++i) @autoreleasepool {
        NSData *expected = picture(ordered, @{@"time": @(at(0)), @"seek": @YES, @"step": @(i)}, NO);
        assert(fabs(ordered.lastTime - at(i)) < 1e-6);
        for (NSNumber *anchored in @[@NO, @YES]) {
            SeekProbe *jump = [[SeekProbe alloc] initWithPath:path];
            NSDictionary *layer = @{@"time": @(fmax(0., at(i) - (anchored.boolValue ? .004 : 0.))), @"seek": anchored};
            assert([expected isEqual:picture(jump, layer, NO)]);
            assert(jump->seeks == 1 && fabs(jump.lastTime - at(i)) < 1e-6);
            assert(jump->startTime > at(i - i % group) - 1e-6);
        }
    }
    assert(ordered->seeks == 1);
}

// A page of pictures over a recording. None of them may close it, or each other, while they are on screen.
static void exerciseImages(NSString *movie, NSArray<NSString *> *images) {
    ReaderProbe *renderer = [[ReaderProbe alloc] initForReading];
    SeekProbe *alone = [[SeekProbe alloc] initWithPath:movie];
    [opened removeAllObjects];
    for (int i = 0; i < 6; ++i) {
        NSMutableSet *checked = [NSMutableSet new];
        NSDictionary *camera = @{@"path": movie, @"time": @.027, @"seek": @YES, @"step": @(i)};
        [renderer startPicture];
        NSData *actual = pictureBytes([renderer readLayer:camera checked:checked occurrence:0 indexedSeek:NO]);
        assert([actual isEqual:picture(alone, camera, NO)]);
        // The same picture twice needs one copy.
        for (NSString *image in [images arrayByAddingObject:images[0]])
            assert(([renderer readLayer:@{@"path": image, @"time": @0} checked:checked occurrence:image == images[0] indexedSeek:NO]));
    }
    assert(opened.count == images.count + 1);
    // Old pictures make room for new ones, but the picture being drawn keeps all of its own.
    renderer.stillLimit = 3 * 64 * 64 * 4;
    [renderer startPicture];
    for (NSString *image in images) [renderer readLayer:@{@"path": image, @"time": @0} checked:[NSMutableSet new] occurrence:0 indexedSeek:NO];
    assert(renderer.stillBytes == images.count * 64 * 64 * 4);
    [renderer startPicture];
    [renderer readLayer:@{@"path": movie, @"time": @.027} checked:[NSMutableSet new] occurrence:0 indexedSeek:NO];
    assert(opened.count == images.count + 1);
    [[NSFileManager defaultManager] setAttributes:@{NSFileModificationDate: [NSDate dateWithTimeIntervalSince1970:1]} ofItemAtPath:images[0] error:nil];
    [renderer readLayer:@{@"path": images[0], @"time": @0} checked:[NSMutableSet new] occurrence:0 indexedSeek:NO];
    assert(opened.count == images.count + 2 && renderer.stillBytes <= renderer.stillLimit);
}

// A wall of recordings. All of them stay open while they are on screen, and most of them close after it.
static void exerciseWall(NSArray<NSString *> *movies) {
    ReaderProbe *renderer = [[ReaderProbe alloc] initForReading];
    [opened removeAllObjects];
    for (int i = 0; i < 5; ++i) {
        NSMutableSet *checked = [NSMutableSet new];
        [renderer startPicture];
        for (NSString *movie in i < 3 ? movies : @[movies[4]])
            [renderer readLayer:@{@"path": movie, @"time": @.027, @"seek": @YES, @"step": @(i)} checked:checked occurrence:0 indexedSeek:NO];
        assert([[renderer valueForKey:@"sources"] count] == (i < 4 ? movies.count : 6));
    }
    assert(opened.count == movies.count);
}

// Clips are read ahead of their turn. They show what reading them one after the other shows, the clips of one picture
// start together, and no cut waits for a seek.
static void exerciseAhead(NSString *a, NSString *b) {
    ReaderProbe *renderer = [[ReaderProbe alloc] initForReading];
    NSMutableDictionary<NSString *, SeekProbe *> *alone = [NSMutableDictionary new];
    auto clip = [&](NSString *file, int first, int step) {
        const double origin = file == b ? .001 : 0.;
        return @{@"path": file, @"time": @(origin + round(first * 1001. / 30.) / 1000. - .004), @"sourceStart": @(origin), @"seek": @YES, @"step": @(step)};
    };
    auto play = [&](NSArray<NSArray *> *frames, BOOL indexed) {
        NSMutableSet *checked = [NSMutableSet new];
        waits = 0;
        [renderer startRequest];
        for (NSUInteger i = 0; i < frames.count; ++i) @autoreleasepool {
            [renderer startPicture];
            [renderer readAhead:frames from:i to:i + 30 checked:checked indexedSeek:indexed];
            NSCountedSet *seen = [NSCountedSet new];
            for (NSDictionary *layer in frames[i]) {
                NSString *key = [NSString stringWithFormat:@"%lu:%@", (unsigned long)[seen countForObject:layer[@"path"]], layer[@"path"]];
                SeekProbe *ordinary = alone[key] ?: [[SeekProbe alloc] initWithPath:layer[@"path"]];
                alone[key] = ordinary;
                NSData *actual = pictureBytes([renderer readLayer:layer checked:checked occurrence:[seen countForObject:layer[@"path"]] indexedSeek:indexed]);
                assert([actual isEqual:picture(ordinary, layer, NO)]);
                [seen addObject:layer[@"path"]];
            }
        }
        assert(!waits);
    };
    // A cut that takes nothing out, or a few pictures, reads on. So does the next request. Each other one seeks once.
    NSMutableArray *near = [NSMutableArray new];
    for (int i = 0; i < 30; ++i) [near addObject:@[i < 10 ? clip(a, 5, i) : i < 20 ? clip(a, 15, i - 10) : clip(a, 30, i - 20)]];
    play(near, NO);
    assert(seeks == 1);
    play(@[@[clip(a, 40, 0)], @[clip(a, 41, 0)], @[clip(a, 60, 0)], @[clip(a, 10, 0)]], NO);
    assert(seeks == 3);
    // The same for clips that name the time of each picture. A slower one shows some of its pictures more than once.
    auto timed = [&](NSString *file, int i) { return @{@"path": file, @"time": @((file == b ? .001 : 0.) + round(i * 1001. / 30.) / 1000.), @"sourceIn": @0, @"sourceOut": @2.8}; };
    [near removeAllObjects];
    for (int i = 0; i < 40; ++i) [near addObject:@[i < 12 ? timed(a, 14 + i) : i < 30 ? timed(a, 50 + i / 3) : timed(a, 5), timed(b, 30 + i / 2)]];
    seeks = 0;
    play(near, NO);
    assert(seeks == 3); // The first clip goes on where the last request ended.
    for (BOOL indexed : { NO, YES }) {
        NSMutableArray *frames = [NSMutableArray new];
        // Two recordings that cut at different times, forwards and backwards, and one of them alone in between.
        for (int i = 0; i < 90; ++i) {
            NSDictionary *left = i < 14 ? clip(a, 5, i) : i < 40 ? clip(a, 50, i - 14) : clip(a, 20, i - 40);
            NSDictionary *right = i < 30 ? clip(b, 40, i) : clip(b, 2, i - 30);
            [frames addObject:i >= 60 && i < 66 ? @[left] : @[left, right]];
        }
        play(frames, indexed);
        // The next request goes on where the last one ended. Then one recording shows twice, with a cut in each.
        [frames removeAllObjects];
        for (int i = 0; i < 40; ++i) [frames addObject:@[clip(a, 70, i % 10), i < 25 ? clip(a, 3, i) : clip(a, 44, i - 25)]];
        play(frames, indexed);
    }
    // A clip that cannot be read fails in its own turn. The others are not disturbed, and both can be used again.
    NSMutableArray *frames = [NSMutableArray new];
    for (int i = 0; i < 6; ++i) [frames addObject:@[clip(b, 9, i)]];
    NSArray *bad = @[clip(b, 9, 6), clip(a, 30, -1)];
    NSMutableSet *checked = [NSMutableSet new];
    [frames addObject:bad];
    [renderer startRequest];
    for (NSUInteger i = 0; i < 7; ++i) {
        [renderer startPicture];
        [renderer readAhead:frames from:i to:i + 30 checked:checked indexedSeek:NO];
        [renderer readLayer:frames[i][0] checked:checked occurrence:0 indexedSeek:NO];
    }
    @try {
        [renderer readLayer:bad[1] checked:checked occurrence:0 indexedSeek:NO];
        assert(false);
    } @catch (NSException *error) {
        assert([error.name isEqual:@"FrameError"] && [error.reason isEqual:@"Invalid sample step"]);
    }
    play(@[@[clip(a, 53, 0), clip(b, 13, 0)]], NO);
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
    assert(argc > 5);
    opened = [NSMutableArray new];
    countOpened(FrameSource.class);
    countOpened(Still.class);
    countSeeks();
    @autoreleasepool { exercise(@(argv[1]), 0.); }
    @autoreleasepool { exercise(@(argv[2]), .001); }
    @autoreleasepool { exerciseAhead(@(argv[1]), @(argv[2])); }
    @autoreleasepool { exerciseCoarse(@(argv[4])); }
    @autoreleasepool { exerciseJumps(@(argv[1]), 84, 12, ^(int i) { return round(i * 1001. / 30.) / 1000.; }); }
    @autoreleasepool { exerciseJumps(@(argv[2]), 84, 12, ^(int i) { return .001 + round(i * 1001. / 30.) / 1000.; }); }
    @autoreleasepool { exerciseJumps(@(argv[3]), 84, 12, ^(int i) { return i / 30.; }); }
    @autoreleasepool {
        NSMutableArray *images = [NSMutableArray new];
        for (int i = 5; i < argc; ++i) [images addObject:@(argv[i])];
        exerciseImages(@(argv[1]), images);
        NSMutableArray *movies = [NSMutableArray new];
        for (int i = 0; i < 9; ++i) {
            [movies addObject:[@(argv[1]) stringByAppendingFormat:@"-%d.mp4", i]];
            assert(!clonefile(argv[1], [movies[i] fileSystemRepresentation], 0));
        }
        exerciseWall(movies);
    }
    puts("Indexed, sequential and concurrent reads returned matching NV12 pictures");
}
