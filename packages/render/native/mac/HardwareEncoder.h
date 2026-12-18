// One hardware session can feed several independent cached sections. Send
// ordered H.264 or HEVC access units to the existing muxer on the same picture clock.
// Opening a session and encoding its first picture takes 40 ms for a preview and over 100 ms in 4K, against 2 to 20 for
// any later picture. So it opens beside the first read, with a blank picture, and stays open for the next preview.
#import <VideoToolbox/VideoToolbox.h>
#include <map>
#include <mutex>
#include <vector>
#include "SmartCopy.h"

class HardwareEncoder {
    VTCompressionSessionRef session = nullptr;
    NSDictionary *opened = nil;
    dispatch_group_t opening = dispatch_group_create();
    NSException *refused = nil;
    size_t clock = 0; // Pictures this session was given before the present request.
    std::mutex gate;
    std::map<size_t, id> pending;
    size_t submitted = 0, written = 0;
    bool failed = false, hevc = false, kept = false;
    bool copyMode = false, compatible = false, lastIDR = false;
    SmartCopy::Config target{};
    uint32_t copied = 0;
    CMTime duration = kCMTimeInvalid;
    // The submitter adds a resume boundary only after draining all callbacks.
    // Both cursors advance together while copied pictures are written.
    std::vector<uint8_t> boundaries, headers;

    bool boundary(size_t index) const {
        return index < boundaries.size() && boundaries[index];
    }

