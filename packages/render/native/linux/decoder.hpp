#pragma once
// NVIDIA's video decoder. We give it exactly the coded pictures we want and take each one out as soon
// as the recording's index says it is next, instead of waiting for the codec's reordering rules.

#include "cuda.hpp"
#include "../shared/reader.hpp"
#include <algorithm>
#include <climits>

namespace nvdec {

// Laid out as the driver expects. `long` has 8 bytes on every Linux this worker is built for.
static_assert(sizeof(long) == 8, "unexpected platform");
struct Area { short left, top, right, bottom; };
struct Settings {
    unsigned long width, height, surfaces;
    int codec, chroma;
    unsigned long flags, extraBits, intraOnly, maxWidth, maxHeight, unused1;
    Area display;
    int output, deinterlace;
    unsigned long targetWidth, targetHeight, outputSurfaces;
    void* lock;
    Area target;
    unsigned long histogram, unused2[4];
};
struct Picture {
    int widthInBlocks, heightInBlocks, index, field, bottomField, secondField;
    unsigned size;
    const uint8_t* data;
    unsigned slices;
    const unsigned* offsets;
    int reference, intra;
    unsigned unused[30], codec[1024];
};
struct Processing {
    int progressive, secondField, topFirst, unpaired;
    unsigned rawFlags, zero;
    unsigned long long rawInput;
    unsigned rawInputPitch, rawInputFormat;
    unsigned long long rawOutput;
    unsigned rawOutputPitch, unused1;
    cuda::Stream stream;
    unsigned unused2[46];
    unsigned long long* histogram;
    void* unused3[1];
};
struct Status {
    int code; // 1 is still decoding, 2 is done.
    unsigned unused1[31];
    void* unused2[8];
};
struct Format {
    int codec;
    unsigned rate, rateBase;
    uint8_t progressive, extraLuma, extraChroma, surfaces;
    unsigned width, height;
    int left, top, right, bottom, chroma;
    unsigned bitRate;
    int aspectX, aspectY;
    uint8_t signal[4];
    unsigned extraBytes;
};
struct Packet {
    unsigned long flags, size;
    const uint8_t* data;
    long long time;
};
struct Shown { int index, progressive, topFirst, repeat; long long time; };
struct Parsing {
    int codec;
    unsigned surfaces, clock, errors, delay, bits, unused1[4];
    void* user;
    int (*sequence)(void*, Format*);
    int (*decode)(void*, Picture*);
    int (*show)(void*, Shown*);
    void *operatingPoint, *messages, *unused2[5], *extra;
};

using Decoder = void*;
using Parser = void*;

struct Driver {
    int (*create)(Decoder*, Settings*);
    int (*destroy)(Decoder);
    int (*decode)(Decoder, Picture*);
    int (*status)(Decoder, int, Status*);
    int (*map)(Decoder, int, unsigned long long*, unsigned*, Processing*);
    int (*unmap)(Decoder, unsigned long long);
    int (*parserCreate)(Parser*, Parsing*);
    int (*parse)(Parser, Packet*);
    int (*parserDestroy)(Parser);

    Driver() {
        void* const library = dlopen("libnvcuvid.so.1", RTLD_NOW);
        require(library, "no NVIDIA video decoder");
        auto find = [&](auto& function, const char* name) {
            function = reinterpret_cast<std::remove_reference_t<decltype(function)>>(dlsym(library, name));
            require(function, "the NVIDIA driver is too old");
        };
        find(create, "cuvidCreateDecoder");
        find(destroy, "cuvidDestroyDecoder");
        find(decode, "cuvidDecodePicture");
        find(status, "cuvidGetDecodeStatus");
        find(map, "cuvidMapVideoFrame64");
        find(unmap, "cuvidUnmapVideoFrame64");
        find(parserCreate, "cuvidCreateVideoParser");
        find(parse, "cuvidParseVideoData");
        find(parserDestroy, "cuvidDestroyVideoParser");
    }
};
inline const Driver& driver() {
    static const Driver loaded;
    return loaded;
}

} // namespace nvdec

// A finished picture in the GPU's memory. It is not written over while the lease lasts.
struct Surface {
    std::shared_ptr<void> lease;
    cuda::Texture main = 0, chroma = 0; // Luma and color, or one picture with all of it and opacity.
    cuda::Pointer data = 0;             // Rows of luma, followed by the rows of color.
    size_t pitch = 0;
    uint32_t width = 0, height = 0;     // With the recording's padding.
    struct { uint32_t x = 0, y = 0, width = 0, height = 0; } seen; // The part of a graphic that is not clear.
    bool deep = false;                  // Ten bits a number, at the top of sixteen.
};

