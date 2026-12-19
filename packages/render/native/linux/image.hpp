#pragma once
// Read a PNG, JPEG or BMP into premultiplied RGBA.

#include "../shared/movie.hpp"
#define STB_IMAGE_IMPLEMENTATION
#define STB_IMAGE_STATIC
#define STBI_ONLY_PNG
#define STBI_ONLY_JPEG
#define STBI_ONLY_BMP
#define STBI_NO_STDIO
#define STBI_NO_LINEAR
#define STBI_NO_HDR
#define STBI_MAX_DIMENSIONS 16384
#ifdef __aarch64__
#define STBI_NEON
#endif
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wmissing-field-initializers"
#include "stb_image.h"
#pragma GCC diagnostic pop

class Pixels {
public:
    explicit Pixels(const std::string& path) {
        if (inlined(path)) {
            const auto packed = unpacked(path);
            decode(packed.data(), packed.size());
            return;
        }
        const LocalFile file(path);
        require(file.size() && file.size() <= 512u << 20, "the image is too large");
        Buffer packed(size_t(file.size()));
        file.read(0, packed.data(), packed.size());
        decode(packed.data(), packed.size());
    }

    uint32_t width = 0, height = 0;
    const uint8_t* data() const { return pixels.get(); }

private:
    struct Free { void operator()(uint8_t* p) const { stbi_image_free(p); } };
    std::unique_ptr<uint8_t, Free> pixels;

    void decode(const uint8_t* packed, size_t size) {
        int w = 0, h = 0, channels = 0;
        require(stbi_info_from_memory(packed, int(size), &w, &h, &channels) && w > 0 && h > 0 &&
                uint64_t(w) * uint64_t(h) <= 64'000'000, "unsupported image");
        pixels.reset(stbi_load_from_memory(packed, int(size), &w, &h, &channels, 4));
        require(bool(pixels), "unsupported image");
        width = uint32_t(w);
        height = uint32_t(h);
        if (channels == 2 || channels == 4) premultiply();
    }

    void premultiply() {
        uint8_t* const p = pixels.get();
        for (size_t i = 0, n = size_t(width) * height * 4; i < n; i += 4) {
            const uint32_t a = p[i + 3];
            // Exactly rounded division by 255.
            for (size_t c = 0; c < 3; ++c) {
                const uint32_t v = p[i + c] * a + 128;
                p[i + c] = uint8_t((v + (v >> 8)) >> 8);
            }
        }
    }
};
