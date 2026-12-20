// Headless resident renderer. Reads one JSON request per line. The only bytes on stdout are
// little-endian lengths, each followed by a picture: packed top-down BGRA, NV12, a JPEG, or one
// H.264 access unit. A zero length ends a request that failed.
#include "encoder.hpp"
#include <d3d11_4.h>
#include <roapi.h>
#include <timeapi.h>
#include <iostream>

static void write(const void* data, size_t size) {
    static const HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    for (auto* bytes = static_cast<const BYTE*>(data); size;) {
        DWORD written = 0;
        // Nobody is left to report to when the reader has gone.
        if (!WriteFile(out, bytes, DWORD(std::min<size_t>(size, 1u << 30)), &written, nullptr) || !written) ExitProcess(1);
        bytes += written;
        size -= written;
    }
}

static std::vector<BYTE> jpeg(IWICImagingFactory* images, const D3D11_MAPPED_SUBRESOURCE& frame, UINT width, UINT height, float level) {
    ComPtr<IStream> stream;
    checked(CreateStreamOnHGlobal(nullptr, TRUE, &stream), "JPEG output");
    ComPtr<IWICBitmapEncoder> encoder;
    checked(images->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder), "JPEG encoder");
    checked(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache), "JPEG encoder");
    ComPtr<IWICBitmapFrameEncode> output;
    ComPtr<IPropertyBag2> properties;
    checked(encoder->CreateNewFrame(&output, &properties), "JPEG encoder");
    PROPBAG2 option{};
    wchar_t name[] = L"ImageQuality";
    option.pstrName = name;
    VARIANT quality{};
    quality.vt = VT_R4;
    quality.fltVal = level;
    checked(properties->Write(1, &option, &quality), "JPEG quality");
    checked(output->Initialize(properties.Get()), "JPEG quality");
    checked(output->SetSize(width, height), "JPEG size");
    WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
    checked(output->SetPixelFormat(&format), "JPEG format");
    ComPtr<IWICBitmap> bitmap;
    checked(images->CreateBitmapFromMemory(width, height, GUID_WICPixelFormat32bppBGR, frame.RowPitch, frame.RowPitch * height,
                                           static_cast<BYTE*>(frame.pData), &bitmap), "JPEG input");
    ComPtr<IWICBitmapSource> converted;
    checked(WICConvertBitmapSource(format, bitmap.Get(), &converted), "JPEG input");
    checked(output->WriteSource(converted.Get(), nullptr), "encode JPEG");
    checked(output->Commit(), "encode JPEG");
    checked(encoder->Commit(), "encode JPEG");
    STATSTG info{};
    checked(stream->Stat(&info, STATFLAG_NONAME), "JPEG size");
    require(info.cbSize.HighPart == 0 && info.cbSize.LowPart > 0, "empty JPEG");
    std::vector<BYTE> result(info.cbSize.LowPart);
    checked(stream->Seek({}, STREAM_SEEK_SET, nullptr), "JPEG output");
    ULONG read = 0;
    checked(stream->Read(result.data(), ULONG(result.size()), &read), "JPEG output");
    require(read == result.size(), "JPEG output");
    return result;
}

// Pictures on their way back from the GPU. A few are in flight, so drawing never waits for the
// pipe or a JPEG, and writing never waits for the GPU to finish one picture.
class Readback {
public:
    Readback(Device& device, IWICImagingFactory* images, const Request& request)
        : d(device), images(images), request(request), video(request.output == Request::Output::Nv12) {
        // Newer systems can wait for the GPU without holding the lock that drawing needs.
        ComPtr<ID3D11Device5> five;
        if (SUCCEEDED(d.gpu.As(&five)) && SUCCEEDED(d.context.As(&signals)) &&
            FAILED(five->CreateFence(0, D3D11_FENCE_FLAG_NONE, IID_PPV_ARGS(&fence)))) fence.Reset();
        slots.resize(std::min(request.size(), 4u));
        for (auto& slot : slots) {
            const UINT w = request.width, h = request.height;
            slot.target = video ? Target::planes(d, w, h) : Target::color(d, w, h);
            slot.first = d.texture(w, h, video ? DXGI_FORMAT_R8_UNORM : DXGI_FORMAT_B8G8R8A8_UNORM, 0);
            if (video) slot.second = d.texture(w / 2, h / 2, DXGI_FORMAT_R8G8_UNORM, 0);
        }
        // Pictures leave in order. Only JPEGs take long enough to make several at once.
        const size_t threads = request.output == Request::Output::Jpeg ? std::min<size_t>(slots.size(), 3) : 1;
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
    }

