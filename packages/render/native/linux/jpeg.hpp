#pragma once
// Pack blocks that the GPU has already transformed and rounded into a JPEG file. It has half the
// color resolution and the standard's own tables, which every reader handles.

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <initializer_list>
#include <vector>

class Jpeg {
public:
    // `quality` is from 0 to 1, with the usual meaning.
    Jpeg(uint32_t width, uint32_t height, float quality) : columns((width + 15) / 16), rows((height + 15) / 16) {
        const float percent = std::clamp(quality * 100, 1.f, 100.f), scale = percent < 50 ? 5000 / percent : 200 - 2 * percent;
        auto put = [this](std::initializer_list<uint32_t> bytes) { for (const uint32_t b : bytes) header.push_back(uint8_t(b)); };
        put({0xff, 0xd8, 0xff, 0xe0, 0, 16, 'J', 'F', 'I', 'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0});
        for (uint32_t t = 0; t < 2; ++t) {
            put({0xff, 0xdb, 0, 67, t});
            for (const uint8_t at : zigzag) {
                const float step = std::clamp(std::floor((rounding[t][at] * scale + 50) / 100), 1.f, 255.f);
                put({uint32_t(step)});
                steps[t * 64 + at] = 1 / step;
            }
        }
        put({0xff, 0xc0, 0, 17, 8, height >> 8, height, width >> 8, width, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1});
        for (uint32_t t = 0; t < 4; ++t) {
            const Table& table = tables[t];
            put({0xff, 0xc4, 0, 0, (t & 1) << 4 | t >> 1});
            const size_t start = header.size();
            uint32_t code = 0, count = 0;
            for (uint32_t length = 1; length <= 16; ++length, code <<= 1) {
                put({table.lengths[length - 1]});
                for (uint32_t n = table.lengths[length - 1]; n--;) codes[t][table.symbols[count++]] = {code++, length};
            }
            header.insert(header.end(), table.symbols, table.symbols + count);
            header[start - 3] = uint8_t((19 + count) >> 8);
            header[start - 2] = uint8_t(19 + count);
        }
        put({0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0});
    }

    const uint32_t columns, rows; // In squares of 16x16 pixels.
    float steps[128];             // One over each rounding step, for luma and then for color.

    size_t blocks() const { return size_t(columns) * rows * 6; }

    // Append the file to `out`. Six blocks make a square, and `used` marks the numbers that are not zero.
    void write(const int16_t* block, const uint64_t* used, std::vector<uint8_t>& out) const {
        out.insert(out.end(), header.begin(), header.end());
        uint8_t chunk[1 << 16];
        Bits bits{chunk};
        int last[3]{};
        for (size_t i = 0, count = blocks(); i < count; ++i, block += 64) {
            const size_t part = i % 6, color = part < 4 ? 0 : part - 3;
            const Code* const table = codes[color ? 2 : 0];
            const int change = block[0] - last[color];
            last[color] = block[0];
            bits.put(table, 0, change);
            uint64_t left = used[i] & ~1ull;
            int at = 0;
            for (; left; left &= left - 1) {
                const int next = __builtin_ctzll(left);
                int zeros = next - at - 1;
                for (; zeros > 15; zeros -= 16) bits.put(table[256 + 0xf0].bits, table[256 + 0xf0].length);
                bits.put(table + 256, zeros << 4, block[next]);
                at = next;
            }
            if (at != 63) bits.put(table[256].bits, table[256].length);
            // One block can need up to a kilobyte.
            if (bits.to > chunk + sizeof(chunk) - 1100) {
                out.insert(out.end(), chunk, bits.to);
                bits.to = chunk;
            }
        }
        bits.finish();
        out.insert(out.end(), chunk, bits.to);
        out.insert(out.end(), {0xff, 0xd9});
    }

private:
    struct Table { uint8_t lengths[16], symbols[162]; };
    struct Code { uint32_t bits, length; };

    struct Bits {
        uint8_t* to;
        uint64_t hold = 0; // The latest bits, with the newest lowest. What is above them no longer counts.
        int room = 64;

        void put(uint64_t value, int length) {
            room -= length;
            if (room >= 0) {
                hold = hold << length | value;
                return;
            }
            store(hold << (length + room) | value >> -room);
            hold = value;
            room += 64;
        }
        // A number, as its size and then its digits. A negative one counts up from zero.
        void put(const Code* table, int zeros, int number) {
            const int size = number ? 32 - __builtin_clz(uint32_t(std::abs(number))) : 0;
            const Code code = table[zeros | size];
            put(uint64_t(code.bits) << size | (uint32_t(number + (number >> 31)) & ((1u << size) - 1)), int(code.length) + size);
        }
        void store(uint64_t word) {
            // Eight bytes at once, unless one may be 255. That marks a command, so a zero has to follow it.
            if (word & 0x8080808080808080 & ~(word + 0x0101010101010101)) {
                for (int i = 56; i >= 0; i -= 8) escape(uint8_t(word >> i));
                return;
            }
            word = __builtin_bswap64(word);
            std::memcpy(to, &word, 8);
            to += 8;
        }
        void escape(uint8_t byte) {
            *to++ = byte;
            if (byte == 255) *to++ = 0;
        }
        void finish() {
            if (room == 64) return;
            const uint64_t word = room ? hold << room | ((1ull << room) - 1) : hold;
            for (int i = 56; i >= room / 8 * 8; i -= 8) escape(uint8_t(word >> i));
        }
    };

    std::vector<uint8_t> header;
    // For luma and then for color: 256 codes for the first number of a block, then 256 for the rest.
    Code codes[4][256]{};

    static constexpr uint8_t zigzag[64]{
        0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
        35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63};
    static constexpr uint8_t rounding[2][64]{
        {16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
         18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99},
        {17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
         99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99}};
    static constexpr Table tables[4]{
        {{0, 1, 5, 1, 1, 1, 1, 1, 1}, {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}},
        {{0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125},
         {0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1,
          0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26,
          0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56,
          0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85,
          0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa,
          0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6,
          0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa}},
        {{0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1}, {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}},
        {{0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119},
         {0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42,
          0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19,
          0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55,
          0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83,
          0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8,
          0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
          0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa}}};
};
