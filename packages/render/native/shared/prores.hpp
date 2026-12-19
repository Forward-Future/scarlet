#pragma once
// Decode ProRes 4444, the format of graphics with a clear background, on the processor. Written from
// the published description of the format, SMPTE RDD 36. Every picture stands alone and is cut into
// slices of up to 128x16 pixels. Most of a graphic does not move, so a slice with the same bytes as
// in the picture before is left as it is. Where nothing can be seen, its color is never decoded.

#include "movie.hpp"
#include <array>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <exception>
#include <mutex>
#include <thread>
#if defined(_M_ARM64) || defined(__aarch64__)
#include <arm_neon.h>
#else
#include <emmintrin.h>
#endif
#if defined(_MSC_VER)
#include <intrin.h>
#endif

// Threads that all the graphics of a worker share.
class Crew {
public:
    explicit Crew(unsigned count = std::clamp(std::thread::hardware_concurrency() / 2, 1u, 8u)) {
        for (unsigned i = 1; i < count; ++i) threads.emplace_back([this] { serve(); });
    }
    Crew(const Crew&) = delete;
    Crew& operator=(const Crew&) = delete;
    ~Crew() {
        {
            std::lock_guard<std::mutex> lock(mutex);
            closing = true;
        }
        changed.notify_all();
        for (auto& thread : threads) thread.join();
    }

    // Do work(i) for every i below count, here and on the other threads. Returns when all are done.
    template <class Work> void each(uint32_t count, const Work& work) {
        // Waking a thread costs more than a few slices.
        if (threads.empty() || count <= 2 * step) {
            for (uint32_t i = 0; i < count; ++i) work(i);
            return;
        }
        Job job{count, &work, [](const void* w, uint32_t i) { (*static_cast<const Work*>(w))(i); }};
        {
            std::lock_guard<std::mutex> lock(mutex);
            jobs.push_back(&job);
        }
        changed.notify_all();
        take(job);
        std::unique_lock<std::mutex> lock(mutex);
        jobs.erase(std::remove(jobs.begin(), jobs.end(), &job), jobs.end());
        changed.wait(lock, [&] { return !job.helpers; });
        if (job.failure) std::rethrow_exception(job.failure);
    }

private:
    static constexpr uint32_t step = 4;
    struct Job {
        const uint32_t count;
        const void* const work;
        void (*const call)(const void*, uint32_t);
        std::atomic<uint32_t> next{0};
        unsigned helpers = 0;
        std::exception_ptr failure;
        Job(uint32_t count, const void* work, void (*call)(const void*, uint32_t)) : count(count), work(work), call(call) {}
    };
    std::mutex mutex;
    std::condition_variable changed;
    std::deque<Job*> jobs;
    bool closing = false;
    std::vector<std::thread> threads;

    void take(Job& job) {
        try {
            for (uint32_t i; (i = job.next.fetch_add(step)) < job.count;)
                for (const uint32_t end = std::min(i + step, job.count); i < end; ++i) job.call(job.work, i);
        } catch (...) {
            job.next = job.count;
            std::lock_guard<std::mutex> lock(mutex);
            if (!job.failure) job.failure = std::current_exception();
        }
    }
    void serve() {
        std::unique_lock<std::mutex> lock(mutex);
        for (;;) {
            changed.wait(lock, [this] { return closing || !jobs.empty(); });
            if (closing) return;
            Job& job = *jobs.front();
            if (job.next >= job.count) { // Every part is taken, so leave the rest to those who have it.
                jobs.pop_front();
                continue;
            }
            ++job.helpers;
            lock.unlock();
            take(job);
            lock.lock();
            if (!--job.helpers) changed.notify_all();
        }
    }
};

