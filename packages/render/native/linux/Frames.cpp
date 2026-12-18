// Headless resident renderer. Reads one JSON request per line. The only bytes on stdout are
// little-endian lengths, each followed by a picture: packed top-down BGRA, NV12, a JPEG, or one
// H.264 access unit. A zero length ends a request that failed.
#include "compositor.hpp"
#include "jpeg.hpp"
#include "../shared/nvenc.hpp"
#include <cerrno>
#include <cstdio>
#include <iostream>
#include <malloc.h>
#include <unistd.h>

static void write(const void* data, size_t size) {
    for (auto* bytes = static_cast<const char*>(data); size;) {
        const ssize_t written = ::write(STDOUT_FILENO, bytes, size);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) _exit(1); // Nobody is left to report to when the reader has gone.
        bytes += written;
        size -= size_t(written);
    }
}

// Pictures on their way back from the GPU. A few are in flight, so drawing never waits for the
// pipe or a JPEG, and writing never waits for the GPU to finish one picture.
class Readback {
public:
    Readback(Device& device, const Request& request)
        : d(device), request(request), jpeg(request.width, request.height, request.check ? .65f : .93f), squeeze(d.kernel("squeeze")) {
        const size_t w = request.width, h = request.height;
        const bool packs = request.output == Request::Output::Jpeg;
        bytes = packs ? jpeg.blocks() * (64 * sizeof(int16_t) + 8) : request.output == Request::Output::Nv12 ? w * h * 3 / 2 : w * h * 4;
        if (packs) {
            blocks = Rows(bytes, 1);
            steps = Rows(sizeof(jpeg.steps), 1);
            cuda::Copy copy;
            copy.fromKind = 1;
            copy.fromHost = jpeg.steps;
            copy.to = steps.data;
            copy.fromPitch = copy.toPitch = copy.width = sizeof(jpeg.steps);
            copy.height = 1;
            checked(api.copy(&copy), "JPEG settings");
        }
        slots.resize(std::min(request.size(), 4u));
        for (auto& slot : slots) {
            slot.target = Target(request.width, request.height, request.output != Request::Output::Nv12);
            slot.memory = Shared(lead + bytes);
            checked(api.eventCreate(&slot.done, 3), "GPU signal");
        }
        // Pictures leave in order. Only JPEGs take long enough to make several at once.
        const size_t threads = packs ? std::min<size_t>(slots.size(), 3) : 1;
        for (size_t i = 0; i < threads; ++i) writers.emplace_back([this] { run(); });
    }
    Readback(const Readback&) = delete;
    ~Readback() {
        {
            std::lock_guard<std::mutex> lock(mutex);
            closing = true;
        }
        changed.notify_all();
        for (auto& writer : writers) writer.join();
        api.streamWait(nullptr);
        for (auto& slot : slots) if (slot.done) api.eventDestroy(slot.done);
    }

    void render(Compositor& compositor, Library<Media>& library) {
        for (uint32_t i = 0; i < request.size(); ++i) {
            const auto& slot = slots[i % slots.size()];
            wait([&] { return written + slots.size() > i; });
            library.advance(i);
            compositor.draw(slot.target, request, i, library);
            bring(slot);
            checked(api.eventRecord(slot.done, nullptr), "GPU signal");
            {
                std::lock_guard<std::mutex> lock(mutex);
                drawn = i + 1;
            }
            changed.notify_all();
        }
        wait([&] { return written == request.size(); });
    }

private:
    // The length goes right before the picture, so both leave in one write.
    static constexpr size_t lead = 64;
    struct Slot {
        Target target;
        Shared memory;
        cuda::Event done = nullptr;
    };
    const cuda::Driver& api = cuda::driver();
    Device& d;
    const Request& request;
    const Jpeg jpeg;
    const cuda::Function squeeze;
    size_t bytes = 0;
    Rows blocks, steps;
    std::vector<Slot> slots;
    std::mutex mutex;
    std::condition_variable changed;
    uint32_t drawn = 0, taken = 0, written = 0;
    bool closing = false;
    std::exception_ptr failure;
    std::vector<std::thread> writers;

    template <class Ready> void wait(Ready ready) {
        std::unique_lock<std::mutex> lock(mutex);
        changed.wait(lock, [&] { return failure || ready(); });
        if (failure) std::rethrow_exception(failure);
    }