    void picture(CMSampleBufferRef sample) {
        auto desc = CMSampleBufferGetFormatDescription(sample);
        auto data = CMSampleBufferGetDataBuffer(sample);
        require(desc && data, @"Missing AVC picture");
        const uint8_t prefix[] = {0,0,0,1};
        std::vector<uint8_t> bytes;
        size_t sets = 0;
        int lengthSize = 0;
        auto parameterSet = hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex
                                 : CMVideoFormatDescriptionGetH264ParameterSetAtIndex;
        require(!parameterSet(desc, 0, nullptr, nullptr, &sets, &lengthSize)
                && sets >= 2 && lengthSize == 4, @"Invalid video configuration");
        const bool first = !written || boundary(written);
        if (first) {
            bool vps = false, sps = false, pps = false;
            for (size_t i = 0; i < sets; ++i) {
                const uint8_t *set = nullptr;
                size_t size = 0;
                require(!parameterSet(desc, i, &set, &size, nullptr, nullptr)
                        && set && size, @"Cannot read video headers");
                const unsigned type = hevc ? (set[0] >> 1) & 63 : set[0] & 31;
                vps |= type == 32;
                sps |= type == (hevc ? 33 : 7);
                pps |= type == (hevc ? 34 : 8);
                bytes.insert(bytes.end(), prefix, prefix+4);
                bytes.insert(bytes.end(), set, set+size);
            }
            // Every cache file needs its own SPS and PPS. A stream-copy join
            // uses the first file's configuration, so reject a format change.
            require(sps && pps && (!hevc || vps), @"Incomplete video parameter sets");
            if (!written && !boundaries.empty()) headers = bytes;
            if (copyMode && !written && sets==2) {
                const uint8_t *s=nullptr, *p=nullptr;
                size_t sn=0,pn=0;
                if (!CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc,0,&s,&sn,nullptr,nullptr) &&
                    !CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc,1,&p,&pn,nullptr,nullptr)) {
                    try { target.parse(s,sn,p,pn); compatible=true; } catch (SmartCopy::Skip) {}
                }
            }
            if (written) require(headers == bytes, @"AVC format changed at section boundary");
        }
        const size_t offset = bytes.size(), length = CMBlockBufferGetDataLength(data);
        bytes.resize(offset+length);
        require(length && !CMBlockBufferCopyDataBytes(data, 0, length, bytes.data()+offset), @"Cannot read AVC sample");
        bool idr = false;
        for (size_t p = offset; p < bytes.size();) {
            require(p+4 <= bytes.size(), @"Missing AVC length");
            uint32_t n = 0;
            memcpy(&n, bytes.data()+p, 4);
            n = CFSwapInt32BigToHost(n);
            require(n && p+4+n <= bytes.size(), @"Truncated video picture");
            // ForceKeyFrame is only a request. An intra picture without an
            // IDR cannot guarantee that later pictures ignore the prior file.
            const uint8_t type = hevc ? (bytes[p+4] >> 1) & 63 : bytes[p+4] & 31;
            if (hevc ? (type == 19 || type == 20) : type == 5) {
                idr = true;
                if (copyMode && compatible && first) {
                    // A fresh IDR must not discard the prior run's pending output.
                    try {
                        SmartCopy::Bits h(bytes.data()+p+4,n);
                        const unsigned mb = h.ue(), type = h.ue();
                        SmartCopy::check(!mb && type <= 9 && type % 5 == 2 && !h.ue() && !h.read(target.frameBits));
                        h.ue();
                        SmartCopy::check(!h.read(target.pocBits) && !h.read());
                    } catch (SmartCopy::Skip) {
                        require(!copied, @"Unsafe resume after copied AVC pictures");
                        compatible=false;
                    }
                }
            }
            memcpy(bytes.data()+p, prefix, 4);
            p += 4+n;
        }
        if (first) require(idr, @"Missing IDR at section boundary");
        lastIDR=idr;
        uint32_t lengthOut = (uint32_t)bytes.size();
        writeBytes(&lengthOut, 4);
        writeBytes(bytes.data(), lengthOut);
        fflush(stdout);
        ++written;
    }
    // Reordering is disabled in the bitstream. If callbacks reach the gate
    // out of order, hold only a small window of verified samples under ARC.
    // A missing or mistimed picture must still fail the whole session.
    void receive(size_t frame, CMSampleBufferRef sample) {
        require(frame >= written && frame - written <= 16, @"Unexpected AVC frame number");
        require(CMTimeCompare(CMSampleBufferGetPresentationTimeStamp(sample),
                              CMTimeMultiply(duration, (int32_t)(clock + frame))) == 0, @"Incorrect AVC frame time");
        if (frame != written || !pending.empty()) {
            const auto decode = CMSampleBufferGetDecodeTimeStamp(sample);
            require(!CMTIME_IS_VALID(decode) || !CMTimeCompare(decode, CMSampleBufferGetPresentationTimeStamp(sample)),
                    @"Cannot reorder AVC pictures with a different decode clock");
        }
        if (frame != written) {
            require(pending.emplace(frame, (__bridge id)sample).second, @"Duplicate AVC frame");
            return;
        }
        picture(sample);
        while (!pending.empty() && pending.begin()->first == written) {
            picture((__bridge CMSampleBufferRef)pending.begin()->second);
            pending.erase(pending.begin());
        }
    }
    static void output(void *context, void *frame, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
        @autoreleasepool {
            auto &writer = *static_cast<HardwareEncoder *>(context);
            std::lock_guard<std::mutex> lock(writer.gate);
            if (writer.failed) return;
            if (status || !sample || (flags & kVTEncodeInfo_FrameDropped)) { writer.failed = true; return; }
            if (frame == blank) return;
            @try { writer.receive(reinterpret_cast<uintptr_t>(frame) - 1, sample); }
            @catch (NSException *error) {
                fprintf(stderr, "%s\n", error.reason.UTF8String);
                writer.failed = true;
            }
        }
    }
    static constexpr void *blank = nullptr;
    // A session can end while it waits for the next request, as when the Mac sleeps.
    bool alive() const {
        CFTypeRef waiting = nullptr;
        const bool result = session && !VTSessionCopyProperty(session, kVTCompressionPropertyKey_NumberOfPendingFrames, nullptr, &waiting);
        if (waiting) CFRelease(waiting);
        return result;
    }
    void ready() {
        dispatch_group_wait(opening, DISPATCH_TIME_FOREVER);
        if (refused) @throw refused;
    }