// What a reader needs, whichever way the pictures are made.
class PictureDecoder {
public:
    using Surface = ::Surface;
    virtual ~PictureDecoder() = default;
    virtual void feed(uint32_t picture, Buffer& packet, Hint hint) = 0;
    virtual std::optional<std::pair<uint32_t, Surface>> next() = 0;
    virtual void drain() = 0;
    virtual void restart() = 0;
};

class HardwareDecoder final : public PictureDecoder {
public:
    // `held` is how many finished pictures the reader and the compositor may keep at once.
    HardwareDecoder(Device& device, const Movie& movie, size_t held) : d(device), movie(movie), held(held) { d.enter(); }
    HardwareDecoder(const HardwareDecoder&) = delete;
    ~HardwareDecoder() override {
        waiting.clear();
        if (parser) api.parserDestroy(parser);
        gpu.streamWait(nullptr); // Pictures may still be being read.
        for (const auto& image : images) {
            gpu.textureDestroy(image.luma);
            gpu.textureDestroy(image.chroma);
        }
        for (const auto& guard : guards) if (guard.event) gpu.eventDestroy(guard.event);
        if (decoder) api.destroy(decoder);
    }

    void restart() override {
        waiting.clear();
        if (parser) api.parserDestroy(parser);
        parser = nullptr;
        nvdec::Parsing setup{};
        setup.codec = codec();
        setup.surfaces = 1; // Until the recording says how many it needs.
        setup.user = this;
        setup.sequence = [](void* self, nvdec::Format* format) { return static_cast<HardwareDecoder*>(self)->guarded([&](auto& me) { return me.open(*format); }); };
        setup.decode = [](void* self, nvdec::Picture* picture) { return static_cast<HardwareDecoder*>(self)->guarded([&](auto& me) { return me.decode(*picture); }); };
        setup.show = [](void*, nvdec::Shown*) { return 1; };
        checked(api.parserCreate(&parser, &setup), "read the recording's format");
        first = true;
        drained = false;
        settled = 0;
    }

    void feed(uint32_t picture, Buffer& packet, Hint hint) override {
        feeding = picture;
        shown = hint.shown;
        if (first) {
            start = movie.headers;
            start.insert(start.end(), packet.begin(), packet.end());
        }
        // Each packet is exactly one picture, so it is decoded now and not when the next one arrives.
        parse(first ? start : packet, 8);
        first = false;
        settled = hint.settled;
    }

    void drain() override { drained = true; }

    std::optional<std::pair<uint32_t, Surface>> next() override {
        const auto best = std::min_element(waiting.begin(), waiting.end(), [](const Waiting& a, const Waiting& b) { return a.picture < b.picture; });
        if (best == waiting.end() || (!drained && best->picture >= settled)) return {};
        if (!best->surface) {
            // With a single picture in the decoder, it idles while we get the next one ready.
            if (!drained && submitted - best->order < 3 && busy(best->index)) return {};
            best->surface = map(best->index);
        }
        auto result = std::make_pair(best->picture, std::move(*best->surface));
        waiting.erase(best);
        return result;
    }

private:
    struct Waiting {
        uint32_t picture;
        int index;                      // Where the decoder keeps it.
        uint64_t order;
        std::optional<Surface> surface; // Set early if the decoder wanted that place back.
    };
    struct Image { cuda::Pointer data; cuda::Texture luma, chroma; };
    struct Guard { cuda::Event event = nullptr; bool used = false; };
    // Outlives the decoder's own thread, because pictures are handed back from others.
    struct Leases {
        std::mutex mutex;
        std::condition_variable changed;
        size_t count = 0;
    };

    const cuda::Driver& gpu = cuda::driver();
    const nvdec::Driver& api = nvdec::driver();
    Device& d;
    const Movie& movie;
    const size_t held;
    nvdec::Decoder decoder = nullptr;
    nvdec::Parser parser = nullptr;
    uint32_t width = 0, height = 0;
    std::vector<Waiting> waiting;
    std::vector<Image> images;         // The driver returns the same few places again and again.
    std::vector<Guard> guards;         // When each of the decoder's own pictures was last read.
    const std::shared_ptr<Leases> leases = std::make_shared<Leases>();
    Buffer start;
    uint32_t feeding = 0, settled = 0; // Every picture before this one has been fed.
    uint64_t submitted = 0;
    bool shown = false, first = true, drained = false;
    std::exception_ptr failure;

    int codec() const { return movie.codec == Movie::Codec::Hevc ? 8 : 4; }

    // Nothing may be thrown through the driver.
    template <class Work> int guarded(Work work) {
        if (failure) return 0;
        try { return work(*this); } catch (...) { failure = std::current_exception(); }
        return 0;
    }