namespace prores {

inline unsigned leadingZeros(uint64_t value) { // Not for zero.
#if defined(_MSC_VER)
    unsigned long top;
    _BitScanReverse64(&top, value);
    return 63 - top;
#else
    return unsigned(__builtin_clzll(value));
#endif
}

// Bits from the top of each byte down. Past the end there are only zeros.
struct Bits {
    uint64_t window = 0; // The next bits, from the top.
    unsigned ready = 0, invented = 0; // How many are loaded, and how many of those lie past the end.
    const uint8_t *at, *end;
    Bits(const uint8_t* data, size_t size) : at(data), end(data + size) { fill(); }

    // At least 56 bits are ready after this.
    void fill() {
        if (end - at >= 8) {
            uint64_t next;
            std::memcpy(&next, at, 8);
#if defined(_MSC_VER)
            next = _byteswap_uint64(next);
#else
            next = __builtin_bswap64(next);
#endif
            window |= next >> ready;
            at += (63 - ready) >> 3;
            ready |= 56;
            return;
        }
        for (; ready <= 56; ready += 8) {
            if (at < end) window |= uint64_t(*at++) << (56 - ready);
            else invented += 8;
        }
    }
    void skip(unsigned count) { window <<= count; ready -= count; }
    uint32_t take(unsigned count) { // From 1 to 32.
        if (ready < count) fill();
        const uint32_t value = uint32_t(window >> (64 - count));
        skip(count);
        return value;
    }
    bool overrun() const { return ready < invented; }
};

// A number is stored as some zeros, a one, and more bits. With up to `last` zeros it is a Rice code
// with `rice` more bits. With more it is an exponential Golomb code of order `exp`.
struct Code { uint8_t last, rice, exp; };
struct Number { uint32_t value; unsigned length; };

inline Number number(Code code, uint64_t window) {
    unsigned zeros = window ? leadingZeros(window) : 64;
    if (zeros <= code.last) return {zeros << code.rice | uint32_t((window << zeros << 1) >> (63 - code.rice) >> 1), zeros + 1 + code.rice};
    const unsigned rest = zeros - code.last - 1, more = rest + code.exp;
    require(more <= 20, "damaged graphic");
    const uint32_t low = uint32_t((window << zeros << 1) >> (63 - more) >> 1);
    return {(uint32_t(code.last + 1) << code.rice) + (1u << more) + low - (1u << code.exp), zeros + 1 + more};
}

// Which code is used depends on the number before.
constexpr Code firstCode{0, 5, 6}, differenceCodes[]{{0, 0, 1}, {0, 1, 2}, {1, 2, 3}, {0, 3, 4}};
constexpr Code runCodes[]{{2, 0, 1}, {1, 0, 1}, {0, 0, 1}, {1, 1, 2}, {0, 1, 2}, {0, 2, 3}};
constexpr Code levelCodes[]{{2, 0, 2}, {1, 0, 1}, {2, 0, 1}, {0, 0, 1}, {0, 1, 2}, {0, 2, 3}};
constexpr uint8_t afterRun(uint32_t run) { return run < 2 ? 0 : run < 4 ? 1 : run == 4 ? 2 : run < 9 ? 3 : run < 15 ? 4 : 5; }
constexpr uint8_t afterLevel(uint32_t level) { return uint8_t(level < 5 ? level - 1 : level < 9 ? 4 : 5); }

// Where each coefficient belongs, row by row. The first 16 are the 4x4 with the coarsest detail.
constexpr uint8_t scan[64]{
    0, 1, 8, 9, 2, 3, 10, 11, 16, 17, 24, 25, 18, 19, 26, 27, 4, 5, 12, 20, 13, 6, 7, 14, 21, 28, 29, 22, 15, 23, 30, 31,
    32, 33, 40, 48, 41, 34, 35, 42, 49, 56, 57, 50, 43, 36, 37, 44, 51, 58, 59, 52, 45, 38, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63};

// Runs and levels are looked up by their first bits. Only rare long ones are worked out.
struct Tables {
    static constexpr unsigned bits = 10;
    struct Entry { int16_t value; uint8_t length, next; }; // Length 0: too long for the table.
    Entry runs[6][1 << bits], levels[6][1 << bits];        // A level comes with its sign.
    Tables() {
        for (unsigned kind = 0; kind < 6; ++kind)
            for (uint32_t i = 0; i < 1u << bits; ++i) {
                const uint64_t window = uint64_t(i) << (64 - bits);
                runs[kind][i] = levels[kind][i] = {};
                if (!i) continue;
                const Number run = number(runCodes[kind], window), level = number(levelCodes[kind], window);
                if (run.length <= bits) runs[kind][i] = {int16_t(run.value), uint8_t(run.length), afterRun(run.value)};
                if (level.length < bits) {
                    const bool negative = window << level.length >> 63;
                    const int value = int(level.value) + 1;
                    levels[kind][i] = {int16_t(negative ? -value : value), uint8_t(level.length + 1), afterLevel(uint32_t(value))};
                }
            }
    }
    static const Tables& get() {
        static const Tables tables;
        return tables;
    }
};

// Four numbers at once, on every processor Scarlet runs on.
#if defined(_M_ARM64) || defined(__aarch64__)
struct Four { float32x4_t v; };
inline Four load(const float* p) { return {vld1q_f32(p)}; }
inline Four operator+(Four a, Four b) { return {vaddq_f32(a.v, b.v)}; }
inline Four operator-(Four a, Four b) { return {vsubq_f32(a.v, b.v)}; }
inline Four operator*(Four a, float b) { return {vmulq_n_f32(a.v, b)}; }
inline void flip(Four& a, Four& b, Four& c, Four& d) {
    const float32x4_t e = vtrn1q_f32(a.v, b.v), f = vtrn2q_f32(a.v, b.v), g = vtrn1q_f32(c.v, d.v), h = vtrn2q_f32(c.v, d.v);
    auto low = [](float32x4_t x, float32x4_t y) { return vcombine_f32(vget_low_f32(x), vget_low_f32(y)); };
    auto high = [](float32x4_t x, float32x4_t y) { return vcombine_f32(vget_high_f32(x), vget_high_f32(y)); };
    a.v = low(e, g); b.v = low(f, h); c.v = high(e, g); d.v = high(f, h);
}
inline void store(Four a, Four b, int16_t* to) {
    vst1q_s16(to, vcombine_s16(vqmovn_s32(vcvtnq_s32_f32(a.v)), vqmovn_s32(vcvtnq_s32_f32(b.v))));
}
#else
struct Four { __m128 v; };
inline Four load(const float* p) { return {_mm_load_ps(p)}; }
inline Four operator+(Four a, Four b) { return {_mm_add_ps(a.v, b.v)}; }
inline Four operator-(Four a, Four b) { return {_mm_sub_ps(a.v, b.v)}; }
inline Four operator*(Four a, float b) { return {_mm_mul_ps(a.v, _mm_set1_ps(b))}; }
inline void flip(Four& a, Four& b, Four& c, Four& d) { _MM_TRANSPOSE4_PS(a.v, b.v, c.v, d.v); }
inline void store(Four a, Four b, int16_t* to) {
    _mm_storeu_si128(reinterpret_cast<__m128i*>(to), _mm_packs_epi32(_mm_cvtps_epi32(a.v), _mm_cvtps_epi32(b.v)));
}
#endif

// One dimension of the inverse cosine transform, after Arai, Agui and Nakajima. They leave a factor
// for each coefficient, which is part of its weight here. With `coarse`, the last four are zero.
template <bool coarse> inline void transform(Four (&v)[8]) {
    Four sum, difference, turn, both, crossed, sine, cosine;
    if constexpr (coarse) {
        sum = difference = v[0];
        both = v[2];
        turn = v[2] * .414213562f;
    } else {
        sum = v[0] + v[4];
        difference = v[0] - v[4];
        both = v[2] + v[6];
        turn = (v[2] - v[6]) * 1.414213562f - both;
    }
    const Four a = sum + both, b = difference + turn, c = difference - turn, d = sum - both;
    if constexpr (coarse) {
        const Four apart = v[1] - v[3], angle = apart * 1.847759065f;
        both = v[1] + v[3];
        crossed = apart * 1.414213562f;
        sine = angle - v[1] * 1.082392200f;
        cosine = angle + v[3] * 2.613125930f;
    } else {
        const Four outer = v[1] + v[7], inner = v[5] + v[3], wide = v[1] - v[7], narrow = v[5] - v[3];
        const Four angle = (narrow + wide) * 1.847759065f;
        both = outer + inner;
        crossed = (outer - inner) * 1.414213562f;
        sine = angle - wide * 1.082392200f;
        cosine = angle - narrow * 2.613125930f;
    }
    const Four f = cosine - both, g = crossed - f, h = sine - g;
    v[0] = a + both; v[7] = a - both;
    v[1] = b + f;    v[6] = b - f;
    v[2] = c + g;    v[5] = c - g;
    v[3] = d + h;    v[4] = d - h;
}

// One 8x8 block of samples from its coefficients.
template <bool coarse> inline void block(const float* from, int16_t* to, size_t stride) {
    constexpr int halves = coarse ? 1 : 2;
    Four columns[2][8];
    for (int half = 0; half < halves; ++half) {
        for (int i = 0; i < (coarse ? 4 : 8); ++i) columns[half][i] = load(from + i * 8 + half * 4);
        transform<coarse>(columns[half]);
        flip(columns[half][0], columns[half][1], columns[half][2], columns[half][3]);
        flip(columns[half][4], columns[half][5], columns[half][6], columns[half][7]);
    }
    for (int rows = 0; rows < 8; rows += 4) {
        Four v[8];
        for (int i = 0; i < 4; ++i) {
            v[i] = columns[0][rows + i];
            if constexpr (!coarse) v[i + 4] = columns[1][rows + i];
        }
        transform<coarse>(v);
        flip(v[0], v[1], v[2], v[3]);
        flip(v[4], v[5], v[6], v[7]);
        for (int i = 0; i < 4; ++i) store(v[i], v[i + 4], to + (rows + i) * stride);
    }
}

constexpr uint32_t across = 128, down = 16, most = across * down; // The pixels of the largest slice.

// 8 pixels of a slice, from three samples and an opacity of 16 bits each. A sample is 256 times its
// 8-bit code, less 32768.
inline void pixels(const int16_t* y, const int16_t* cb, const int16_t* cr, const uint16_t* opacity, uint8_t* to) {
#if defined(_M_ARM64) || defined(__aarch64__)
    const uint16x8_t a = vld1q_u16(opacity);
    auto code = [&](const int16_t* from) {
        const uint16x8_t s = veorq_u16(vreinterpretq_u16_s16(vld1q_s16(from)), vdupq_n_u16(0x8000));
        const uint16x8_t seen = vcombine_u16(vshrn_n_u32(vmull_u16(vget_low_u16(s), vget_low_u16(a)), 16),
                                             vshrn_n_u32(vmull_u16(vget_high_u16(s), vget_high_u16(a)), 16));
        return vqrshrn_n_u16(seen, 8);
    };
    const uint8x8x4_t out{{code(y), code(cb), code(cr), vqrshrn_n_u16(vsubq_u16(a, vshrq_n_u16(a, 8)), 8)}};
    vst4_u8(to, out);
#else
    const __m128i a = _mm_loadu_si128(reinterpret_cast<const __m128i*>(opacity)), half = _mm_set1_epi16(128);
    auto code = [&](const int16_t* from) {
        const __m128i s = _mm_xor_si128(_mm_loadu_si128(reinterpret_cast<const __m128i*>(from)), _mm_set1_epi16(-32768));
        return _mm_srli_epi16(_mm_adds_epu16(_mm_mulhi_epu16(s, a), half), 8);
    };
    const __m128i left = _mm_or_si128(code(y), _mm_slli_epi16(code(cb), 8));
    const __m128i alpha = _mm_srli_epi16(_mm_adds_epu16(_mm_sub_epi16(a, _mm_srli_epi16(a, 8)), half), 8);
    const __m128i right = _mm_or_si128(code(cr), _mm_slli_epi16(alpha, 8));
    _mm_storeu_si128(reinterpret_cast<__m128i*>(to), _mm_unpacklo_epi16(left, right));
    _mm_storeu_si128(reinterpret_cast<__m128i*>(to + 16), _mm_unpackhi_epi16(left, right));
#endif
}

} // namespace prores

