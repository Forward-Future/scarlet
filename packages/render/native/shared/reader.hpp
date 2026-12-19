#pragma once
// Decode one recording ahead of the compositor, on its own thread. A platform decoder only has to
// accept coded pictures and return finished ones in the order they are shown.

#include "picker.hpp"
#include <condition_variable>
#include <deque>
#include <exception>
#include <functional>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>

// An open file and its index. Several readers can share one.
struct Recording {
    const LocalFile file;
    const Movie movie;
    explicit Recording(const std::string& path) : file(path), movie(file) {}
};

// The number a decoder is given for a picture outside the edit. Others only need it as a reference.
constexpr uint32_t neverShown = std::numeric_limits<uint32_t>::max();

// What the recording's index says about a coded picture, for a decoder that can use it.
struct Hint {
    uint32_t settled; // Every picture before this one has now been fed, so an earlier one can be handed over.
    bool shown;       // False when nobody will look at the picture itself. next() may then leave it out.
};

// Decoder needs:
//   using Surface = ...;                                A finished picture. Copyable. Keeps its memory leased.
//   void feed(uint32_t picture, Buffer& packet, Hint hint);  Decode one coded picture. May wait for hardware, and may keep the memory.
//   std::optional<std::pair<uint32_t, Surface>> next(); The next finished picture and its number, if ready.
//   void drain();                                       No more pictures follow. next() then empties the decoder.
//   void restart();                                     Forget everything. An independent picture follows.
template <class Decoder> class Reader {
public:
    using Surface = typename Decoder::Surface;
    using Open = std::function<std::unique_ptr<Decoder>(const Movie&)>;

    const std::shared_ptr<const Recording> recording;

    // `ahead` is how many finished pictures may wait for the compositor. The decoder opens on the
    // reader's own thread, so several recordings open at once.
    Reader(std::shared_ptr<const Recording> source, size_t ahead, Open open)
        : recording(std::move(source)), movie(recording->movie), ahead(ahead), open(std::move(open)),
          worker([this] { run(); }) {}
    Reader(const Reader&) = delete;
    Reader& operator=(const Reader&) = delete;
    ~Reader() {
        {
            std::lock_guard<std::mutex> lock(mutex);
            closing = true;
            finished.clear(); // The decoder may be waiting for one of these to come back.
            current.reset();
        }
        changed.notify_all();
        worker.join();
    }

    // Start on some pictures, each later than the one before. Every picture of the last list must
    // have been taken.
    void begin(std::vector<uint32_t> pictures) {
        std::unique_lock<std::mutex> lock(mutex);
        settle(lock);
        if (current && !pictures.empty() && pictures.front() == currentPicture) pictures.erase(pictures.begin());
        wanted = std::move(pictures);
        active = !wanted.empty();
        changed.notify_all();
    }

    // Whether a list starting at this picture would need no seek.
    bool continues(uint32_t picture) {
        std::unique_lock<std::mutex> lock(mutex);
        settle(lock);
        return (current && currentPicture == picture) || onward(picture);
    }

    // The next picture of the list, or again the one in hand.
    const Surface& take(uint32_t picture) {
        if (current && currentPicture == picture) return *current;
        std::unique_lock<std::mutex> lock(mutex);
        changed.wait(lock, [this] { return failure || !finished.empty() || !active; });
        if (finished.empty() && failure) std::rethrow_exception(failure);
        require(!finished.empty() && finished.front().first == picture, "picture taken out of order");
        current = std::move(finished.front().second);
        currentPicture = picture;
        finished.pop_front();
        changed.notify_all();
        return *current;
    }

private:
    const Movie& movie;
    const size_t ahead;
    const Open open;

    std::mutex mutex;
    std::condition_variable changed;
    std::vector<uint32_t> wanted;                    // Owned by the worker while active.
    std::deque<std::pair<uint32_t, Surface>> finished;
    bool active = false, closing = false;
    std::exception_ptr failure;

    std::optional<Surface> current;                  // The compositor's.
    uint32_t currentPicture = 0;

    // The worker's, and safe to read while it is not active.
    std::unique_ptr<Decoder> decoder;
    std::vector<uint32_t> number;                    // Which picture each coded sample shows.
    std::vector<uint32_t> settled;                   // The first picture that is still to come once a sample is fed.
    bool running = false, drained = false;           // Whether the decoder can go on, and has been told the end is near.
    uint32_t origin = 0, fed = 0;                    // The independent sample it began with, and the next to decode.
    int64_t passed = -1;                             // The last picture that was handed over or dropped.

    std::thread worker;                              // Last, so it starts after everything above.

    void settle(std::unique_lock<std::mutex>& lock) {
        changed.wait(lock, [this] { return !active; });
        if (failure) std::rethrow_exception(failure);
        require(finished.empty(), "pictures were left behind");
    }

    // Decode on only while the picture is still to come and no later independent picture is nearer.
    bool onward(uint32_t picture) const {
        return running && int64_t(picture) > passed && movie.keyframe(movie.order[picture]) <= fed;
    }

    void run() {
        for (;;) {
            {
                std::unique_lock<std::mutex> lock(mutex);
                changed.wait(lock, [this] { return closing || active; });
                if (closing) break;
            }
            std::exception_ptr error;
            try {
                if (!decoder) {
                    number.assign(movie.samples.size(), neverShown);
                    for (uint32_t i = 0; i < movie.pictures(); ++i) number[movie.order[i]] = i;
                    settled.assign(number.size(), neverShown);
                    for (size_t i = number.size(); i-- > 1;) settled[i - 1] = std::min(settled[i], number[i]);
                    decoder = open(movie);
                }
                supply();
            } catch (...) { error = std::current_exception(); }
            std::lock_guard<std::mutex> lock(mutex);
            if (error) failure = error;
            active = false;
            changed.notify_all();
        }
        decoder.reset(); // On the thread that opened it, which some platforms insist on.
    }

    // Hand over one picture. Waits while enough are already waiting for the compositor.
    bool deliver(uint32_t picture, Surface&& surface) {
        std::unique_lock<std::mutex> lock(mutex);
        changed.wait(lock, [this] { return closing || finished.size() < ahead; });
        if (closing) return false;
        finished.emplace_back(picture, std::move(surface));
        changed.notify_all();
        return true;
    }

    void supply() {
        const uint32_t* want = wanted.data();
        const uint32_t* const end = want + wanted.size();
        if (!onward(*want)) {
            decoder->restart();
            running = true;
            drained = false;
            origin = fed = movie.keyframe(movie.order[*want]);
            passed = -1;
        }
        Buffer packet;
        // Stop at the last wanted picture, even if more are ready. The next list usually goes on from
        // here, and until then they are safer inside the decoder than holding its surfaces out here.
        while (want != end) {
            if (auto next = decoder->next()) {
                const uint32_t picture = next->first;
                if (picture == neverShown) continue;
                require(picture <= *want, "a picture is missing from the recording");
                passed = picture;
                if (picture < *want) continue;
                ++want;
                if (!deliver(picture, std::move(next->second))) return;
                continue;
            }
            require(!drained, "a picture is missing from the recording");
            if (fed == movie.samples.size()) {
                decoder->drain();
                drained = true;
                continue;
            }
            const uint32_t sample = fed++, picture = number[sample];
            // Shown before the independent picture we began with, so its references are missing.
            if (movie.samples[sample].pts < movie.samples[origin].pts) continue;
            const bool skip = picture == neverShown || (picture < end[-1] && !std::binary_search(want, end, picture));
            if (skip && movie.alone()) continue;
            movie.annexB(sample, packet);
            if (!skip || !movie.disposable(packet)) decoder->feed(picture, packet, {settled[sample], !skip});
        }
    }
};