    void render(Compositor& compositor, Library<Media>& library) {
        for (uint32_t i = 0; i < request.size(); ++i) {
            const auto& slot = slots[i % slots.size()];
            wait([&] { return written + slots.size() > i; });
            library.advance(i);
            compositor.draw(slot.target, request, i, library);
            d.context->CopyResource(slot.first.Get(), slot.target.first.Get());
            if (video) d.context->CopyResource(slot.second.Get(), slot.target.second.Get());
            if (fence) checked(signals->Signal(fence.Get(), i + 1), "GPU signal");
            d.context->Flush();
            {
                std::lock_guard<std::mutex> lock(mutex);
                drawn = i + 1;
            }
            changed.notify_all();
        }
        wait([&] { return written == request.size(); });
    }

private:
    struct Slot {
        Target target;
        ComPtr<ID3D11Texture2D> first, second;
    };
    Device& d;
    IWICImagingFactory* const images;
    const Request& request;
    const bool video;
    ComPtr<ID3D11DeviceContext4> signals;
    ComPtr<ID3D11Fence> fence;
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

    void run() {
        const HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        std::vector<BYTE> packed;
        std::unique_lock<std::mutex> lock(mutex);
        for (;;) {
            changed.wait(lock, [this] { return closing || failure || taken < drawn; });
            if (closing || failure) break;
            const uint32_t i = taken++;
            lock.unlock();
            std::exception_ptr error;
            try {
                if (fence && event && SUCCEEDED(fence->SetEventOnCompletion(i + 1, event))) WaitForSingleObject(event, INFINITE);
                gather(slots[i % slots.size()], packed);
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
            write(packed.data(), packed.size());
            lock.lock();
            ++written;
            changed.notify_all();
        }
        changed.notify_all();
        if (event) CloseHandle(event);
    }

    template <class Use> void map(ID3D11Texture2D* texture, Use use) {
        D3D11_MAPPED_SUBRESOURCE rows{};
        checked(d.context->Map(texture, 0, D3D11_MAP_READ, 0, &rows), "read a picture");
        try { use(rows); } catch (...) { d.context->Unmap(texture, 0); throw; }
        d.context->Unmap(texture, 0);
    }

    // The length and the picture without row padding, ready for a single write.
    void gather(const Slot& slot, std::vector<BYTE>& out) {
        const UINT w = request.width, h = request.height;
        auto start = [&](size_t bytes) {
            const uint32_t size = uint32_t(bytes);
            out.resize(4 + bytes);
            std::memcpy(out.data(), &size, 4);
            return out.data() + 4;
        };
        if (request.output == Request::Output::Jpeg) {
            map(slot.first.Get(), [&](const D3D11_MAPPED_SUBRESOURCE& rows) {
                const auto bytes = jpeg(images, rows, w, h, request.check ? .65f : .93f);
                std::memcpy(start(bytes.size()), bytes.data(), bytes.size());
            });
            return;
        }
        const size_t stride = video ? w : size_t(w) * 4;
        BYTE* to = start(video ? stride * h * 3 / 2 : stride * h);
        auto copy = [&](ID3D11Texture2D* texture, UINT count) {
            map(texture, [&](const D3D11_MAPPED_SUBRESOURCE& rows) {
                const auto* from = static_cast<const BYTE*>(rows.pData);
                if (rows.RowPitch == stride) std::memcpy(to, from, stride * count);
                else for (UINT y = 0; y < count; ++y) std::memcpy(to + y * stride, from + size_t(y) * rows.RowPitch, stride);
            });
            to += stride * count;
        };
        copy(slot.first.Get(), h);
        if (video) copy(slot.second.Get(), h / 2);
    }
};

// Draws a movie into an encoder and sends the packets on. Opening an encoder takes longer than
// drawing dozens of pictures, so one is always kept ready for the next request of the same kind.
class MovieWriter {
public:
    MovieWriter(Device& device, const Request& request)
        : d(device), width(request.width), height(request.height), settings(request.encode) { open({}); }