public:
    ~HardwareEncoder() { close(); }
    void close() {
        dispatch_group_wait(opening, DISPATCH_TIME_FOREVER);
        if (session) {
            VTCompressionSessionInvalidate(session);
            CFRelease(session);
        }
        session = nullptr;
        opened = nil;
    }
    void start(int w, int h, NSDictionary *settings, NSUInteger count) {
        NSString *transfer = settings[@"transfer"];
        hevc = transfer != nil;
        if (hevc) require([transfer isEqual:@"hlg"] || [transfer isEqual:@"pq"], @"Invalid HDR transfer");
        copyMode = !hevc && settings[@"copy"] == (__bridge id)kCFBooleanTrue;
        const size_t before = clock + submitted;
        submitted = written = 0;
        copied = 0;
        compatible = lastIDR = false;
        boundaries.clear();
        headers.clear();
        NSArray *cuts = settings[@"boundaries"];
        require(!cuts || ([cuts isKindOfClass:NSArray.class] && cuts.count < count), @"Invalid AVC boundaries");
        if (copyMode || cuts.count) {
            boundaries.resize(count);
            NSUInteger previous = 0;
            for (NSNumber *cut in cuts) {
                require([cut isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)cut) != CFBooleanGetTypeID(),
                        @"Expected an AVC boundary frame number");
                double index = cut.doubleValue;
                require(index > previous && index < count && std::floor(index) == index, @"Invalid AVC boundary frame");
                previous = (NSUInteger)index;
                boundaries[previous] = 1;
            }
        }
        int scale = [settings[@"scale"] intValue], ticks = [settings[@"ticks"] intValue];
        require(scale > 0 && ticks > 0, @"Invalid video clock");
        // Waiting, a session holds 60 MB for a 540p preview and 800 MB in 4K, whose requests are few and long. HDR keeps to
        // a bitrate, so every request needs a session of its own.
        kept = !hevc && w * h <= 1920 * 1080;
        NSMutableDictionary *wanted = [settings mutableCopy];
        [wanted removeObjectsForKeys:@[@"boundaries", @"copy", @"planar"]];
        wanted[@"size"] = @[@(w), @(h)];
        if (alive() && [opened isEqual:wanted] && before < 1 << 30) { clock = before; return; }
        close();
        opened = wanted;
        duration = CMTimeMake(ticks, scale);
        clock = !hevc; // The blank picture, which HDR's bitrate would count.
        dispatch_group_async(opening, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            @try { this->open(w, h, settings); }
            @catch (NSException *error) { this->refused = error; }
        });
    }
