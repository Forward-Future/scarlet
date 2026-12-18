// Blurs or pixelates parts of a picture before anything else happens to it. FFmpeg's gblur runs an average along
// every row and column that keeps some of what came before, forwards and then back. That is followed exactly here,
// one thread for each line. The picture is copied into a buffer first: a recording's light and then its color, or all
// four numbers of an image or a graphic together. Sixteen bits a number keep a smooth blur smooth.
#import <Metal/Metal.h>
#include <vector>

static NSString *softShader = @R"METAL(
#include <metal_stdlib>
using namespace metal;
// One part of one plane.
struct Soft {
    float2 keep;    // How much of the average so far the next number leaves, along rows and along columns.
    uint2 size;     // The part, in the plane's own pixels.
    uint2 pitch;    // How many of them a row has, in the picture and in what is made of the part.
    uint2 blocks;   // How many across and down. None to blur.
    float amount;   // How much of the result to mix in.
    float corner;   // The part's corner radius, in the recording's pixels.
    float scale;    // How many of those a pixel of the plane is wide.
    uint passes;
};
kernel void copyRecording(texture2d<float, access::read> light [[texture(0)]], texture2d<float, access::read> color [[texture(1)]],
                          device ushort *lights [[buffer(0)]], device ushort2 *colors [[buffer(1)]], constant uint &pitch [[buffer(2)]],
                          uint2 at [[thread_position_in_grid]]) {
    for (uint y = 0; y < 2; ++y) for (uint x = 0; x < 2; ++x)
        lights[(at.y * 2 + y) * pitch + at.x * 2 + x] = ushort(light.read(at * 2 + uint2(x, y)).r * 65535.f + .5f);
    colors[at.y * pitch / 2 + at.x] = ushort2(color.read(at).rg * 65535.f + .5f);
}
// Clear pixels have no color of their own, so what they hide may not bleed into the others.
kernel void copyImage(texture2d<float, access::read> image [[texture(0)]], device ushort4 *picture [[buffer(0)]],
                      constant uint &pitch [[buffer(2)]], constant uint &straight [[buffer(3)]], uint2 at [[thread_position_in_grid]]) {
    float4 color = image.read(at);
    if (straight) color.rgb *= color.a;
    picture[at.y * pitch + at.x] = ushort4(color * 65535.f + .5f);
}

