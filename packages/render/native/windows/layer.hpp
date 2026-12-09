#pragma once

#include <array>
#include <optional>
#include <string>

struct LayerRect { float x, y, w, h; };
struct Layer {
    std::wstring path;
    double time;
    LayerRect dest, crop;
    float opacity, radius;
    bool shadow, seek;
    unsigned step;
    double sourceStart = 0;
    float border = 0;
    std::array<float, 4> borderRGBA{1, 1, 1, 1};
    std::optional<std::array<float, 7>> shadowStyle{};

    bool unchanged(unsigned width, unsigned height) const {
        return opacity == 1 && radius == 0 && border == 0 && !shadow &&
               dest.x == 0 && dest.y == 0 && dest.w == width && dest.h == height &&
               crop.x == 0 && crop.y == 0 && crop.w == 1 && crop.h == 1;
    }
};