    void parse(const Buffer& data, unsigned long flags) {
        nvdec::Packet packet{flags, data.size(), data.data(), 0};
        const int status = api.parse(parser, &packet);
        if (failure) std::rethrow_exception(std::exchange(failure, nullptr));
        checked(status, "read a coded picture");
    }

    int open(const nvdec::Format& format) {
        const uint32_t extra = movie.depth - 8;
        require(format.chroma == 1 && format.extraLuma == extra && format.extraChroma == extra, "unsupported recording");
        // Everything is measured by the picture in the file's header. A recording that starts over in another size no longer has it.
        // Only what is shown is compared: the driver pads HEVC more than the header does.
        require(format.left == int(movie.cropX) && format.top == int(movie.cropY) && format.right - format.left == int(movie.width) &&
                format.bottom - format.top == int(movie.height), "the recording changes its size");
        if (decoder) {
            require(format.width == width && format.height == height && format.surfaces + 2u <= guards.size(), "the recording changes its size");
            return int(guards.size());
        }
        width = format.width;
        height = format.height;
        nvdec::Settings s{};
        s.width = s.maxWidth = s.targetWidth = width;
        s.height = s.maxHeight = s.targetHeight = height;
        s.codec = codec();
        s.chroma = 1;
        s.extraBits = extra;
        s.output = extra ? 1 : 0; // Sixteen bits a number, or eight.
        s.flags = 4; // The decoder's own hardware, never a GPU program.
        // A few more than the recording needs, so pictures can wait without holding up the decoder.
        s.surfaces = std::min(32u, std::max(1u, unsigned(format.surfaces)) + 4u);
        s.outputSurfaces = held;
        checked(api.create(&decoder, &s), "open the video decoder");
        guards.resize(s.surfaces);
        return int(s.surfaces);
    }

    int decode(nvdec::Picture& picture) {
        require(decoder && picture.index >= 0 && size_t(picture.index) < guards.size(), "read a coded picture");
        // The parser gives places back by the codec's rules. Take out what it is about to overwrite.
        for (auto& other : waiting) if (other.index == picture.index && !other.surface) other.surface = map(other.index);
        auto& guard = guards[size_t(picture.index)];
        if (guard.used && gpu.eventQuery(guard.event)) checked(gpu.eventWait(guard.event), "wait for a picture");
        guard.used = false;
        checked(api.decode(decoder, &picture), "decode a picture");
        ++submitted;
        if (shown && !picture.secondField) waiting.push_back({feeding, picture.index, submitted, {}});
        return 1;
    }

    bool busy(int index) {
        nvdec::Status status{};
        return !api.status(decoder, index, &status) && status.code == 1;
    }

    // Get one of the decoder's pictures ready for drawing. Waits until it is decoded.
    Surface map(int index) {
        {
            std::unique_lock<std::mutex> lock(leases->mutex);
            leases->changed.wait(lock, [this] { return leases->count < held; });
            ++leases->count;
        }
        nvdec::Processing how{};
        how.progressive = how.topFirst = 1;
        unsigned long long data = 0;
        unsigned pitch = 0;
        const int status = api.map(decoder, index, &data, &pitch, &how);
        if (status) {
            std::lock_guard<std::mutex> lock(leases->mutex);
            --leases->count;
        }
        checked(status, "take out a picture");
        Surface result;
        result.lease = std::shared_ptr<void>(nullptr, [leases = leases, unmap = api.unmap, decoder = decoder, data](void*) {
            unmap(decoder, data);
            {
                std::lock_guard<std::mutex> lock(leases->mutex);
                --leases->count;
            }
            leases->changed.notify_all();
        });
        nvdec::Status state{};
        require(api.status(decoder, index, &state) || state.code <= 2, "the recording is damaged");
        auto& guard = guards[size_t(index)];
        if (!guard.event) checked(gpu.eventCreate(&guard.event, 3), "GPU signal");
        checked(gpu.eventRecord(guard.event, nullptr), "GPU signal");
        guard.used = true;
        auto image = std::find_if(images.begin(), images.end(), [&](const Image& i) { return i.data == data; });
        if (image == images.end()) {
            const auto numbers = movie.depth > 8 ? Numbers::Deep : Numbers::Bytes;
            Image fresh{data, readable(data, pitch, 1, width, height, numbers), 0};
            images.push_back(fresh);
            image = images.end() - 1;
            image->chroma = readable(data + size_t(pitch) * height, pitch, 2, width / 2, height / 2, numbers);
        }
        result.main = image->luma;
        result.chroma = image->chroma;
        result.data = data;
        result.pitch = pitch;
        result.width = width;
        result.height = height;
        result.deep = movie.depth > 8;
        return result;
    }
};