class ProRes {
public:
    struct Area { uint32_t x, y, width, height; };

    ProRes(uint32_t width, uint32_t height, Crew& crew) : width(width), height(height), crew(crew) {}

    // Take in the next picture, and the memory it is in. False if it shows the same as the last one.
    bool read(Buffer& next) {
        areas.clear();
        work.clear();
        if (whole && next == packet) return false;
        const Look look = describe(next);
        const bool same = whole && look == shape;
        whole = false; // Until this picture is decoded without trouble.
        if (!same) arrange(look);
        before = slices;
        locate(next, look);
        for (uint32_t i = 0; i < slices.size(); ++i) {
            const Slice &now = slices[i], &last = before[i];
            if (same && now.size == last.size && !std::memcmp(next.data() + now.at, packet.data() + last.at, now.size)) continue;
            work.push_back(i);
        }
        packet.swap(next);
        list();
        whole = work.empty();
        return !whole;
    }

    // What the last picture changed. Neighbours are joined.
    const std::vector<Area>& changed() const { return areas; }

    // Decode what changed into a whole picture. A pixel is four bytes: Y, Cb, Cr and opacity. The
    // colors are 8-bit Rec. 709 studio codes, already multiplied by the opacity.
    void write(uint8_t* to, size_t stride) {
        crew.each(uint32_t(work.size()), [&](uint32_t i) { decode(work[i], to, stride); });
        whole = true;
    }

