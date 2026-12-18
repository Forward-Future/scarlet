#pragma once
// Index one MP4 or MOV recording: where every coded picture is stored and exactly when it shows.
//
// Reading the table ourselves makes the choice of picture a lookup, not a guess from decoded
// timestamps. Platform readers disagree about edit lists, and one Windows release differs from the
// next. It also tells a decoder which pictures it can skip and how far ahead it may safely read.

#include "plan.hpp"
#include <algorithm>
#include <cstdint>
#include <string>
#include <vector>
#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

using Buffer = std::vector<uint8_t>;

#ifdef _WIN32
inline std::wstring widePath(const std::string& text) {
    const int bytes = int(text.size());
    const int chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), bytes, nullptr, 0);
    require(chars > 0, "media path is not UTF-8");
    std::wstring wide(size_t(chars), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), bytes, wide.data(), chars);
    return wide;
}
#endif

// Reads at explicit offsets, so several decoders can share one file. Never mapped into memory:
// a recording on a network drive that disappears must fail one request, not crash the worker.
class LocalFile {
#ifdef _WIN32
    HANDLE handle = INVALID_HANDLE_VALUE;
#else
    int handle = -1;
#endif
    uint64_t length = 0;

public:
    // Enough to notice that a file was replaced or rewritten between requests.
    struct Stamp {
        uint64_t size = 0, modified = 0, changed = 0, id = 0;
        bool operator==(const Stamp& o) const {
            return size == o.size && modified == o.modified && changed == o.changed && id == o.id;
        }
    };

    static Stamp stamp(const std::string& path) {
        Stamp result;
#ifdef _WIN32
        WIN32_FILE_ATTRIBUTE_DATA info{};
        require(GetFileAttributesExW(widePath(path).c_str(), GetFileExInfoStandard, &info) &&
                !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY), "source unavailable");
        auto join = [](DWORD high, DWORD low) { return uint64_t(high) << 32 | low; };
        result.size = join(info.nFileSizeHigh, info.nFileSizeLow);
        result.modified = join(info.ftLastWriteTime.dwHighDateTime, info.ftLastWriteTime.dwLowDateTime);
        result.changed = join(info.ftCreationTime.dwHighDateTime, info.ftCreationTime.dwLowDateTime);
#else
        struct stat info{};
        require(::stat(path.c_str(), &info) == 0 && S_ISREG(info.st_mode), "source unavailable");
        result.size = uint64_t(info.st_size);
        result.modified = uint64_t(info.st_mtim.tv_sec) * 1'000'000'000 + uint64_t(info.st_mtim.tv_nsec);
        result.changed = uint64_t(info.st_ctim.tv_sec) * 1'000'000'000 + uint64_t(info.st_ctim.tv_nsec);
        result.id = uint64_t(info.st_ino);
#endif
        return result;
    }

    explicit LocalFile(const std::string& path) {
#ifdef _WIN32
        const std::wstring wide = widePath(path);
        const bool drive = wide.size() > 2 && wide[1] == L':' && (wide[2] == L'\\' || wide[2] == L'/');
        require(drive || wide.rfind(L"\\\\", 0) == 0, "expected an absolute media path");
        handle = CreateFileW(wide.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                             nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        LARGE_INTEGER size{};
        require(handle != INVALID_HANDLE_VALUE && GetFileType(handle) == FILE_TYPE_DISK &&
                GetFileSizeEx(handle, &size), "cannot open recording");
        length = uint64_t(size.QuadPart);
#else
        require(!path.empty() && path[0] == '/', "expected an absolute media path");
        handle = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NONBLOCK);
        struct stat info{};
        require(handle >= 0 && ::fstat(handle, &info) == 0 && S_ISREG(info.st_mode), "cannot open recording");
        length = uint64_t(info.st_size);
#endif
    }
    LocalFile(const LocalFile&) = delete;
    LocalFile& operator=(const LocalFile&) = delete;
    ~LocalFile() {
#ifdef _WIN32
        if (handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
#else
        if (handle >= 0) ::close(handle);
#endif
    }

    uint64_t size() const { return length; }

    void read(uint64_t at, void* out, size_t bytes) const {
        require(at <= length && bytes <= length - at, "recording is truncated");
        auto* to = static_cast<uint8_t*>(out);
        while (bytes) {
#ifdef _WIN32
            OVERLAPPED position{};
            position.Offset = DWORD(at);
            position.OffsetHigh = DWORD(at >> 32);
            DWORD got = 0;
            require(ReadFile(handle, to, DWORD(std::min<size_t>(bytes, 64u << 20)), &got, &position) && got,
                    "cannot read recording");
#else
            const ssize_t got = ::pread(handle, to, bytes, off_t(at));
            if (got < 0 && errno == EINTR) continue;
            require(got > 0, "cannot read recording");
#endif
            at += uint64_t(got);
            to += got;
            bytes -= size_t(got);
        }
    }
};