private:
    void open(int w, int h, NSDictionary *settings) {
        NSString *transfer = settings[@"transfer"];
        NSDictionary *hardware = @{(id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES};
        NSDictionary *input = @{
            (id)kCVPixelBufferPixelFormatTypeKey: @(hevc ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
            (id)kCVPixelBufferMetalCompatibilityKey:@YES, (id)kCVPixelBufferIOSurfacePropertiesKey:@{},
        };
        require(!VTCompressionSessionCreate(nullptr, w, h, hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
            (__bridge CFDictionaryRef)hardware, (__bridge CFDictionaryRef)input, nullptr, output, this, &session),
            @"Cannot open the hardware video encoder");
        NSMutableDictionary *properties = [@{
            (id)kVTCompressionPropertyKey_AllowFrameReordering: @NO,
            (id)kVTCompressionPropertyKey_RealTime: @NO,
            (id)kVTCompressionPropertyKey_MaxKeyFrameInterval: settings[@"interval"],
        } mutableCopy];
        if (hevc) {
            require([settings[@"bitrate"] intValue] > 0, @"Invalid HEVC bitrate");
            // Match hevc_videotoolbox's square-pixel, automatic level selection
            // so that FFmpeg-rendered sections share the same parameter sets.
            properties[(id)kVTCompressionPropertyKey_PixelAspectRatio] = @{
                (id)kCMFormatDescriptionKey_PixelAspectRatioHorizontalSpacing: @1,
                (id)kCMFormatDescriptionKey_PixelAspectRatioVerticalSpacing: @1,
            };
            properties[(id)kVTCompressionPropertyKey_ProfileLevel] = (id)kVTProfileLevel_HEVC_Main10_AutoLevel;
            properties[(id)kVTCompressionPropertyKey_AverageBitRate] = settings[@"bitrate"];
            properties[(id)kVTCompressionPropertyKey_ColorPrimaries] = (id)kCVImageBufferColorPrimaries_ITU_R_2020;
            properties[(id)kVTCompressionPropertyKey_YCbCrMatrix] = (id)kCVImageBufferYCbCrMatrix_ITU_R_2020;
            properties[(id)kVTCompressionPropertyKey_TransferFunction] = [transfer isEqual:@"hlg"]
                ? (id)kCVImageBufferTransferFunction_ITU_R_2100_HLG : (id)kCVImageBufferTransferFunction_SMPTE_ST_2084_PQ;
        } else {
            properties[(id)kVTCompressionPropertyKey_ProfileLevel] = (id)kVTProfileLevel_H264_High_AutoLevel;
            properties[(id)kVTCompressionPropertyKey_ExpectedFrameRate] = @([settings[@"scale"] doubleValue]/[settings[@"ticks"] doubleValue]);
            properties[(id)kVTCompressionPropertyKey_Quality] = settings[@"quality"];
            properties[(id)kVTCompressionPropertyKey_YCbCrMatrix] = (id)kCVImageBufferYCbCrMatrix_ITU_R_709_2;
        }
        require(!VTSessionSetProperties(session, (__bridge CFDictionaryRef)properties) &&
                !VTCompressionSessionPrepareToEncodeFrames(session), @"Cannot configure the video encoder");
        if (hevc) return;
        CVPixelBufferRef pixel = surfaceNow();
        CVPixelBufferLockBaseAddress(pixel, 0);
        for (size_t plane = 0; plane < 2; ++plane)
            memset(CVPixelBufferGetBaseAddressOfPlane(pixel, plane), plane ? 128 : 16,
                   CVPixelBufferGetBytesPerRowOfPlane(pixel, plane) * CVPixelBufferGetHeightOfPlane(pixel, plane));
        CVPixelBufferUnlockBaseAddress(pixel, 0);
        const auto status = VTCompressionSessionEncodeFrame(session, pixel, kCMTimeZero, duration, nullptr, blank, nullptr);
        CVPixelBufferRelease(pixel);
        require(!status, @"The video encoder refused a frame");
    }
    CVPixelBufferRef surfaceNow() {
        CVPixelBufferRef pixel = nullptr;
        auto pool = VTCompressionSessionGetPixelBufferPool(session);
        require(pool && !CVPixelBufferPoolCreatePixelBuffer(nullptr, pool, &pixel), @"No available encoder surface");
        return pixel;
    }
public:
    CVPixelBufferRef surface() {
        ready();
        return surfaceNow();
    }
    void encode(CVPixelBufferRef pixel) {
        ready();
        auto pts = CMTimeMultiply(duration, (int32_t)(clock + submitted));
        NSDictionary *options = (clock && !submitted) || boundary(submitted) ? @{(id)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES} : nil;
        require(!VTCompressionSessionEncodeFrame(session, pixel, pts, duration, (__bridge CFDictionaryRef)options,
                reinterpret_cast<void *>(submitted + 1), nullptr),
                @"The video encoder refused a frame");
        ++submitted;
    }
    bool sectionStart(size_t i) const { return !i || boundary(i); }
    uint32_t copiedFrames() const { return copied; }
    enum class Insertion { Copied, AdjacentIDR, Rejected };
    Insertion insert(const SmartCopy::Run &run) {
        finish();
        if (!compatible || !target.accepts(run.src) || submitted != run.first) return Insertion::Rejected;
        if (lastIDR) return Insertion::AdjacentIDR;
        require(run.frames.size() <= boundaries.size() - submitted, @"Invalid AVC copy count");
        for (const auto &packet : run.frames) {
            // Every new GOP is independently decodable under the one encoder
            // configuration used by all adjacent cache files.
            const uint32_t length=(uint32_t)(packet.vcl.size() + (packet.sync ? headers.size() : 0));
            writeBytes(&length,4);
            if (packet.sync) writeBytes(headers.data(),headers.size());
            writeBytes(packet.vcl.data(),packet.vcl.size());
            fflush(stdout);
            ++submitted; ++written; ++copied;
            lastIDR=packet.sync;
        }
        if (submitted < boundaries.size()) boundaries[submitted] = 1;
        return Insertion::Copied;
    }
    // Between requests.
    void rest() { if (!kept) close(); }
    void finish() {
        ready();
        require(!VTCompressionSessionCompleteFrames(session, kCMTimeInvalid), @"Cannot drain the video encoder");
        std::lock_guard<std::mutex> lock(gate);
        require(!failed && pending.empty() && written == submitted, @"The video encoder dropped a frame");
    }
};
