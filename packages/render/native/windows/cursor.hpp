#pragma once

#include <algorithm>
#include <cstdint>
#include <optional>
#include <stdexcept>

// Media Foundation seeks to a keyframe. Decoded PTS, not nominal frame rate, determines
// the first sample to use. A run may then advance by sample count (including irregular PTS).
template <class Sample> class PictureCursor {
    using Tick = std::int64_t; // 100 ns
    std::optional<Sample> current, ahead;
    std::optional<Tick> anchor, nearest;
    unsigned index = 0;
    bool eof = false;

public:
    template <class Seek, class Read>
    const Sample& select(Tick time, bool firstAfter, unsigned step, Tick interval, Seek seek, Read read) {
        // A rounded-up nearest sample can lie after its target. Repeating that
        // target must not look like a backward jump or change seek/step anchors.
        if (!firstAfter && nearest == time) return *current;
        nearest.reset();
        auto advance = [&]() {
            if (!ahead && !eof) {
                ahead = read();
                eof = !ahead;
                if (ahead && current && ahead->pts <= current->pts)
                    throw std::runtime_error("non-monotonic source clock");
            }
            return !eof;
        };
        auto take = [&]() {
            if (!advance()) throw std::runtime_error("missing source picture");
            current = std::move(ahead);
            ahead.reset();
        };
        if (firstAfter && anchor && *anchor == time && step >= index) {
            while (index < step) { take(); ++index; }
            return *current;
        }

        anchor.reset();
        // Decode across small forward jumps. For a backward jump or a distant target,
        // request a little preroll so nearest-frame selection sees both neighbours.
        if (!current || time < current->pts - 1 || time - current->pts > 7'500'000) {
            current.reset();
            ahead.reset();
            eof = false;
            seek(std::max<Tick>(0, time - interval));
            take();
        }
        // PTS conversion may truncate by one 100 ns tick. Never round by a whole frame.
        while (current->pts < time - 1 && advance()) {
            if (!firstAfter && ahead->pts > time && ahead->pts - time > time - current->pts) break;
            take();
        }
        if (firstAfter) {
            if (current->pts < time - 1) throw std::runtime_error("seek past final picture");
            anchor = time;
            index = 0;
            while (index < step) { take(); ++index; }
        } else if (current->pts < time - interval || current->pts > time + interval) {
            throw std::runtime_error("source clock gap");
        }
        if (!firstAfter) nearest = time;
        return *current;
    }
};