    // The part of the picture that is not clear, once it is written.
    Area visible() const {
        uint32_t left = width, top = height, right = 0, bottom = 0;
        for (uint32_t i = 0; i < slices.size(); ++i) {
            if (slices[i].clear) continue;
            const Area a = area(i);
            left = std::min(left, a.x);
            top = std::min(top, a.y);
            right = std::max(right, a.x + a.width);
            bottom = std::max(bottom, a.y + a.height);
        }
        return right ? Area{left, top, right - left, bottom - top} : Area{};
    }

private:
    // What has to be the same for equal bytes to mean equal pixels.
    struct Look {
        uint8_t opacity = 0, slice = 0; // 0, 8 or 16 bits, and the width of a slice in doublings of 16.
        std::array<uint8_t, 64> luma{}, chroma{};
        size_t table = 0;               // Where the picture's list of slices starts.
        bool operator==(const Look& o) const { return opacity == o.opacity && slice == o.slice && luma == o.luma && chroma == o.chroma; }
    };
    struct Slice { uint32_t at = 0, size = 0; bool clear = false; };
    struct Column { uint32_t x, blocks; }; // The left edge, and how many 16x16 blocks wide.

    const uint32_t width, height;
    Crew& crew;
    Buffer packet;
    bool whole = false; // Whether the last picture can be built on.
    Look shape;
    std::vector<Column> columns; // The slices of one row. Every row is cut the same way.
    std::vector<Slice> slices, before;
    std::vector<uint32_t> work;
    std::vector<Area> areas;
    alignas(16) float lumaWeights[64], chromaWeights[64];

