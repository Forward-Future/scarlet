#pragma once
// Decide every source picture before decoding any of them. The rules match the Metal worker, which
// has to discover the same answer by reading samples in order.

#include "movie.hpp"

// The picture of a recording that a layer shows. Throws when the recording cannot supply it, so
// the whole section goes to the reference renderer instead of showing a neighbouring picture.
inline uint32_t pick(const Movie& movie, const Layer& layer) {
    // The plan was made from FFmpeg's reading of this file. Never mix two ideas of where it starts.
    require(std::abs(movie.seconds(0) - layer.sourceStart) <= 1.01e-6, "the recording starts at another time");
    const double half = .5 / movie.rate;
    // A seek names the first picture at or after a time on the recording's own clock. Otherwise
    // the time names the nearest picture.
    const double from = layer.seek ? std::round(layer.time * movie.scale) / movie.scale : layer.time - half;
    const uint32_t first = movie.at(from);
    const uint64_t wanted = uint64_t(first) + layer.step;
    if (wanted >= movie.pictures() || movie.seconds(uint32_t(wanted)) >= layer.sourceOut) {
        // The clip outlasts its last whole picture by a rounding error. Hold that picture.
        require(std::isfinite(layer.sourceOut), "no picture at the requested time");
        const uint32_t end = movie.before(layer.sourceOut);
        require(end > 0, "no picture inside the clip");
        const double held = movie.seconds(end - 1);
        require(held >= layer.sourceIn && layer.sourceOut - held <= 1.5 / movie.rate + .001, "no picture inside the clip");
        return end - 1;
    }
    const uint32_t result = uint32_t(wanted);
    // Counting pictures is only right while they arrive at a steady rate.
    const double start = movie.seconds(first);
    require(!layer.seek || std::abs(movie.seconds(result) - start - layer.step / movie.rate) <= .25 / movie.rate + .001,
            "irregular source timing");
    require(std::abs(start - layer.time) <= (layer.seek ? 1 / movie.rate : half) + .001, "no picture near the requested time");
    return result;
}