// A checked view of big-endian container data.
struct View {
    const uint8_t* p = nullptr;
    size_t n = 0;

    View from(size_t at, size_t size) const {
        require(at <= n && size <= n - at, "damaged recording index");
        return {p + at, size};
    }
    View from(size_t at) const { return from(at, at <= n ? n - at : 1); }
    uint8_t u8(size_t at) const { return from(at, 1).p[0]; }
    uint16_t u16(size_t at) const { const auto* b = from(at, 2).p; return uint16_t(b[0] << 8 | b[1]); }
    uint32_t u32(size_t at) const {
        const auto* b = from(at, 4).p;
        return uint32_t(b[0]) << 24 | uint32_t(b[1]) << 16 | uint32_t(b[2]) << 8 | b[3];
    }
    uint64_t u64(size_t at) const { return uint64_t(u32(at)) << 32 | u32(at + 4); }

    template <class Visit> void boxes(Visit visit) const {
        for (size_t at = 0; at + 8 <= n;) {
            uint64_t size = u32(at);
            size_t header = 8;
            if (size == 1) { size = u64(at + 8); header = 16; }
            else if (size == 0) size = n - at;
            require(size >= header && size <= n - at, "damaged recording index");
            visit(u32(at + 4), from(at + header, size_t(size) - header));
            at += size_t(size);
        }
    }
};

constexpr uint32_t fourcc(const char (&name)[5]) {
    return uint32_t(uint8_t(name[0])) << 24 | uint32_t(uint8_t(name[1])) << 16 |
           uint32_t(uint8_t(name[2])) << 8 | uint8_t(name[3]);
}

// Reads a parameter set, dropping the bytes that only prevent a false start code.
class Bits {
    Buffer bytes;
    size_t at = 0;

public:
    Bits(const uint8_t* p, size_t n) {
        bytes.reserve(n);
        for (size_t i = 0; i < n; ++i)
            if (!(i >= 2 && p[i] == 3 && !p[i - 1] && !p[i - 2])) bytes.push_back(p[i]);
    }
    uint32_t read(unsigned count = 1) {
        require(count <= 32 && at + count <= bytes.size() * 8, "damaged parameter set");
        uint32_t value = 0;
        for (unsigned i = 0; i < count; ++i, ++at) value = value << 1 | (bytes[at / 8] >> (7 - at % 8) & 1);
        return value;
    }
    void skip(size_t count) {
        require(count <= bytes.size() * 8 - at, "damaged parameter set");
        at += count;
    }
    uint32_t ue() {
        unsigned zeros = 0;
        while (!read()) require(++zeros < 32, "damaged parameter set");
        return zeros ? (1u << zeros) - 1 + read(zeros) : 0;
    }
    int32_t se() {
        const uint32_t v = ue();
        return v & 1 ? int32_t(v / 2 + 1) : -int32_t(v / 2);
    }
};