    bool fits(const Request& r) const {
        const auto& e = r.encode;
        return width == r.width && height == r.height && settings.driver == e.driver && settings.maker == e.maker &&
               settings.scale == e.scale && settings.ticks == e.ticks && settings.interval == e.interval &&
               settings.preset == e.preset && settings.lowLatency == e.lowLatency && settings.reorder == e.reorder &&
               settings.quality == e.quality;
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
    std::vector<BYTE> packet;
    std::future<std::unique_ptr<Encoder>> next;

    void open(std::unique_ptr<Encoder> last) {
        next = std::async(std::launch::async, [this, last = std::move(last)]() mutable -> std::unique_ptr<Encoder> {
            last.reset(); // First, because drivers limit how many can be open.
            if (settings.driver) return std::make_unique<DriverEncoder>(d, width, height, settings);
            return std::make_unique<NvidiaEncoder>(d, width, height, settings);
        });
    }
};

struct Renderer {
    Media media;
    std::optional<Library<Media>> library{std::in_place, media};
    std::unique_ptr<Compositor> compositor;
    std::unique_ptr<MovieWriter> movie;

    explicit Renderer(UINT maker = 0) : media(maker) {}

    // Keep only the GPU open.
    void rest() {
        movie.reset();
        compositor.reset();
        library.emplace(media);
        media.rest();
    }

    // False if the request needs another of this computer's GPUs.
    bool render(const Request& request) {
        library->plan(request);
        library->advance(0); // Recordings open on their own threads while the rest starts here.
        Device& device = media.device();
        const bool encodes = request.output == Request::Output::Avc;
        if (encodes && request.encode.maker && request.encode.maker != device.maker) return false;
        if (encodes && (!movie || !movie->fits(request))) {
            movie.reset();
            movie = std::make_unique<MovieWriter>(device, request);
        }
        if (!compositor) compositor = std::make_unique<Compositor>(device);
        compositor->prepare(request);
        if (encodes) movie->render(*compositor, *library, request);
        else {
            Readback(device, media.images(), request).render(*compositor, *library);
            movie.reset(); // This worker draws stills now, and drivers limit how many encoders can be open.
        }
        return true;
    }
};

// With --nvidia it draws on NVIDIA's GPUs only and refuses every request on a computer without one.
int main(int argc, char** argv) {
    const UINT only = argc > 1 && std::string(argv[1]) == "--nvidia" ? EncodeSettings::nvidia : 0;
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    timeBeginPeriod(1); // Without this, the shortest wait is 16 ms.
    if (FAILED(RoInitialize(RO_INIT_MULTITHREADED)) || FAILED(MFStartup(MF_VERSION, MFSTARTUP_LITE))) {
        std::fputs("Windows media services unavailable\n", stderr);
        return 1;
    }
    auto renderer = std::make_unique<Renderer>(only);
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
            if (!renderer) renderer = std::make_unique<Renderer>(only);
            if (!renderer->render(request)) {
                require(!only, "no GPU of that make");
                renderer = std::make_unique<Renderer>(request.encode.maker);
                renderer->render(request);
            }
        } catch (const std::exception& error) {
            std::fprintf(stderr, "Scarlet frames: %s\n", error.what());
            renderer.reset(); // Also recovers from a GPU that was reset or removed.
            write(&nothing, 4);
        }
    }
    renderer.reset();
    MFShutdown();
    return 0;
}