    Area area(uint32_t slice) const {
        const Column& column = columns[slice % columns.size()];
        const uint32_t y = uint32_t(slice / columns.size()) * prores::down;
        return {column.x, y, std::min(column.blocks * 16, width - column.x), std::min(prores::down, height - y)};
    }

    Look describe(const Buffer& data) const {
        const View frame{data.data(), data.size()};
        require(frame.u32(4) == fourcc("icpf"), "damaged graphic");
        const uint32_t header = frame.u16(8);
        require(header >= 20 && frame.u8(10) == 0 && frame.u8(11) <= 1, "unsupported version of ProRes");
        require(frame.u16(16) == width && frame.u16(18) == height, "a graphic changes size");
        require(frame.u8(20) >> 6 == 3 && !(frame.u8(20) >> 2 & 3), "only progressive ProRes 4444 is supported");
        // Unspecified counts as Rec. 709, like everywhere else in Scarlet.
        require(frame.u8(24) == 1 || frame.u8(24) == 2, "unsupported colors in a graphic");
        Look look;
        const unsigned kind = frame.u8(25) & 15, loads = frame.u8(27);
        require(kind <= 2, "unsupported opacity in a graphic");
        look.opacity = uint8_t(kind * 8);
        look.luma.fill(4);
        size_t at = 28;
        auto load = [&](std::array<uint8_t, 64>& matrix) {
            require(at + 64 <= 8 + size_t(header), "damaged graphic");
            for (auto& weight : matrix) { weight = frame.u8(at++); require(weight, "damaged graphic"); }
        };
        if (loads & 2) load(look.luma);
        look.chroma = look.luma;
        if (loads & 1) load(look.chroma);
        const size_t picture = 8 + size_t(header);
        look.slice = frame.u8(picture + 7) >> 4 & 3;
        look.table = picture + (frame.u8(picture) >> 3);
        return look;
    }