class Movie {
public:
    enum class Codec { H264, Hevc, ProRes };
    struct Sample {
        uint64_t offset;
        int64_t pts; // Media ticks after the edit list. Zero is when the recording starts playing.
        uint32_t size;
        bool sync;
    };

    Codec codec = Codec::H264;
    uint32_t width = 0, height = 0;           // The picture as shown.
    uint32_t codedWidth = 0, codedHeight = 0; // The decoder's padded surface.
    uint32_t cropX = 0, cropY = 0;
    uint32_t depth = 8;                       // Bits in each number. Ten in most phones' HDR recordings.
    uint32_t scale = 0;                       // Media ticks per second.
    double rate = 0;                          // Average pictures per second.
    Buffer headers;                           // Parameter sets with start codes.
    std::vector<Sample> samples;              // In storage and decode order.
    std::vector<uint32_t> order;              // Pictures as shown, each naming its coded sample.

    explicit Movie(const LocalFile& file) : file(file) {
        uint64_t moofFrom = 0;
        for (uint64_t at = 0; at + 8 <= file.size();) {
            uint8_t head[16];
            file.read(at, head, size_t(std::min<uint64_t>(16, file.size() - at)));
            const View view{head, 16};
            uint64_t size = view.u32(0), header = 8;
            if (size == 1) { size = view.u64(8); header = 16; }
            else if (size == 0) size = file.size() - at;
            // A recording cut short can end inside its last box. Nothing after it is readable.
            if (size < header) break;
            const uint32_t type = view.u32(4);
            if (type == fourcc("moov")) {
                require(samples.empty() && !scale && size <= 512u << 20 && size <= file.size() - at, "unsupported movie index");
                Buffer data(size_t(size - header));
                file.read(at + header, data.data(), data.size());
                readMovie({data.data(), data.size()});
                moofFrom = at + size;
                if (!fragmented) break;
            } else if (type == fourcc("moof") && fragmented && at >= moofFrom) {
                if (size > 64u << 20 || size > file.size() - at) break;
                Buffer data(size_t(size - header));
                file.read(at + header, data.data(), data.size());
                readFragment({data.data(), data.size()}, at);
            }
            if (size > file.size() - at) break;
            at += size;
        }
        require(scale && !samples.empty(), "no readable video track");
        finish();
    }

    double seconds(uint32_t shown) const { return double(samples[order[shown]].pts) / scale; }
    uint32_t pictures() const { return uint32_t(order.size()); }

    // The first shown picture at or after a time, to within the rounding of a decimal timestamp.
    uint32_t at(double time) const {
        const double tick = time * scale - 1e-7 * scale;
        return uint32_t(std::lower_bound(order.begin(), order.end(), tick,
            [this](uint32_t sample, double t) { return double(samples[sample].pts) < t; }) - order.begin());
    }

    // How many pictures are shown strictly before a time.
    uint32_t before(double time) const {
        return uint32_t(std::partition_point(order.begin(), order.end(),
            [&](uint32_t sample) { return double(samples[sample].pts) / scale < time; }) - order.begin());
    }

    // Where a decoder must start to show a coded picture correctly: the latest independent picture
    // that is not itself shown later. Pictures stored after a keyframe but shown before it can
    // still depend on the group before.
    uint32_t keyframe(uint32_t sample) const {
        for (auto it = std::upper_bound(syncs.begin(), syncs.end(), sample); it != syncs.begin();)
            if (samples[*--it].pts <= samples[sample].pts) return *it;
        return syncs.front();
    }

