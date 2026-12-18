#pragma once
// Where layers come from on Linux: recordings, graphics and images.

#include "graphic.hpp"
#include "../shared/library.hpp"
#include "image.hpp"

// An image, premultiplied and ready to draw.
struct Still {
    Rows rows;
    cuda::Texture texture = 0;
    uint32_t width = 0, height = 0;
    Still() = default;
    Still(const Still&) = delete;
    ~Still() {
        if (!texture) return;
        cuda::driver().streamWait(nullptr); // It may still be being drawn.
        cuda::driver().textureDestroy(texture);
    }
};

struct Media {
    using Decoder = PictureDecoder;
    using Still = ::Still;

    // Nothing takes longer than starting the GPU's driver. It starts with the process, and goes on
    // while the request is read and the recordings are indexed.
    Media() : opening(std::async(std::launch::async, [] { return std::make_shared<Device>(); }).share()) {}

    Device& device() { return *opening.get(); }

    uint64_t memory() { return std::clamp<uint64_t>(device().memory / 8, 512ull << 20, 3ull << 30); }

    std::unique_ptr<PictureDecoder> decoder(const Movie& movie, size_t held) {
        if (movie.codec == Movie::Codec::ProRes) {
            // Only a request with graphics needs the threads that decode them.
            std::call_once(called, [this] { crew = std::make_unique<Crew>(); });
            return std::make_unique<GraphicDecoder>(device(), movie, *crew);
        }
        return std::make_unique<HardwareDecoder>(device(), movie, held);
    }

    std::shared_ptr<const Still> still(const std::string& path) {
        const Pixels pixels(path);
        device().enter();
        auto still = std::make_shared<Still>();
        still->width = pixels.width;
        still->height = pixels.height;
        still->rows = Rows(size_t(pixels.width) * 4, pixels.height);
        cuda::Copy copy;
        copy.fromKind = 1;
        copy.fromHost = pixels.data();
        copy.fromPitch = copy.width = size_t(pixels.width) * 4;
        copy.to = still->rows.data;
        copy.toPitch = still->rows.pitch;
        copy.height = pixels.height;
        checked(cuda::driver().copy(&copy), "upload an image");
        still->texture = readable(still->rows.data, still->rows.pitch, 4, pixels.width, pixels.height);
        return still;
    }

private:
    const std::shared_future<std::shared_ptr<Device>> opening;
    std::once_flag called;
    std::unique_ptr<Crew> crew;
};