// Sixteen numbers at a time. A thread that waits for memory after each one takes twice as long.
template <typename N, typename T>
void sweep(const device N *from, device N *to, int step, int count, float kept, thread T &on) {
    T v[16];
    int i = 0;
    for (; i + 16 <= count; i += 16) {
        for (int j = 0; j < 16; ++j) v[j] = T(from[(i + j) * step]);
        for (int j = 0; j < 16; ++j) v[j] = on = mix(v[j], on, kept);
        for (int j = 0; j < 16; ++j) to[(i + j) * step] = N(v[j] + .5f);
    }
    for (; i < count; ++i) to[i * step] = N((on = mix(T(from[i * step]), on, kept)) + .5f);
}
template <typename N, typename T>
void settle(const device N *from, device N *to, int step, int count, float kept, uint passes) {
    T on = T(*from);
    device N *last = to + (count - 1) * step;
    for (uint pass = 0; pass < passes; ++pass) {
        sweep<N, T>(pass ? to : from, to, step, count, kept, on);
        sweep<N, T>(last, last, -step, count, kept, on);
    }
}
template <typename N, typename T>
kernel void rows(const device N *picture [[buffer(0)]], device N *made [[buffer(1)]], constant Soft &s [[buffer(2)]],
                 uint line [[thread_position_in_grid]]) {
    settle<N, T>(picture + line * s.pitch.x, made + line * s.pitch.y, 1, int(s.size.x), s.keep.x, s.passes);
}
template <typename N, typename T>
kernel void columns(device N *made [[buffer(1)]], constant Soft &s [[buffer(2)]], uint line [[thread_position_in_grid]]) {
    settle<N, T>(made + line, made + line, int(s.pitch.y), int(s.size.y), s.keep.y, s.passes);
}
// The average of everything in one block.
template <typename N, typename T>
kernel void blocks(const device N *picture [[buffer(0)]], device N *made [[buffer(1)]], constant Soft &s [[buffer(2)]],
                   uint2 id [[thread_position_in_grid]]) {
    const float2 size = float2(s.size) / float2(s.blocks), low = float2(id) * size, high = low + size;
    T total = 0;
    for (float y = floor(low.y); y < high.y; ++y) for (float x = floor(low.x); x < high.x; ++x) {
        const float2 share = max(min(float2(x, y) + 1, high) - max(float2(x, y), low), 0);
        total += T(picture[uint(y) * s.pitch.x + uint(x)]) * share.x * share.y;
    }
    made[id.y * s.pitch.y + id.x] = N(total / (size.x * size.y) + .5f);
}
float rounded(float2 q, float2 size, float radius) {
    const float2 d = abs(q) - size + radius;
    return length(max(d, 0.f)) + min(max(d.x, d.y), 0.f) - radius;
}
// What was made of the part, over what is there.
template <typename N, typename T>
kernel void over(device N *picture [[buffer(0)]], const device N *made [[buffer(1)]], constant Soft &s [[buffer(2)]],
                 uint2 at [[thread_position_in_grid]]) {
    const float2 center = float2(at) + .5f, middle = float2(s.size) * s.scale * .5f;
    uint2 from = at;
    if (s.blocks.x) from = min(uint2(max(center * float2(s.blocks) / float2(s.size) - .001f, 0.f)), s.blocks - 1); // Halfway belongs to the block before.
    const float share = s.amount * (s.corner > 0 ? saturate(.5f - rounded(center * s.scale - middle, middle, s.corner)) : 1);
    device N &to = picture[at.y * s.pitch.x + at.x];
    to = N(mix(T(to), T(made[from.y * s.pitch.y + from.x]), share) + .5f);
}
#define EACH(n, N, T) \
template [[host_name("rows" n)]] kernel void rows<N, T>(const device N *, device N *, constant Soft &, uint); \
template [[host_name("columns" n)]] kernel void columns<N, T>(device N *, constant Soft &, uint); \
template [[host_name("blocks" n)]] kernel void blocks<N, T>(const device N *, device N *, constant Soft &, uint2); \
template [[host_name("over" n)]] kernel void over<N, T>(device N *, const device N *, constant Soft &, uint2);
EACH("1", ushort, float)
EACH("2", ushort2, float2)
EACH("4", ushort4, float4)
)METAL";

class Softener {
    struct Soft { simd_float2 keep; simd_uint2 size, pitch, blocks; float amount, corner, scale; uint32_t passes; };
    // One plane of a part: how many numbers a pixel has, where it begins in both buffers, and what to do.
    struct Plane { NSUInteger numbers, from, made; Soft s; };
    struct Picture {
        id<MTLBuffer> numbers;
        id<MTLTexture> planes[2];
        NSUInteger stride, w, h;
        id source; // What it was made from. While this is held, nothing else can be in its place.
        NSArray *parts;
        NSUInteger shown;
    };
    id<MTLDevice> device;
    id<MTLLibrary> library;
    NSMutableDictionary<NSString *, id<MTLComputePipelineState>> *kernels = [NSMutableDictionary new];
    std::vector<Picture> pictures; // As many as one picture ever needed. The next one's work waits until this one's is drawn.
    id<MTLBuffer> made;