    // Copy one coded picture with start codes in place of the container's lengths.
    void annexB(uint32_t index, Buffer& out) const {
        const auto& sample = samples[index];
        out.resize(sample.size);
        file.read(sample.offset, out.data(), sample.size);
        if (codec == Codec::ProRes) return;
        if (lengthSize == 4) {
            for (size_t at = 0; at < out.size();) {
                require(at + 4 <= out.size(), "damaged video picture");
                const uint32_t n = View{out.data(), out.size()}.u32(at);
                require(n && n <= out.size() - at - 4, "damaged video picture");
                out[at] = out[at + 1] = out[at + 2] = 0;
                out[at + 3] = 1;
                at += 4 + size_t(n);
            }
            return;
        }
        Buffer packed;
        packed.reserve(out.size() + 64);
        for (size_t at = 0; at < out.size();) {
            require(at + lengthSize <= out.size(), "damaged video picture");
            size_t n = 0;
            for (unsigned i = 0; i < lengthSize; ++i) n = n << 8 | out[at + i];
            at += lengthSize;
            require(n && n <= out.size() - at, "damaged video picture");
            packed.insert(packed.end(), {0, 0, 0, 1});
            packed.insert(packed.end(), out.begin() + ptrdiff_t(at), out.begin() + ptrdiff_t(at + n));
            at += n;
        }
        out.swap(packed);
    }

    // Whether every picture stands alone. Those that are not shown need not even be read.
    bool alone() const { return codec == Codec::ProRes; }

    // No other picture is predicted from this one, so a decoder that will not show it can skip it.
    bool disposable(const Buffer& annexB) const {
        for (size_t at = 0; at + 5 < annexB.size(); ++at) {
            if (annexB[at] || annexB[at + 1] || annexB[at + 2] || annexB[at + 3] != 1) continue;
            const uint8_t head = annexB[at + 4];
            if (codec == Codec::H264) {
                const unsigned type = head & 31;
                if (type >= 1 && type <= 5) return !(head & 96);
            } else if (codec == Codec::Hevc) {
                const unsigned type = head >> 1 & 63, layer = annexB[at + 5] & 7;
                if (type < 32) return type < 16 && !(type & 1) && layer == topLayer;
            }
            at += 4;
        }
        return false;
    }

private:
    const LocalFile& file;
    std::vector<uint32_t> syncs;
    unsigned lengthSize = 4, topLayer = 1;
    bool fragmented = false, edited = false;
    uint32_t track = 0;
    int64_t opening = 0, shift = 0, endTick = INT64_MAX;
    uint32_t defaultDuration = 0, defaultSize = 0, defaultFlags = 0;
    int64_t nextDts = 0;

    static constexpr size_t maxSamples = 20'000'000;

    void readMovie(View moov) {
        uint32_t movieScale = 0, videos = 0;
        View extends{};
        moov.boxes([&](uint32_t type, View box) {
            if (type == fourcc("mvhd")) movieScale = box.u32(box.u8(0) == 1 ? 20 : 12);
            if (type == fourcc("mvex")) { extends = box; fragmented = true; }
        });
        moov.boxes([&](uint32_t type, View box) {
            if (type == fourcc("trak") && readTrack(box, movieScale)) ++videos;
        });
        require(videos == 1, "expected one video track");
        extends.boxes([&](uint32_t type, View box) {
            if (type != fourcc("trex") || box.u32(4) != track) return;
            defaultDuration = box.u32(12);
            defaultSize = box.u32(16);
            defaultFlags = box.u32(20);
        });
    }