    void arrange(const Look& look) {
        shape = look;
        columns.clear();
        const uint32_t blocks = (width + 15) / 16;
        for (uint32_t x = 0, size = 1u << look.slice; x < blocks; x += size) {
            while (size > blocks - x) size /= 2; // The end of a row is cut into smaller and smaller slices.
            columns.push_back({x * 16, size});
        }
        slices.assign(columns.size() * ((height + 15) / 16), {});
        for (int i = 0; i < 64; ++i) {
            auto factor = [](int k) { return k ? std::cos(k * 3.14159265358979323846 / 16) * std::sqrt(2.) : 1.; };
            const double scale = 2 * factor(i / 8) * factor(i % 8); // To 256 times an 8-bit code.
            lumaWeights[i] = float(look.luma[i] * scale);
            chromaWeights[i] = float(look.chroma[i] * scale);
        }
    }

    void locate(const Buffer& next, const Look& look) {
        const View frame{next.data(), next.size()};
        size_t at = look.table + slices.size() * 2;
        require(at <= next.size(), "damaged graphic");
        for (size_t i = 0; i < slices.size(); ++i) {
            const uint32_t size = frame.u16(look.table + i * 2);
            require(size >= 6 && size <= next.size() - at, "damaged graphic");
            slices[i].at = uint32_t(at);
            slices[i].size = size;
            at += size;
        }
    }

    // Join neighbours in a row, then rows with the same ends.
    void list() {
        size_t open = 0; // The areas before this one ended higher up.
        for (size_t i = 0; i < work.size();) {
            Area a = area(work[i]);
            for (++i; i < work.size(); ++i) {
                const Area next = area(work[i]);
                if (next.y != a.y || next.x != a.x + a.width) break;
                a.width += next.width;
            }
            while (open < areas.size() && areas[open].y + areas[open].height < a.y) ++open;
            const auto above = std::find_if(areas.begin() + ptrdiff_t(open), areas.end(),
                [&](const Area& o) { return o.x == a.x && o.width == a.width && o.y + o.height == a.y; });
            if (above != areas.end()) above->height += a.height;
            else areas.push_back(a);
        }
    }

