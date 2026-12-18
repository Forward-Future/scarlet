#pragma once
// A clip's color adjustments as one table: what every color becomes, in the encoder's Rec. 709
// studio codes. ../../src/look.ts makes the file. The path names its content, so it never changes.

#include "movie.hpp"

struct LookFile {
    // How the shaders find a place in the table. Straight red, green and blue come from a
    // recording's codes (0 to 1) as r = y + rv * v, g = y - gu * u - gv * v, b = y + bu * u.
    struct Numbers {
        float from = 0, to = 1;      // The first and last shade in the table. Colors outside use these.
        float offset = 0, scale = 1; // Luma is (code - offset) * scale.
        float chroma = 1;            // Color is (code - 128 / 255) * chroma.
        float rv = 0, gu = 0, gv = 0, bu = 0;
    };
    Numbers numbers;
    uint32_t size = 0; // Shades of each color.

    explicit LookFile(const std::string& path) {
        constexpr size_t header = 64;
        const LocalFile file(path);
        require(file.size() > header && file.size() <= 256u << 20, "invalid color table");
        bytes = Buffer(size_t(file.size()));
        file.read(0, bytes.data(), bytes.size());
        uint32_t kind = 0;
        std::memcpy(&kind, bytes.data(), 4);
        std::memcpy(&size, bytes.data() + 4, 4);
        std::memcpy(&numbers, bytes.data() + 8, sizeof numbers);
        require(kind == 0x6b6f6f6c && size >= 2 && size <= 256 && bytes.size() == header + size_t(size) * size * size * 8 &&
                numbers.to > numbers.from, "invalid color table");
        for (size_t i = 0; i < sizeof numbers / 4; ++i) {
            float value = 0;
            std::memcpy(&value, bytes.data() + 8 + i * 4, 4);
            require(std::isfinite(value) && std::abs(value) < 100, "invalid color table");
        }
    }

    // Luma, blue-difference, red-difference and full opacity in 16 bits each. Red is fastest, then green.
    const uint8_t* colors() const { return bytes.data() + 64; }

private:
    Buffer bytes;
};