    bool readTrack(View trak, uint32_t movieScale) {
        View header{}, edits{}, media{};
        trak.boxes([&](uint32_t type, View box) {
            if (type == fourcc("tkhd")) header = box;
            else if (type == fourcc("mdia")) media = box;
            else if (type == fourcc("edts")) box.boxes([&](uint32_t t, View b) { if (t == fourcc("elst")) edits = b; });
        });
        View clock{}, table{};
        bool video = false;
        media.boxes([&](uint32_t type, View box) {
            if (type == fourcc("hdlr")) video = box.u32(8) == fourcc("vide");
            else if (type == fourcc("mdhd")) clock = box;
            else if (type == fourcc("minf")) box.boxes([&](uint32_t t, View b) {
                if (t == fourcc("stbl")) table = b;
                else if (t == fourcc("dinf")) b.boxes([&](uint32_t r, View refs) {
                    // The pictures must be in this file, not in another one it points to.
                    if (r == fourcc("dref")) refs.from(8).boxes([&](uint32_t, View ref) {
                        if (video) require(ref.u32(0) & 1, "pictures are stored in another file");
                    });
                });
            });
        });
        if (!video) return false;
        require(header.n && clock.n && table.n, "incomplete video track");
        const bool wide = header.u8(0) == 1;
        track = header.u32(wide ? 20 : 12);
        // A phone held upright records on its side, and notes how to turn that. The plan takes care of it.
        const size_t matrix = wide ? 52 : 40;
        const uint32_t across = header.u32(matrix), down = header.u32(matrix + 4);
        constexpr uint32_t one = 0x10000;
        require(((!down && (across == one || across == 0 - one)) || (!across && (down == one || down == 0 - one))) &&
                header.u32(matrix + 12) == 0 - down && header.u32(matrix + 16) == across, "mirrored or scaled video track");
        scale = clock.u32(clock.u8(0) == 1 ? 20 : 12);
        require(scale > 0, "invalid video clock");
        if (edits.n) readEdits(edits, movieScale);
        readTable(table);
        return true;
    }

    // An optional opening gap, then one continuous run. Anything more is a cut inside the
    // container, which FFmpeg assembles.
    void readEdits(View list, uint32_t movieScale) {
        const bool wide = list.u8(0) == 1;
        const uint32_t count = list.u32(4);
        const size_t stride = wide ? 20 : 12;
        require(count <= 2 && movieScale, "edited recording");
        edited = count > 0;
        auto rescale = [&](uint64_t ticks) { return int64_t(std::llround(double(ticks) * scale / movieScale)); };
        for (uint32_t i = 0; i < count; ++i) {
            const View entry = list.from(8 + i * stride, stride);
            const uint64_t duration = wide ? entry.u64(0) : entry.u32(0);
            const int64_t start = wide ? int64_t(entry.u64(8)) : int32_t(entry.u32(4));
            require(entry.u32(stride - 4) == 0x10000 && (start >= 0 || (start == -1 && !i && count == 2)), "edited recording");
            if (start < 0) { opening = rescale(duration); continue; }
            require(i + 1 == count, "edited recording");
            shift = opening - start;
            if (duration) endTick = opening + rescale(duration);
        }
    }