    // Ask the GPU for the picture without row padding, or for the blocks of a JPEG.
    void bring(const Slot& slot) {
        cuda::Copy copy;
        copy.toKind = 1;
        copy.toHost = slot.memory.data + lead;
        if (request.output == Request::Output::Jpeg) {
            Canvas canvas{reinterpret_cast<unsigned char*>(slot.target.rows.data), int(slot.target.rows.pitch), int(request.width), int(request.height)};
            Region region{0, 0, int(jpeg.columns) * 6, int(jpeg.rows)};
            cuda::Pointer used = blocks.data + jpeg.blocks() * 64 * sizeof(int16_t);
            void* values[]{&canvas, &region, &steps.data, &blocks.data, &used};
            checked(api.launch(squeeze, (jpeg.columns * 6 + 31) / 32, (jpeg.rows + 3) / 4, 1, 32, 4, 1, 0, nullptr, values, nullptr), "prepare a JPEG");
            copy.from = blocks.data;
            copy.fromPitch = copy.toPitch = copy.width = bytes;
            copy.height = 1;
        } else {
            copy.from = slot.target.rows.data;
            copy.fromPitch = slot.target.rows.pitch;
            copy.toPitch = copy.width = slot.target.rgb ? size_t(request.width) * 4 : request.width;
            copy.height = slot.target.rgb ? request.height : request.height * 3 / 2;
        }
        checked(api.copyLater(&copy, nullptr), "read a picture");
    }

    void run() {
        std::vector<uint8_t> packed;
        std::unique_lock<std::mutex> lock(mutex);
        for (;;) {
            changed.wait(lock, [this] { return closing || failure || taken < drawn; });
            if (closing || failure) break;
            const uint32_t i = taken++;
            const Slot& slot = slots[i % slots.size()];
            lock.unlock();
            std::exception_ptr error;
            const uint8_t* out = nullptr;
            size_t size = bytes;
            try {
                d.enter();
                checked(api.eventWait(slot.done), "draw a picture");
                uint8_t* const picture = slot.memory.data + lead;
                if (request.output == Request::Output::Jpeg) {
                    packed.resize(4);
                    jpeg.write(reinterpret_cast<const int16_t*>(picture),
                               reinterpret_cast<const uint64_t*>(picture + jpeg.blocks() * 64 * sizeof(int16_t)), packed);
                    size = packed.size() - 4;
                    out = packed.data();
                } else out = picture - 4;
                const uint32_t length = uint32_t(size);
                std::memcpy(const_cast<uint8_t*>(out), &length, 4);
            } catch (...) { error = std::current_exception(); }
            lock.lock();
            changed.wait(lock, [&] { return closing || failure || written == i; });
            if (closing || failure) break;
            if (error) {
                failure = error;
                break;
            }
            // Only the thread whose turn it is gets here, so nobody else writes meanwhile.
            lock.unlock();
            write(out, 4 + size);
            lock.lock();
            ++written;
            changed.notify_all();
        }
        changed.notify_all();
    }
};

// The encoder and the pictures that are drawn for it.
class Encoder {
public:
    Encoder(Device& device, uint32_t width, uint32_t height, const EncodeSettings& settings)
        : entered(enter(device)), session(device.context, NV_ENC_DEVICE_TYPE_CUDA) {
        session.configure(width, height, settings);
        for (uint32_t i = 0; i < session.delay() + 5; ++i) {
            targets.emplace_back(width, height, false);
            session.addInput(reinterpret_cast<void*>(targets.back().rows.data), uint32_t(targets.back().rows.pitch));
        }
    }
    void begin(Nvenc::Send send) { session.begin(std::move(send)); }
    const Target& acquire() { return targets[slot = session.acquire()]; }     // The next picture to draw on.
    void encode(uint32_t picture, bool independent) { session.encode(slot, picture, independent); }
    void finish() { session.finish(); }
    bool restart() { return session.restart(); }

private:
    static bool enter(Device& device) { device.enter(); return true; }
    const bool entered;
    std::vector<Target> targets;
    Nvenc session; // Last, so it lets go of the pictures before they are released.
    size_t slot = 0;
};

// Draws a movie into an encoder and sends the packets on. Opening an encoder takes longer than
// drawing dozens of pictures, so one is always kept ready for the next request of the same kind.
class MovieWriter {
public:
    MovieWriter(Device& device, const Request& request)
        : d(device), width(request.width), height(request.height), settings(request.encode) { open({}); }

