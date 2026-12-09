// An optional copy candidate. No bytes leave the process until the entire
// selected run is checked. A rejected run goes to the ordinary renderer.
#pragma once
#include <vector>
#include <fcntl.h>
#include <unistd.h>
#include <utility>
#include "SampleIndex.h"

namespace SmartCopy {
using Bytes = std::vector<uint8_t>;
struct Skip {};
static void check(bool valid) {
    if (!valid) throw Skip{};
}

struct Bits {
    uint8_t bytes[128] = {};
    size_t count = 0, pos = 0;
    Bits(const uint8_t *p, size_t size) {
        for (size_t i = 1; i < size && count < sizeof(bytes); ++i) {
            if (i >= 3 && p[i] == 3 && !p[i - 1] && !p[i - 2]) {
                check(i + 1 < size && p[i + 1] < 4);
                continue;
            }
            bytes[count++] = p[i];
        }
    }
    unsigned read(unsigned n = 1) {
        check(n <= 31 && pos + n <= count * 8);
        unsigned v = 0;
        for (unsigned i = 0; i < n; ++i, ++pos) v = (v << 1) | ((bytes[pos / 8] >> (7 - pos % 8)) & 1);
        return v;
    }
    unsigned ue() {
        unsigned z = 0;
        while (!read()) check(++z < 25);
        return (1u << z) - 1 + read(z);
    }
    int se() {
        const int v = (int)ue();
        return v & 1 ? (v + 1) / 2 : -(v / 2);
    }
    void end() { check(read() && count * 8 - pos < 8 && !read((unsigned)(count * 8 - pos))); }
};

// Restricted High-profile, 8-bit 4:2:0, progressive, SDR. Permit only a
// larger decoded-picture buffer and the normal encoder's unspecified
// primaries/transfer for 709 footage. Never copy source VUI into the movie.
struct Config {
    unsigned width, height, frameBits, pocBits, refs, color;
    int initialQP;
    bool deblocking;
    Bytes pps;
    void parse(const uint8_t *s, size_t sn, const uint8_t *p, size_t pn) {
        check(s && p && sn > 3 && sn <= 128 && pn > 1 && pn <= 128 && (s[0] & 96) && (p[0] & 96) &&
              (s[0] & 159) == 7 && (p[0] & 159) == 8);
        Bits b(s, sn);
        check(b.read(8) == 100 && !b.read(8) && b.read(8) == 51 && !b.ue() && b.ue() == 1);
        check(!b.ue() && !b.ue() && !b.read(2)); // no extra bit depth, bypass or custom matrices
        frameBits = b.ue() + 4;
        check(frameBits <= 16 && !b.ue()); // pic_order_cnt_type 0
        pocBits = b.ue() + 4;
        refs = b.ue();
        check(pocBits <= 16 && refs && refs <= 5 && !b.read());
        width = (b.ue() + 1) * 16;
        height = (b.ue() + 1) * 16;
        check(width == 3840 && height == 2160 && b.read(3) == 6); // progressive, direct 8x8, no crop
        check(b.read(4) == 9 && b.read(5) == 21); // VUI, video signal, unspecified format, studio range
        color = b.read(16);
        check((color == 0x0101 || color == 0x0202) && b.read(8) == 1 && !b.read(6));
        b.end();
        Bits q(p, pn);
        check(!q.ue() && !q.ue() && q.read() && !q.read() && !q.ue());
        check(!q.ue() && !q.ue() && !q.read(3)); // one active L0 reference, no weighting
        initialQP = 26 + q.se();
        check(initialQP >= 0 && initialQP <= 51);
        q.se(); // pic_init_qs_minus26
        q.se(); // chroma_qp_index_offset
        deblocking = q.read();
        q.read(); // constrained_intra_pred_flag
        check(!q.read()); // no redundant pictures
        pps.assign(p, p + pn);
    }
    bool accepts(const Config &src) const {
        return pps == src.pps && frameBits == src.frameBits && pocBits == src.pocBits && src.refs == 1 &&
               refs >= src.refs && (color == src.color || (src.color == 0x0101 && color == 0x0202));
    }
};

struct Packet {
    Bytes vcl;
    bool sync;
};

struct Run {
    size_t first = 0;
    Config src{};
    Bytes sps;
    std::vector<Packet> frames;
    unsigned position = 0;

