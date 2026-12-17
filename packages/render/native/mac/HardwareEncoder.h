// One hardware session can feed several independent cached sections. Send
// ordered H.264 or HEVC access units to the existing muxer on the same picture clock.
#import <VideoToolbox/VideoToolbox.h>
#include <map>
#include <mutex>
#include <vector>
#include "SmartCopy.h"

class HardwareEncoder {
    VTCompressionSessionRef session = nullptr;
    std::mutex gate;
    std::map<size_t, id> pending;
    size_t submitted = 0, written = 0;
    bool failed = false, hevc = false;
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
        if (first && (hevc || !boundaries.empty())) require(idr, @"Missing IDR at section boundary");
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
                              CMTimeMultiply(duration, (int32_t)frame)) == 0, @"Incorrect AVC frame time");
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
            @try { writer.receive(reinterpret_cast<uintptr_t>(frame), sample); }
            @catch (NSException *error) {
                fprintf(stderr, "%s\n", error.reason.UTF8String);
                writer.failed = true;
            }
        }
    }
public:
    ~HardwareEncoder() {
        if (session) {
            VTCompressionSessionInvalidate(session);
            CFRelease(session);
        }
    }
    void start(int w, int h, NSDictionary *settings, NSUInteger count) {
        NSString *transfer = settings[@"transfer"];
        hevc = transfer != nil;
        if (hevc) require([transfer isEqual:@"hlg"] || [transfer isEqual:@"pq"], @"Invalid HDR transfer");
        copyMode = !hevc && settings[@"copy"] == (__bridge id)kCFBooleanTrue;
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
        duration = CMTimeMake(ticks, scale);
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
            properties[(id)kVTCompressionPropertyKey_ExpectedFrameRate] = @((double)scale/ticks);
            properties[(id)kVTCompressionPropertyKey_Quality] = settings[@"quality"];
            properties[(id)kVTCompressionPropertyKey_YCbCrMatrix] = (id)kCVImageBufferYCbCrMatrix_ITU_R_709_2;
        }
        require(!VTSessionSetProperties(session, (__bridge CFDictionaryRef)properties) &&
                !VTCompressionSessionPrepareToEncodeFrames(session), @"Cannot configure the video encoder");
    }
    CVPixelBufferRef surface() {
        CVPixelBufferRef pixel = nullptr;
        auto pool = VTCompressionSessionGetPixelBufferPool(session);
        require(pool && !CVPixelBufferPoolCreatePixelBuffer(nullptr, pool, &pixel), @"No available encoder surface");
        return pixel;
    }
    void encode(CVPixelBufferRef pixel) {
        auto pts = CMTimeMultiply(duration, (int32_t)submitted);
        NSDictionary *options = boundary(submitted) ? @{(id)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES} : nil;
        require(!VTCompressionSessionEncodeFrame(session, pixel, pts, duration, (__bridge CFDictionaryRef)options,
                reinterpret_cast<void *>(submitted), nullptr),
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
    void finish() {
        require(!VTCompressionSessionCompleteFrames(session, kCMTimeInvalid), @"Cannot drain the video encoder");
        std::lock_guard<std::mutex> lock(gate);
        require(!failed && pending.empty() && written == submitted, @"The video encoder dropped a frame");
    }
};