    id<MTLComputePipelineState> kernel(NSString *name) {
        if (id<MTLComputePipelineState> known = kernels[name]) return known;
        NSError *error = nil;
        id<MTLComputePipelineState> result = [device newComputePipelineStateWithFunction:[library newFunctionWithName:name] error:&error];
        require(result, error.localizedDescription ?: @"Cannot build blur");
        return kernels[name] = result;
    }
    id<MTLTexture> plane(id<MTLBuffer> numbers, MTLPixelFormat format, NSUInteger w, NSUInteger h, NSUInteger offset, NSUInteger stride) {
        auto desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:format width:w height:h mipmapped:NO];
        desc.storageMode = MTLStorageModePrivate;
        id<MTLTexture> result = [numbers newTextureWithDescriptor:desc offset:offset bytesPerRow:stride];
        require(result, @"Cannot allocate a blurred picture");
        return result;
    }
    Picture &room(NSUInteger w, NSUInteger h, bool recording, NSUInteger drawing) {
        auto fits = [&](const Picture &p) { return p.w == w && p.h == h && (p.planes[1] != p.planes[0]) == recording; };
        Picture *free = nullptr;
        for (auto &p : pictures) if (p.shown != drawing && (!free || fits(p))) free = &p;
        if (!free) free = &pictures.emplace_back();
        if (!free->numbers || !fits(*free)) {
            const auto format = recording ? MTLPixelFormatR16Unorm : MTLPixelFormatRGBA16Unorm;
            NSUInteger even = [device minimumLinearTextureAlignmentForPixelFormat:format];
            if (recording) even = MAX(even, [device minimumLinearTextureAlignmentForPixelFormat:MTLPixelFormatRG16Unorm]);
            const NSUInteger stride = (w * (recording ? 2 : 8) + even - 1) / even * even;
            *free = {};
            free->numbers = [device newBufferWithLength:stride * (recording ? h * 3 / 2 : h) options:MTLResourceStorageModePrivate];
            require(free->numbers, @"Cannot allocate a blurred picture");
            free->planes[0] = plane(free->numbers, format, w, h, 0, stride);
            free->planes[1] = recording ? plane(free->numbers, MTLPixelFormatRG16Unorm, w / 2, h / 2, stride * h, stride) : free->planes[0];
            free->stride = stride;
            free->w = w;
            free->h = h;
        }
        return *free;
    }
    // FFmpeg's own sum, for how much of the last average the next number leaves.
    static float kept(double sigma, double passes) {
        const double spread = sigma * sigma / (2 * passes);
        return spread > 1e-6 ? (1 + 2 * spread - sqrt(1 + 4 * spread)) / (2 * spread) : 0;
    }