    void readTable(View table) {
        View description{}, times{}, offsets{}, chunks{}, sizes{}, places{}, wide{}, sync{};
        bool compact = false;
        table.boxes([&](uint32_t type, View box) {
            if (type == fourcc("stsd")) description = box;
            else if (type == fourcc("stts")) times = box;
            else if (type == fourcc("ctts")) offsets = box;
            else if (type == fourcc("stsc")) chunks = box;
            else if (type == fourcc("stsz")) sizes = box;
            else if (type == fourcc("stz2")) compact = true;
            else if (type == fourcc("stco")) places = box;
            else if (type == fourcc("co64")) wide = box;
            else if (type == fourcc("stss")) sync = box;
        });
        require(description.n && !compact, "unsupported sample table");
        readDescription(description);
        if (!sizes.n) return;
        const uint32_t constant = sizes.u32(4), count = sizes.u32(8);
        require(count <= maxSamples, "recording is too long");
        if (!count) return;
        const View chunkOffsets = wide.n ? wide : places;
        const uint32_t chunkCount = chunkOffsets.u32(4), runs = chunks.u32(4);
        require(runs && chunkCount, "damaged recording index");
        if (!constant) sizes.from(12, size_t(count) * 4);
        chunks.from(8, size_t(runs) * 12);
        chunkOffsets.from(8, size_t(chunkCount) * (wide.n ? 8 : 4));
        samples.resize(count);
        uint32_t next = 0;
        for (uint32_t run = 0; run < runs && next < count; ++run) {
            const uint32_t first = chunks.u32(8 + run * 12), each = chunks.u32(12 + run * 12);
            const uint32_t last = run + 1 < runs ? chunks.u32(20 + run * 12) : chunkCount + 1;
            require(first && first < last && last <= chunkCount + 1 && each && chunks.u32(16 + run * 12) == 1,
                    "unsupported sample table");
            for (uint32_t chunk = first; chunk < last && next < count; ++chunk) {
                uint64_t at = wide.n ? wide.u64(8 + size_t(chunk - 1) * 8) : places.u32(8 + size_t(chunk - 1) * 4);
                for (uint32_t i = 0; i < each && next < count; ++i, ++next) {
                    const uint32_t size = constant ? constant : sizes.u32(12 + size_t(next) * 4);
                    samples[next] = {at, 0, size, !sync.n};
                    at += size;
                }
            }
        }
        require(next == count, "damaged recording index");
        next = 0;
        const uint32_t timed = times.u32(4);
        for (uint32_t i = 0; i < timed && next < count; ++i) {
            const uint32_t n = times.u32(8 + size_t(i) * 8), delta = times.u32(12 + size_t(i) * 8);
            for (uint32_t k = 0; k < n && next < count; ++k, nextDts += delta) samples[next++].pts = nextDts;
        }
        require(next == count, "damaged recording index");
        if (offsets.n) {
            next = 0;
            const uint32_t entries = offsets.u32(4);
            for (uint32_t i = 0; i < entries && next < count; ++i) {
                const uint32_t n = offsets.u32(8 + size_t(i) * 8);
                const int32_t delay = int32_t(offsets.u32(12 + size_t(i) * 8));
                for (uint32_t k = 0; k < n && next < count; ++k) samples[next++].pts += delay;
            }
        }
        if (sync.n) {
            const uint32_t entries = sync.u32(4);
            for (uint32_t i = 0; i < entries; ++i) {
                const uint32_t index = sync.u32(8 + size_t(i) * 4);
                if (index && index <= count) samples[index - 1].sync = true;
            }
        }
    }

    void readDescription(View description) {
        require(description.u32(4) == 1, "recording changes format");
        const View entry = description.from(8, description.u32(8));
        const uint32_t type = entry.u32(4);
        View config{};
        entry.from(86).boxes([&](uint32_t t, View box) {
            if (t == fourcc("avcC") || t == fourcc("hvcC")) config = box;
        });
        if (type == fourcc("avc1") || type == fourcc("avc3")) {
            codec = Codec::H264;
            readAvc(config);
        } else if (type == fourcc("hvc1") || type == fourcc("hev1")) {
            codec = Codec::Hevc;
            readHevc(config);
        } else {
            require(type == fourcc("ap4h") || type == fourcc("ap4x"), "unsupported video codec");
            codec = Codec::ProRes;
            width = codedWidth = entry.u16(32);
            height = codedHeight = entry.u16(34);
        }
        require(width && height && width <= 8192 && height <= 8192 && (codec == Codec::ProRes || (width % 2 == 0 && height % 2 == 0)),
                "unsupported source size");
    }

    View header(View set) {
        headers.insert(headers.end(), {0, 0, 0, 1});
        headers.insert(headers.end(), set.p, set.p + set.n);
        return set;
    }

    void readAvc(View config) {
        require(config.n > 6 && config.u8(0) == 1, "missing AVC configuration");
        lengthSize = (config.u8(4) & 3) + 1;
        size_t at = 5;
        for (int kind = 0; kind < 2; ++kind) {
            const unsigned count = kind ? config.u8(at) : config.u8(at) & 31;
            ++at;
            require(count, "missing AVC parameter sets");
            for (unsigned i = 0; i < count; ++i) {
                const uint16_t size = config.u16(at);
                const View set = header(config.from(at + 2, size));
                if (!kind && !i) readAvcSequence(set);
                at += 2 + size_t(size);
            }
        }
    }