    // The encoder can choose an IDR immediately before our first one. Keep the
    // already validated suffix at its next independent frame, ending at the
    // same resume point. Never start on a dependent picture or a lone IDR.
    bool advanceToNextSync() {
        for (size_t i = 1; i + 1 < frames.size(); ++i) {
            if (!frames[i].sync) continue;
            frames.erase(frames.begin(), frames.begin() + i);
            first += i;
            return true;
        }
        return false;
    }

    void sample(const Bytes &data, bool sync) {
        bool gotSPS = false, gotPPS = false;
        Packet result{{}, sync};
        for (size_t off = 0; off < data.size();) {
            check(off + 5 <= data.size());
            uint32_t n;
            memcpy(&n, data.data() + off, 4);
            n = CFSwapInt32BigToHost(n);
            off += 4;
            check(n && off + n <= data.size());
            const uint8_t *p = data.data() + off;
            const int type = p[0] & 31;
            check(!(p[0] & 128) && result.vcl.empty());
            if (type == 7 || type == 8) {
                const Bytes &set = type == 7 ? sps : src.pps;
                check(sync && n == set.size() && !memcmp(p, set.data(), n));
                if (type == 7) {
                    check(!gotSPS && !gotPPS);
                    gotSPS = true;
                } else {
                    check(gotSPS && !gotPPS);
                    gotPPS = true;
                }
            } else if (type == 6) {
                // Omit unregistered user data. Reject timing, recovery and other SEI.
                Bits sei(p, n);
                check(n <= 128 && sei.read(8) == 5);
                const auto payload = sei.read(8);
                check(payload >= 16 && payload + 3 == sei.count && sei.bytes[sei.count - 1] == 128);
            } else {
                check((p[0] & 96) && type == (sync ? 5 : 1) && (!sync || (gotSPS && gotPPS)));
                Bits h(p, n);
                const unsigned mb = h.ue(), slice = h.ue();
                check(!mb && slice <= 9 && slice % 5 == (sync ? 2 : 0) && !h.ue());
                if (sync) position = 0;
                check(h.read(src.frameBits) == position);
                if (sync) h.ue();
                check(h.read(src.pocBits) == position);
                if (sync)
                    check(!h.read(2)); // never discard prior output or mark long-term
                else {
                    // Every P picture uses just RefPicList0[0]. Default order puts
                    // the preceding reference first even with more retained pictures.
                    // No list reordering, adaptive marking or frame-number wrap.
                    check(!h.read() || !h.ue());
                    check(!h.read(2));
                }
                // Finish the restricted I/P slice header before forwarding it.
                // A valid reference prefix alone can be a truncated picture.
                if (!sync) check(h.ue() <= 2); // cabac_init_idc
                const int qp = src.initialQP + h.se();
                check(qp >= 0 && qp <= 51);
                if (src.deblocking) {
                    const unsigned disable = h.ue();
                    check(disable <= 2);
                    if (disable != 1) {
                        const int a = h.se(), b = h.se();
                        check(a >= -6 && a <= 6 && b >= -6 && b <= 6);
                    }
                }
                while (h.pos % 8) check(h.read()); // cabac_alignment_one_bit
                // Require the arithmetic decoder's nine initialization bits.
                // This checks the start of the payload without decoding it.
                check(h.read(9) < 510);
                ++position;
                result.vcl.assign({0, 0, 0, 1});
                result.vcl.insert(result.vcl.end(), p, p + n);
            }
            off += n;
        }
        check(!result.vcl.empty());
        frames.emplace_back(std::move(result));
    }
};

struct LocalFile {
    int fd;
    explicit LocalFile(NSString *path) : fd(open(path.fileSystemRepresentation, O_RDONLY | O_CLOEXEC | O_NONBLOCK)) {}
    ~LocalFile() {
        if (fd >= 0) close(fd);
    }
};

static void select(Run &run, NSArray *frames, size_t start, size_t end) {
    NSDictionary *layer = [frames[start] firstObject];
    NSString *path = layer[@"path"];
    check(path.isAbsolutePath && [@[ @"mov", @"mp4", @"m4v" ] containsObject:path.pathExtension.lowercaseString]);
    LocalFile file(path);
    struct stat stamp;
    check(file.fd >= 0 && !fstat(file.fd, &stamp) && S_ISREG(stamp.st_mode));
    NSURL *url = [NSURL fileURLWithPath:path];
    AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url
                                            options:@{
                                                AVURLAssetPreferPreciseDurationAndTimingKey : @YES
                                            }];
    NSArray *tracks = [asset tracksWithMediaType:AVMediaTypeVideo];
    AVAssetTrack *track = tracks.firstObject;
    check(tracks.count == 1 && asset.providesPreciseDurationAndTiming && track.canProvideSampleCursors &&
          CGAffineTransformIsIdentity(track.preferredTransform) && track.formatDescriptions.count == 1 &&
          ![track hasMediaCharacteristic:AVMediaCharacteristicContainsAlphaChannel]);
    auto desc = (__bridge CMFormatDescriptionRef)track.formatDescriptions.firstObject;
    check(desc && CMFormatDescriptionGetMediaSubType(desc) == kCMVideoCodecType_H264);
    const auto dimensions = CMVideoFormatDescriptionGetPresentationDimensions(desc, true, true);
    check(dimensions.width == 3840 && dimensions.height == 2160);
    const uint8_t *s = nullptr, *p = nullptr;
    size_t sn = 0, pn = 0, sets = 0;
    int len = 0;
    check(!CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc, 0, &s, &sn, &sets, &len) && sets == 2 &&
          len == 4 && !CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc, 1, &p, &pn, nullptr, nullptr));
    run.src.parse(s, sn, p, pn);
    run.sps.assign(s, s + sn);
    SamplePosition position;
    check(position.locate(track, layer));
    AVSampleCursor *cursor = position.cursor;
    const double anchor = position.anchor, rate = track.nominalFrameRate;
    double previous = -INFINITY;
    size_t total = 0;
    for (size_t i = start; i < end; ++i) @autoreleasepool {
            if (i > start) check([cursor stepInPresentationOrderByCount:1] == 1);
            const double pts = position.time();
            check(std::isfinite(pts) && pts > previous &&
                  CMTimeCompare(cursor.presentationTimeStamp, cursor.decodeTimeStamp) == 0);
            NSDictionary *current = [frames[i] firstObject];
            // Keep the legal prefix. The compositor can hold the final picture
            // when the next packet already belongs to the following scene.
            if (current[@"sourceOut"] && pts >= [current[@"sourceOut"] doubleValue]) break;
            check(fabs(pts - anchor - [current[@"step"] integerValue] / rate) <= .25 / rate + .001);
            previous = pts;
            auto sync = cursor.currentSampleSyncInfo;
            if (run.frames.empty() && !sync.sampleIsFullSync) continue;
            if (run.frames.empty()) run.first = i;
            check(!sync.sampleIsPartialSync && !sync.sampleIsDroppable);
            NSURL *container = cursor.currentChunkStorageURL;
            check(!container || [url isEqual:container]);
            const auto range = cursor.currentSampleStorageRange;
            check(range.offset >= 0 && range.length > 0 && range.length <= 8 * 1024 * 1024 &&
                  range.offset <= stamp.st_size - range.length);
            total += range.length;
            check(total <= 32 * 1024 * 1024);
            Bytes data((size_t)range.length);
            check(pread(file.fd, data.data(), data.size(), range.offset) == range.length);
            run.sample(data, sync.sampleIsFullSync);
        }
    struct stat after;
    check(!stat(path.fileSystemRepresentation, &after) && stamp.st_dev == after.st_dev &&
          stamp.st_ino == after.st_ino && stamp.st_size == after.st_size &&
          stamp.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec &&
          stamp.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec &&
          stamp.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec &&
          stamp.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec);
    // The next cache file may begin in a separate worker. Leave any trailing
    // isolated IDR to the hardware, even at the end of this request.
    // Consecutive IDRs from different encoders may reuse an idr_pic_id.
    while (!run.frames.empty() && run.frames.back().sync) run.frames.pop_back();
    check(run.frames.size() >= 2);
}
} // namespace SmartCopy
