#pragma once
// Which recordings to open, when, and what every layer shows. A stretch of pictures that decodes in
// one go is a take. The next take starts on a second decoder while the last one still plays, so a
// cut or a new clip does not interrupt the pictures.

#include "reader.hpp"
#include <future>
#include <list>
#include <map>

// Platform needs:
//   using Decoder = ...;                                          See reader.hpp.
//   using Still = ...;                                            An image, ready to draw.
//   std::unique_ptr<Decoder> decoder(const Movie&, size_t held);  `held` pictures can be out at once.
//   std::shared_ptr<const Still> still(const std::string& path);  Called on any thread.
//   uint64_t memory();                                            Bytes this worker may spend on open recordings.
template <class Platform> class Library {
public:
    using Decoder = typename Platform::Decoder;
    using Surface = typename Decoder::Surface;
    using Still = typename Platform::Still;

    explicit Library(Platform& platform) : platform(platform) {}

    // Choose every picture of a request before decoding any of them. One that no recording can
    // supply is found here, before any output.
    void plan(const Request& request) {
        for (auto& open : readers) open.take = idle;
        takes.clear();
        shown.assign(request.layers.size(), {});
        nextTake = nextStill = 0;
        loads.clear();
        std::vector<Source*> sources;
        for (const auto& path : request.files) sources.push_back(&source(path));
        std::map<std::pair<uint32_t, uint32_t>, uint32_t> latest; // The open take of each file and occurrence.
        for (uint32_t frame = 0; frame < request.size(); ++frame)
            for (const Layer* layer = request.begin(frame); layer != request.end(frame); ++layer) {
                auto& target = shown[size_t(layer - request.layers.data())];
                auto& from = *sources[layer->file];
                if (layer->opacity == 0) continue;
                if (from.image) {
                    if (from.request != serial) { from.request = serial; loads.push_back({&from, frame}); }
                    from.last = frame;
                    target.image = &from;
                    continue;
                }
                const Movie& movie = from.recording->movie;
                require(movie.depth == 8 || layer->look, "a recording with ten bits needs a color table");
                for (uint32_t i = 0; i < layer->softs; ++i)
                    request.softs[layer->firstSoft + i].check(float(movie.width), float(movie.height), !movie.alone());
                const uint32_t picture = pick(movie, *layer);
                // The same picture twice, as over a blurred copy of itself, is decoded once.
                const Layer* const twin = std::find_if(request.begin(frame), layer, [&](const Layer& other) {
                    return other.opacity != 0 && other.file == layer->file && shown[size_t(&other - request.layers.data())].picture == picture;
                });
                if (twin != layer) { target = shown[size_t(twin - request.layers.data())]; continue; }
                const auto [open, first] = latest.try_emplace({layer->file, layer->occurrence}, uint32_t(takes.size()));
                if (!first && !extends(movie, takes[open->second], picture)) open->second = uint32_t(takes.size());
                if (open->second == takes.size()) takes.push_back({from.recording, {picture}, movie.order[picture] + 1, frame});
                auto& take = takes[open->second];
                take.last = frame;
                target = {open->second, picture, nullptr};
            }
        ++serial;
        trim();
    }

    // Before drawing each picture, in order. Starts whatever is needed soon.
    void advance(uint32_t frame) {
        size_t early = 0; // Takes that have started but are not on screen yet.
        for (auto& open : readers) {
            if (open.take == idle) continue;
            if (takes[open.take].last < frame) { open.take = idle; open.used = ++clock; }
            else early += takes[open.take].first > frame;
        }
        for (; nextTake < takes.size(); ++nextTake) {
            auto& take = takes[nextTake];
            const bool now = take.first <= frame;
            if (!now && (take.first > frame + 240 || early == 2)) break;
            Open* reader = choose(take, now);
            if (!reader) break;
            early += !now;
            reader->take = nextTake;
            take.reader = reader->reader.get();
            take.reader->begin(std::move(take.pictures));
        }
        for (; nextStill < loads.size() && loads[nextStill].second <= frame + 60; ++nextStill) {
            auto& image = *loads[nextStill].first;
            // Captions can bring hundreds of small images. Keep a few that a later request may repeat.
            size_t held = 0;
            for (auto& other : known)
                if (other.pixels.valid() && ++held > 24 && (other.request + 1 != serial || other.last < frame)) other.pixels = {};
            if (!image.pixels.valid()) image.pixels = std::async(std::launch::async, [this, path = image.path] { return platform.still(path); }).share();
        }
    }

    // What one layer of the current picture shows: an image, or a picture of a recording.
    const Still* still(size_t layer) const { return shown[layer].image ? shown[layer].image->pixels.get().get() : nullptr; }
    const Movie& movie(size_t layer) const { return takes[shown[layer].take].recording->movie; }
    const Surface& surface(size_t layer) { return takes[shown[layer].take].reader->take(shown[layer].picture); }

private:
    static constexpr size_t idle = size_t(-1);
    static constexpr size_t ahead = 6;

    struct Source {
        std::string path;
        LocalFile::Stamp stamp;
        bool image = false;
        std::shared_ptr<const Recording> recording;
        std::shared_future<std::shared_ptr<const Still>> pixels;
        uint64_t request = 0;          // The latest request that shows this image, and until when.
        uint32_t last = 0;
    };
    struct Take {
        std::shared_ptr<const Recording> recording;
        std::vector<uint32_t> pictures;
        uint32_t end;                  // One past the last coded sample needed so far.
        uint32_t first, last = 0;      // The pictures of the request it is on screen for.
        Reader<Decoder>* reader = nullptr;
    };
    struct Open {
        std::unique_ptr<Reader<Decoder>> reader;
        uint64_t cost;
        size_t take = idle;
        uint64_t used = 0;
    };
    struct Shown { uint32_t take = 0, picture = 0; Source* image = nullptr; };

    Platform& platform;
    std::list<Source> known;           // Most recent first.
    std::list<Open> readers;
    std::vector<Take> takes;           // In the order they appear on screen.
    std::vector<Shown> shown;          // One for each layer of the request.
    std::vector<std::pair<Source*, uint32_t>> loads;
    size_t nextTake = 0, nextStill = 0;
    uint64_t clock = 0, serial = 1;

    static bool isImage(std::string_view path) {
        if (inlined(path)) return true;
        const size_t dot = path.rfind('.');
        std::string end(dot == std::string_view::npos ? std::string_view() : path.substr(dot + 1));
        for (char& c : end) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
        return end == "png" || end == "jpg" || end == "jpeg" || end == "bmp";
    }

    // A file is checked once per request, so a replaced recording is never mixed with its old index.
    Source& source(const std::string& path) {
        const auto stamp = inlined(path) ? LocalFile::Stamp{} : LocalFile::stamp(path);
        for (auto i = known.begin(); i != known.end(); ++i)
            if (i->path == path) {
                if (i->stamp == stamp) { known.splice(known.begin(), known, i); return known.front(); }
                readers.remove_if([&](const Open& open) { return open.reader->recording == i->recording; });
                known.erase(i);
                break;
            }
        Source next;
        next.path = path;
        next.stamp = stamp;
        next.image = isImage(path);
        if (!next.image) next.recording = std::make_shared<Recording>(path);
        known.push_front(std::move(next));
        return known.front();
    }

    // Whether one decoder should go on to this picture. A long skip inside a group of pictures is
    // decoded beside the running take instead, unless that is much more work.
    static bool extends(const Movie& movie, Take& take, uint32_t picture) {
        if (picture == take.pictures.back()) return true;
        if (picture < take.pictures.back()) return false;
        const uint32_t sample = movie.order[picture], key = movie.keyframe(sample);
        if (key > take.end) return false;
        const uint32_t skipped = sample + 1 > take.end ? sample + 1 - take.end : 0;
        if (skipped > 12 && sample + 1 - key < 2 * skipped) return false;
        take.end = std::max(take.end, sample + 1);
        take.pictures.push_back(picture);
        return true;
    }

    Open* choose(const Take& take, bool now) {
        Open* same = nullptr;
        auto oldest = readers.end();
        uint64_t spent = 0;
        for (auto i = readers.begin(); i != readers.end(); ++i) {
            spent += i->cost;
            if (i->take != idle) continue;
            if (i->reader->recording == take.recording) {
                if (i->reader->continues(take.pictures.front())) return &*i;
                if (!same || i->used < same->used) same = &*i;
            } else if (oldest == readers.end() || i->used < oldest->used) oldest = i;
        }
        if (same) return same;
        const Movie& movie = take.recording->movie;
        // A decoder keeps up to 16 reference pictures besides the ones it has handed out. A graphic
        // needs none, but takes four bytes a pixel.
        const uint64_t pixels = uint64_t(movie.codedWidth) * movie.codedHeight * (movie.depth > 8 ? 2 : 1);
        const uint64_t cost = movie.alone() ? pixels * 4 * (ahead + 3) : pixels * 3 / 2 * (ahead + 14);
        if (!readers.empty() && spent + cost > platform.memory()) {
            if (oldest != readers.end()) readers.erase(oldest);
            else if (!now) return nullptr;
        }
        // The compositor holds one picture, and may still be drawing the one before.
        const auto open = [this](const Movie& m) { return platform.decoder(m, ahead + 3); };
        readers.push_back({std::make_unique<Reader<Decoder>>(take.recording, ahead, open), cost});
        return &readers.back();
    }

    // Keep recent files for the next request, and forget the rest.
    void trim() {
        size_t kept = 0;
        for (auto i = known.begin(); i != known.end();) {
            const bool open = std::any_of(readers.begin(), readers.end(), [&](const Open& r) { return i->recording && r.reader->recording == i->recording; });
            const bool used = i->request + 1 == serial || std::any_of(takes.begin(), takes.end(), [&](const Take& t) { return i->recording && t.recording == i->recording; });
            if (used || open || ++kept <= 32) ++i;
            else i = known.erase(i);
        }
    }
};