    void readAvcSequence(View set) {
        require(set.n > 4, "damaged parameter set");
        Bits in(set.p + 1, set.n - 1);
        const uint32_t profile = in.read(8);
        in.skip(16);
        in.ue();
        uint32_t chroma = 1;
        if (profile == 100 || profile == 110 || profile == 122 || profile == 244 || profile == 44 || profile == 83 ||
            profile == 86 || profile == 118 || profile == 128 || profile == 138 || profile == 139 || profile == 134) {
            chroma = in.ue();
            if (chroma == 3) in.read();
            require(!in.ue() && !in.ue(), "unsupported bit depth");
            in.read();
            if (in.read()) for (int i = 0; i < (chroma == 3 ? 12 : 8); ++i) {
                if (!in.read()) continue;
                for (int k = 0, last = 8, next = 8; k < (i < 6 ? 16 : 64); ++k) {
                    if (next) next = (last + in.se() + 256) % 256;
                    if (next) last = next;
                }
            }
        }
        require(chroma == 1, "unsupported color sampling");
        in.ue();
        const uint32_t counting = in.ue();
        if (counting == 0) in.ue();
        else if (counting == 1) {
            in.read();
            in.se();
            in.se();
            for (uint32_t i = in.ue(); i--;) in.se();
        }
        in.ue();
        in.read();
        codedWidth = (in.ue() + 1) * 16;
        codedHeight = (in.ue() + 1) * 16;
        require(in.read(), "interlaced video");
        in.read();
        crop(in);
    }

    void readHevc(View config) {
        require(config.n > 23 && config.u8(0) == 1, "missing HEVC configuration");
        lengthSize = (config.u8(21) & 3) + 1;
        bool sequence = false;
        size_t at = 23;
        for (unsigned arrays = config.u8(22); arrays--;) {
            const unsigned type = config.u8(at) & 63, count = config.u16(at + 1);
            at += 3;
            for (unsigned i = 0; i < count; ++i) {
                const uint16_t size = config.u16(at);
                const View set = config.from(at + 2, size);
                if (type >= 32 && type <= 34) header(set);
                if (type == 33 && !sequence) { readHevcSequence(set); sequence = true; }
                at += 2 + size_t(size);
            }
        }
        require(sequence, "missing HEVC parameter sets");
    }

    void readHevcSequence(View set) {
        require(set.n > 4, "damaged parameter set");
        Bits in(set.p + 2, set.n - 2);
        in.skip(4);
        const uint32_t layers = in.read(3);
        topLayer = layers + 1;
        in.skip(1 + 96);
        std::vector<std::pair<bool, bool>> present;
        for (uint32_t i = 0; i < layers; ++i) {
            const bool profile = in.read(), level = in.read();
            present.emplace_back(profile, level);
        }
        if (layers) in.skip(2 * (8 - layers));
        for (const auto& [profile, level] : present) in.skip((profile ? 88 : 0) + (level ? 8 : 0));
        in.ue();
        require(in.ue() == 1, "unsupported color sampling");
        codedWidth = in.ue();
        codedHeight = in.ue();
        crop(in);
        const uint32_t extra = in.ue();
        require((!extra || extra == 2) && in.ue() == extra, "unsupported bit depth");
        depth += extra;
    }

    // Both codecs count the crop in chroma samples.
    void crop(Bits& in) {
        uint32_t left = 0, right = 0, top = 0, bottom = 0;
        if (in.read()) { left = 2 * in.ue(); right = 2 * in.ue(); top = 2 * in.ue(); bottom = 2 * in.ue(); }
        require(codedWidth <= 8192 && codedHeight <= 8192 && left + right < codedWidth && top + bottom < codedHeight,
                "unsupported source size");
        cropX = left;
        cropY = top;
        width = codedWidth - left - right;
        height = codedHeight - top - bottom;
    }