    // Opacity is stored in reading order, as differences and runs of equal pixels.
    void opacities(const uint8_t* data, size_t size, uint16_t* out, uint32_t count) const {
        prores::Bits bits(data, size);
        const bool deep = shape.opacity == 16;
        const uint32_t mask = deep ? 65535 : 255;
        uint32_t value = mask;
        for (uint32_t at = 0; at < count;) {
            do {
                if (bits.take(1)) value += bits.take(shape.opacity);
                else {
                    const uint32_t code = bits.take(deep ? 7 : 4), step = (code >> 1) + 1;
                    value += code & 1 ? 0 - step : step;
                }
                value &= mask;
                out[at++] = uint16_t(deep ? value : value * 257);
            } while (at < count && bits.take(1));
            if (at == count) break; // No run follows the last pixel.
            uint32_t run = bits.take(4);
            if (!run) run = bits.take(11);
            run = std::min(run, count - at);
            std::fill_n(out + at, run, uint16_t(deep ? value : value * 257));
            at += run;
        }
        require(!bits.overrun(), "damaged graphic");
    }

    // One color plane of a slice. `seen` has a bit for each 8x8 block that shows at all.
    static void plane(const uint8_t* data, size_t size, uint32_t blocks, int level, const float* weights, bool color,
                      uint32_t seen, int16_t* out) {
        const auto& tables = prores::Tables::get();
        prores::Bits bits(data, size);
        alignas(16) float values[32 * 64];
        uint8_t detail[32]{}; // The last coefficient of each block that is not zero.
        std::memset(values, 0, blocks * 64 * sizeof(float));
        // First the average of every block, as differences. A flag says whether the direction turns.
        {
            const prores::Number first = prores::number(prores::firstCode, bits.window);
            bits.skip(first.length);
            int sum = first.value & 1 ? -int(first.value / 2) - 1 : int(first.value / 2);
            values[0] = float(sum * level) * weights[0];
            uint32_t step = 3;
            bool negative = false;
            for (uint32_t i = 1; i < blocks; ++i) {
                bits.fill();
                const prores::Number next = prores::number(prores::differenceCodes[std::min(step, 3u)], bits.window);
                bits.skip(next.length);
                step = (next.value + 1) / 2;
                negative = next.value && negative != bool(next.value & 1);
                sum += negative ? -int(step) : int(step);
                values[i * 64] = float(sum * level) * weights[0];
            }
        }
        // Then the detail of all blocks together, the coarsest first: how many zeros to pass, and a value.
        uint32_t shift = 0;
        while (blocks >> (shift + 1)) ++shift;
        const uint32_t end = blocks * 64;
        uint32_t afterRun = prores::afterRun(4), afterLevel = prores::afterLevel(2);
        for (uint32_t at = blocks - 1;;) {
            bits.fill();
            if (!(bits.window >> 32)) break; // Only padding is left.
            auto run = tables.runs[afterRun][bits.window >> (64 - prores::Tables::bits)];
            if (!run.length) {
                const prores::Number n = prores::number(prores::runCodes[afterRun], bits.window);
                require(n.value < end, "damaged graphic");
                run = {int16_t(n.value), uint8_t(n.length), prores::afterRun(n.value)};
                bits.skip(run.length);
                bits.fill();
            } else bits.skip(run.length);
            at += uint32_t(run.value) + 1;
            require(at < end, "damaged graphic");
            auto value = tables.levels[afterLevel][bits.window >> (64 - prores::Tables::bits)];
            if (!value.length) {
                const prores::Number n = prores::number(prores::levelCodes[afterLevel], bits.window);
                require(n.value < 32767, "damaged graphic");
                const bool negative = bits.window << n.length >> 63;
                value = {int16_t(negative ? -int(n.value) - 1 : int(n.value) + 1), uint8_t(n.length + 1), prores::afterLevel(n.value + 1)};
            }
            bits.skip(value.length);
            const uint32_t block = at & (blocks - 1), order = at >> shift, place = prores::scan[order];
            values[block * 64 + place] = float(value.value * level) * weights[place];
            detail[block] = uint8_t(order);
            afterRun = run.next;
            afterLevel = value.next;
        }
        require(!bits.overrun(), "damaged graphic");
        for (uint32_t i = 0; i < blocks; ++i) {
            if (!(seen >> i & 1)) continue;
            // Four blocks make 16x16 pixels. Those of a color plane go down before they go across.
            const uint32_t right = color ? i >> 1 & 1 : i & 1, below = color ? i & 1 : i >> 1 & 1;
            int16_t* const to = out + (i / 4 * 16 + right * 8) + below * 8 * prores::across;
            const float* const from = values + i * 64;
            if (!detail[i]) {
                const int16_t flat = int16_t(std::clamp(std::lround(from[0]), -32768l, 32767l));
                for (int y = 0; y < 8; ++y) std::fill_n(to + y * prores::across, 8, flat);
            } else if (detail[i] < 16) prores::block<true>(from, to, prores::across);
            else prores::block<false>(from, to, prores::across);
        }
    }