public:
    explicit Softener(id<MTLDevice> device) : device(device) {
        NSError *error = nil;
        library = [device newLibraryWithSource:softShader options:nil error:&error];
        require(library, error.localizedDescription ?: @"Cannot compile blur shader");
    }

    // Puts a copy with its parts done in place of a picture's planes. A picture that was done the same way for another
    // layer, or for the picture before, is not done again. `straight` is a graphic whose colors were not multiplied by their alpha.
    void soften(NSArray<NSArray<NSNumber *> *> *parts, id source, id<MTLTexture> __strong *planes, bool straight, NSUInteger drawing,
                id<MTLCommandBuffer> commands) {
        for (auto &p : pictures) if (p.source == source && [p.parts isEqual:parts]) {
            p.shown = drawing;
            planes[0] = p.planes[0];
            planes[1] = p.planes[1];
            return;
        }
        const bool recording = planes[1] != planes[0];
        const NSUInteger w = planes[0].width, h = planes[0].height;
        require(parts.count <= 32, @"Too many blurred parts");
        require(!recording || (!(w % 2) && !(h % 2)), @"Cannot blur a recording with an odd size");
        auto &to = room(w, h, recording, drawing);
        to.source = nil;
        // Light and color are done side by side, one step after another.
        auto encoder = [commands computeCommandEncoderWithDispatchType:MTLDispatchTypeConcurrent];
        require(encoder, @"Cannot blur a picture");
        auto run = [&](id<MTLComputePipelineState> kernel, NSUInteger across, NSUInteger down) {
            [encoder setComputePipelineState:kernel];
            [encoder dispatchThreads:MTLSizeMake(across, down, 1) threadsPerThreadgroup:MTLSizeMake(kernel.threadExecutionWidth, 1, 1)];
        };
        auto next = [&] { [encoder memoryBarrierWithScope:MTLBarrierScopeBuffers]; };
        @try {
            [encoder setTexture:planes[0] atIndex:0];
            [encoder setTexture:planes[1] atIndex:1];
            [encoder setBuffer:to.numbers offset:0 atIndex:0];
            [encoder setBuffer:to.numbers offset:recording ? to.stride * h : 0 atIndex:1];
            const uint32_t pitch = (uint32_t)(to.stride / (recording ? 2 : 8)), multiply = straight;
            [encoder setBytes:&pitch length:sizeof(pitch) atIndex:2];
            [encoder setBytes:&multiply length:sizeof(multiply) atIndex:3];
            if (recording) run(kernel(@"copyRecording"), w / 2, h / 2);
            else run(kernel(@"copyImage"), w, h);
            for (NSArray<NSNumber *> *part in parts) {
                require(part.count == 11, @"Invalid blur");
                double v[11];
                for (int i = 0; i < 11; ++i) v[i] = part[i].doubleValue;
                for (int i = 0; i < 4; ++i) require(v[i] >= 0 && fmod(v[i], recording ? 2 : 1) == 0, @"Invalid blurred part");
                require(v[2] > 0 && v[3] > 0 && v[0] + v[2] <= w && v[1] + v[3] <= h && v[4] >= 0 && v[5] >= 0 && v[6] > 0 && v[6] <= 4 &&
                        v[8] >= 0 && v[8] <= 1 && v[9] >= 0 && (v[10] ? v[10] >= 2 : v[7] >= 1 && v[7] <= 4 && v[7] == floor(v[7])), @"Invalid blur");
                // A part that nothing of the sharp picture shines through is done where it is.
                const bool inPlace = v[8] == 1 && !v[9] && !v[10];
                Plane both[2];
                NSUInteger length = 0;
                for (int i = 0; i <= recording; ++i) {
                    auto &[numbers, from, start, s] = both[i];
                    const int half = 1 + i;
                    numbers = !recording ? 4 : half;
                    s = {};
                    s.size = {uint32_t(v[2] / half), uint32_t(v[3] / half)};
                    s.pitch.x = (uint32_t)(to.stride / (2 * numbers));
                    s.keep = {kept(v[4] * (i ? v[6] / 2 : 1), v[7]), kept(v[5] * (i ? v[6] / 2 : 1), v[7])};
                    s.amount = v[8];
                    s.corner = v[9];
                    s.scale = half;
                    s.passes = v[7];
                    if (v[10]) s.blocks = {uint32_t(MAX(2, v[2] / v[10]) + i) / half, uint32_t(MAX(2, v[3] / v[10]) + i) / half};
                    from = (i ? to.stride * h : 0) + (NSUInteger)(v[1] / half) * to.stride + (NSUInteger)(v[0] / half) * 2 * numbers;
                    start = inPlace ? from : length;
                    s.pitch.y = inPlace ? s.pitch.x : v[10] ? s.blocks.x : s.size.x;
                    length = (length + (NSUInteger)s.pitch.y * (v[10] ? s.blocks.y : s.size.y) * 2 * numbers + 7) / 8 * 8;
                }
                if (!inPlace && made.length < length) made = [device newBufferWithLength:length options:MTLResourceStorageModePrivate];
                require(inPlace || made, @"Cannot allocate a blurred part");
                auto each = [&](NSString *step) {
                    next();
                    for (int i = 0; i <= recording; ++i) {
                        auto [numbers, from, start, s] = both[i];
                        NSUInteger across = s.size.x, down = s.size.y;
                        if ([step isEqual:@"rows"]) { across = down; down = 1; }
                        else if ([step isEqual:@"blocks"]) { across = s.blocks.x; down = s.blocks.y; }
                        else if ([step isEqual:@"columns"]) {
                            down = 1;
                            if (numbers == 1) { numbers = 2; across /= 2; s.pitch.y /= 2; } // Two columns of light are as fast as one.
                        }
                        [encoder setBuffer:to.numbers offset:from atIndex:0];
                        [encoder setBuffer:inPlace ? to.numbers : made offset:start atIndex:1];
                        [encoder setBytes:&s length:sizeof(s) atIndex:2];
                        run(kernel([step stringByAppendingFormat:@"%lu", (unsigned long)numbers]), across, down);
                    }
                };
                if (v[10]) each(@"blocks");
                else { each(@"rows"); each(@"columns"); }
                if (!inPlace) each(@"over");
            }
        } @finally { [encoder endEncoding]; }
        to.source = source;
        to.parts = parts;
        to.shown = drawing;
        planes[0] = to.planes[0];
        planes[1] = to.planes[1];
    }
};