    void readFragment(View moof, uint64_t moofAt) {
        moof.boxes([&](uint32_t type, View traf) {
            if (type != fourcc("traf")) return;
            uint64_t base = moofAt;
            uint32_t duration = defaultDuration, size = defaultSize, flags = defaultFlags;
            bool ours = false;
            uint64_t next = 0;
            traf.boxes([&](uint32_t t, View box) {
                if (t == fourcc("tfhd")) {
                    const uint32_t has = box.u32(0) & 0xffffff;
                    ours = box.u32(4) == track;
                    size_t at = 8;
                    if (has & 1) { base = box.u64(at); at += 8; }
                    if (has & 2) { if (ours) require(box.u32(at) == 1, "recording changes format"); at += 4; }
                    if (has & 8) { duration = box.u32(at); at += 4; }
                    if (has & 16) { size = box.u32(at); at += 4; }
                    if (has & 32) flags = box.u32(at);
                    next = base;
                } else if (ours && t == fourcc("tfdt")) {
                    nextDts = box.u8(0) == 1 ? int64_t(box.u64(4)) : int64_t(box.u32(4));
                } else if (ours && t == fourcc("trun")) {
                    const uint32_t has = box.u32(0) & 0xffffff, count = box.u32(4);
                    size_t at = 8;
                    if (has & 1) { next = base + uint64_t(int64_t(int32_t(box.u32(at)))); at += 4; }
                    uint32_t firstFlags = flags;
                    if (has & 4) { firstFlags = box.u32(at); at += 4; }
                    require(samples.size() + count <= maxSamples, "recording is too long");
                    for (uint32_t i = 0; i < count; ++i) {
                        uint32_t d = duration, n = size, f = i ? flags : firstFlags;
                        int32_t delay = 0;
                        if (has & 0x100) { d = box.u32(at); at += 4; }
                        if (has & 0x200) { n = box.u32(at); at += 4; }
                        if (has & 0x400) { f = box.u32(at); at += 4; }
                        if (has & 0x800) { delay = int32_t(box.u32(at)); at += 4; }
                        samples.push_back({next, nextDts + delay, n, !(f & 0x10000)});
                        next += n;
                        nextDts += d;
                    }
                }
            });
        });
    }

    void finish() {
        order.reserve(samples.size());
        for (uint32_t i = 0; i < samples.size(); ++i) {
            auto& sample = samples[i];
            require(sample.size && sample.size <= 256u << 20 && sample.offset <= file.size() &&
                    sample.size <= file.size() - sample.offset, "recording is truncated");
            sample.pts += shift;
            if (sample.sync || alone()) syncs.push_back(i);
            // Pictures outside the edit are only decoded for the ones that need them.
            if (sample.pts >= opening && sample.pts < endTick) order.push_back(i);
        }
        require(!syncs.empty() && !order.empty(), "no pictures to show");
        auto earlier = [this](uint32_t a, uint32_t b) { return samples[a].pts < samples[b].pts; };
        if (!std::is_sorted(order.begin(), order.end(), earlier)) std::sort(order.begin(), order.end(), earlier);
        for (size_t i = 1; i < order.size(); ++i)
            require(samples[order[i - 1]].pts < samples[order[i]].pts, "two pictures share one time");
        // An edit can begin between two pictures. Players and FFmpeg show the next one at once.
        if (const int64_t late = samples[order.front()].pts - opening; edited && !fragmented && late > 0)
            for (auto& sample : samples) sample.pts -= late;
        const int64_t span = samples[order.back()].pts - samples[order.front()].pts;
        rate = span ? double(order.size() - 1) * scale / double(span) : 30;
        require(rate > 0 && rate < 500, "invalid frame rate");
    }
};