    void decode(uint32_t index, uint8_t* to, size_t stride) {
        Slice& slice = slices[index];
        const Column& column = columns[index % columns.size()];
        const Area target = area(index);
        const View data{packet.data() + slice.at, slice.size};
        const uint32_t wide = column.blocks * 16, blocks = column.blocks * 4;
        const size_t header = data.u8(0) >> 3, y = data.u16(2), cb = data.u16(4);
        require(header >= (shape.opacity ? 8u : 6u) && header + y + cb <= slice.size, "damaged graphic");
        const size_t cr = shape.opacity ? data.u16(6) : slice.size - header - y - cb, colors = header + y + cb + cr;
        require(colors <= slice.size, "damaged graphic");
        to += target.y * stride + size_t(target.x) * 4;

        // Which 8x8 blocks can be seen, in the order in which each kind of plane stores them.
        alignas(16) uint16_t opacity[prores::most];
        uint32_t luma = 0, color = 0;
        if (!shape.opacity) {
            std::fill_n(opacity, prores::most, uint16_t(65535));
            luma = color = blocks == 32 ? ~0u : (1u << blocks) - 1;
        } else {
            alignas(16) uint16_t packed[prores::most];
            opacities(data.p + colors, slice.size - colors, packed, wide * prores::down);
            for (uint32_t row = 0; row < prores::down; ++row)
                for (uint32_t x = 0; x < wide; x += 8) {
                    uint64_t any[2];
                    std::memcpy(any, packed + row * wide + x, 16);
                    std::memcpy(opacity + row * prores::across + x, any, 16);
                    if (any[0] | any[1]) {
                        const uint32_t first = x / 16 * 4, right = x >> 3 & 1, below = row >> 3;
                        luma |= 1u << (first + right + below * 2);
                        color |= 1u << (first + right * 2 + below);
                    }
                }
        }
        slice.clear = !luma;
        if (slice.clear) {
            for (uint32_t row = 0; row < target.height; ++row) std::memset(to + row * stride, 0, size_t(target.width) * 4);
            return;
        }
        const unsigned index8 = std::clamp<unsigned>(data.u8(1), 1, 224);
        const int level = int(index8 > 128 ? 128 + (index8 - 128) * 4 : index8);
        alignas(16) int16_t samples[3][prores::most];
        plane(data.p + header, y, blocks, level, lumaWeights, false, luma, samples[0]);
        plane(data.p + header + y, cb, blocks, level, chromaWeights, true, color, samples[1]);
        plane(data.p + header + y + cb, cr, blocks, level, chromaWeights, true, color, samples[2]);
        for (uint32_t row = 0; row < target.height; ++row) {
            uint8_t* const line = to + row * stride;
            const uint32_t at = row * prores::across;
            for (uint32_t x = 0; x < target.width; x += 8) {
                // A block that cannot be seen was not decoded, and its opacity is zero.
                if (x + 8 <= target.width) prores::pixels(samples[0] + at + x, samples[1] + at + x, samples[2] + at + x, opacity + at + x, line + size_t(x) * 4);
                else {
                    uint8_t part[32];
                    prores::pixels(samples[0] + at + x, samples[1] + at + x, samples[2] + at + x, opacity + at + x, part);
                    std::memcpy(line + size_t(x) * 4, part, size_t(target.width - x) * 4);
                }
            }
        }
    }
};