    bool fits(const Request& r) const {
        const auto& e = r.encode;
        return width == r.width && height == r.height && settings.scale == e.scale && settings.ticks == e.ticks &&
               settings.interval == e.interval && settings.preset == e.preset && settings.lowLatency == e.lowLatency &&
               settings.reorder == e.reorder && settings.quality == e.quality;
    }

    void render(Compositor& compositor, Library<Media>& library, const Request& request) {
        auto encoder = next.get();
        // Pictures that leave out of order carry the number of the one they show.
        const uint32_t extra = settings.reorder ? 4 : 0;
        const uint64_t largest = 4ull * width * height + 65536;
        encoder->begin([this, extra, largest](uint32_t picture, const void* data, uint32_t size) {
            require(size > 4 && size <= largest, "unexpected packet size");
            const uint32_t length = size + extra;
            packet.resize(size_t(4) + length);
            std::memcpy(packet.data(), &length, 4);
            std::memcpy(packet.data() + 4, &picture, extra);
            std::memcpy(packet.data() + 4 + extra, data, size);
            write(packet.data(), packet.size());
        });
        auto cut = request.encode.boundaries.begin();
        for (uint32_t i = 0; i < request.size(); ++i) {
            library.advance(i);
            compositor.draw(encoder->acquire(), request, i, library);
            const bool boundary = cut != request.encode.boundaries.end() && *cut == i;
            if (boundary) ++cut;
            encoder->encode(i, !i || boundary);
        }
        encoder->finish();
        constexpr uint32_t done = 0xffffffff;
        write(&done, 4);
        // What came before must never show in the next movie. Where only a new encoder can promise
        // that, open it now, while nobody is waiting.
        if (!encoder->restart()) return open(std::move(encoder));
        std::promise<std::unique_ptr<Encoder>> same;
        same.set_value(std::move(encoder));
        next = same.get_future();
    }

private:
    Device& d;
    const uint32_t width, height;
    const EncodeSettings settings;
    std::vector<uint8_t> packet;
    std::future<std::unique_ptr<Encoder>> next;

    void open(std::unique_ptr<Encoder> last) {
        next = std::async(std::launch::async, [this, last = std::move(last)]() mutable {
            d.enter();
            last.reset(); // First, because drivers limit how many can be open.
            return std::make_unique<Encoder>(d, width, height, settings);
        });
    }
};

struct Renderer {
    Media media;
    std::optional<Library<Media>> library{std::in_place, media};
    std::unique_ptr<Compositor> compositor;
    std::unique_ptr<MovieWriter> movie;

    // Keep only the GPU open.
    void rest() {
        media.device().enter();
        movie.reset();
        compositor.reset();
        library.emplace(media);
        malloc_trim(0);
    }

    void render(const Request& request) {
        const bool encodes = request.output == Request::Output::Avc;
        require(!encodes || !request.encode.driver, "unsupported encoder");
        library->plan(request);
        library->advance(0); // Recordings open on their own threads while the rest starts here.
        Device& device = media.device();
        device.enter();
        if (encodes && (!movie || !movie->fits(request))) {
            movie.reset();
            movie = std::make_unique<MovieWriter>(device, request);
        }
        if (!compositor) compositor = std::make_unique<Compositor>(device);
        compositor->prepare(request);
        if (encodes) return movie->render(*compositor, *library, request);
        Readback(device, request).render(*compositor, *library);
        movie.reset(); // This worker draws stills now, and drivers limit how many encoders can be open.
    }
};

int main() {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    auto renderer = std::make_unique<Renderer>();
    constexpr uint32_t nothing = 0;
    std::string line;
    while (std::getline(std::cin, line)) {
        try {
            if (line == "{}") { // Asked for nothing, it rests. The answer is that of a refusal.
                if (renderer) renderer->rest();
                std::fputs("Scarlet frames: resting\n", stderr);
                write(&nothing, 4);
                continue;
            }
            const Request request(line);
            if (!renderer) renderer = std::make_unique<Renderer>();
            renderer->render(request);
        } catch (const std::exception& error) {
            std::fprintf(stderr, "Scarlet frames: %s\n", error.what());
            renderer.reset(); // Also recovers from a GPU that was reset or removed.
            write(&nothing, 4);
        }
    }
    renderer.reset();
    return 0;
}
