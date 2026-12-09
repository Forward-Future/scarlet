// Portable tests exercise the production reader's frame selection without a codec or GPU.
#include "cursor.hpp"
#include "layer.hpp"
#include <cassert>
#include <cmath>
#include <iostream>
#include <vector>

using Tick = std::int64_t;
struct Frame { Tick pts; unsigned number; };

struct Recording {
    std::vector<Tick> times;
    PictureCursor<Frame> cursor;
    unsigned next = 0, seeks = 0, reads = 0;
    Tick interval = 333667;

    unsigned at(Tick target, bool seek = false, unsigned step = 0) {
        auto reposition = [&](Tick t) {
            ++seeks;
            // A seek only takes us to the preceding keyframe, even on long jumps.
            auto after = std::upper_bound(times.begin(), times.end(), t);
            next = after == times.begin() ? 0 : unsigned(after - times.begin() - 1) / 12 * 12;
        };
        auto decode = [&]() -> std::optional<Frame> {
            ++reads;
            if (next >= times.size()) return {};
            auto id = next++;
            return Frame{times[id], id};
        };
        return cursor.select(target, seek, step, interval, reposition, decode).number;
    }
};

template <class F> void rejects(F run) {
    try { run(); }
    catch (const std::runtime_error&) { return; }
    throw std::runtime_error("expected rejection");
}

int main() {
    Recording video;
    for (int i = 0; i < 400; ++i) video.times.push_back(std::llround(i * 10'000'000.0 * 1001 / 30000));
    for (unsigned i = 0; i < 200; ++i) assert(video.at(video.times[i]) == i);
    assert(video.seeks == 1 && video.reads == 200);
    assert(video.at(video.times[340] + 1) == 340);
    assert(video.seeks == 2);
    assert(video.at(video.times[50] + 10'000) == 50);
    assert(video.at(video.times[50] + 200'000) == 51);
    const auto beforeRepeat = video.reads, beforeJump = video.seeks;
    for (int i = 0; i < 8; ++i) assert(video.at(video.times[50] + 200'000) == 51);
    assert(video.reads == beforeRepeat && video.seeks == beforeJump);
    // A different target or mode invalidates the cached nearest selection.
    assert(video.at(video.times[50] + 10'000) == 50);
    assert(video.at(video.times[50] + 10'000, true) == 51);
    assert(video.at(video.times[50] + 10'000) == 50);
    Tick anchor = video.times[173] + 1000;
    assert(video.at(anchor, true) == 174);
    assert(video.at(anchor, true, 6) == 180);
    auto reads = video.reads, seeks = video.seeks;
    assert(video.at(anchor, true, 6) == 180);
    assert(video.reads == reads && video.seeks == seeks);
    assert(video.at(anchor, true, 7) == 181);
    assert(video.reads == reads + 1 && video.seeks == seeks);
    assert(video.at(anchor, true, 2) == 176);
    assert(video.at(video.times[0], true) == 0);
    assert(video.at(video.times[200] + 1, true) == 200);
    assert(video.at(video.times[200] + 2, true) == 201);
    assert(video.at(video.times[399]) == 399);
    rejects([&]() { video.at(video.times[399] + 20000, true); });
    assert(video.at(video.times[20]) == 20);
    rejects([&]() { video.at(video.times[399], true, 1); });

    Recording irregular;
    irregular.times = {0, 180000, 410000, 480000, 800000, 970000};
    assert(irregular.at(200000) == 1);
    assert(irregular.at(200000, true) == 2);
    assert(irregular.at(200000, true, 2) == 4);
    assert(irregular.at(200000, true, 1) == 3);

    Recording bad;
    bad.times = {0, 100000, 100000};
    rejects([&]() { bad.at(200000, true); });
    Recording missing;
    rejects([&]() { missing.at(0); });
    Layer original{};
    original.dest = {0, 0, 3840, 2160};
    original.crop = {0, 0, 1, 1};
    original.opacity = 1;
    assert(original.unchanged(3840, 2160));
    assert(!original.unchanged(1920, 1080));
    auto changed = [&](auto edit) {
        Layer layer = original;
        edit(layer);
        assert(!layer.unchanged(3840, 2160));
    };
    changed([](Layer& l) { l.dest.x = -1; });
    changed([](Layer& l) { l.dest.h -= 1; });
    changed([](Layer& l) { l.crop = {.1f, 0, .9f, 1}; });
    changed([](Layer& l) { l.opacity = .99f; });
    changed([](Layer& l) { l.shadow = true; });
    changed([](Layer& l) { l.border = 1; });
    changed([](Layer& l) { l.radius = 1; });
    std::cout << "Windows picture cursor and layout checks passed\n";
}
