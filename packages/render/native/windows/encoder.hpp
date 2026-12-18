#pragma once
// Compress pictures on the GPU that drew them, so none of them crosses a pipe uncompressed.
// NVIDIA's encoder is driven directly. AMD, Intel and Qualcomm GPUs are reached through the encoder
// that each maker's driver registers with Windows.

#include "compositor.hpp"
#include "../shared/nvenc.hpp"
#include <codecapi.h>
#include <strmif.h>
#include <wrl/implements.h>
#include <future>

class Encoder {
public:
    // Called on another thread, in coding order. The bytes are only valid during the call.
    using Send = Nvenc::Send;
    virtual ~Encoder() = default;
    virtual void begin(Send send) = 0;
    virtual const Target& acquire() = 0;                         // The next surface to draw on.
    virtual void encode(uint32_t picture, bool independent) = 0; // The surface acquired last.
    virtual void finish() = 0;                                   // Returns once every packet is sent.
    virtual bool restart() = 0; // Ready for another movie. False if that takes a new encoder.
};

class NvidiaEncoder final : public Encoder {
public:
    NvidiaEncoder(Device& d, UINT width, UINT height, const EncodeSettings& settings)
        : session(d.gpu.Get(), NV_ENC_DEVICE_TYPE_DIRECTX) {
        session.configure(width, height, settings);
        for (uint32_t i = 0; i < session.delay() + 5; ++i) {
            targets.push_back(Target::encoder(d, width, height));
            session.addInput(targets.back().first.Get(), 0);
        }
    }
    void begin(Send send) override { session.begin(std::move(send)); }
    const Target& acquire() override { return targets[slot = session.acquire()]; }
    void encode(uint32_t picture, bool independent) override { session.encode(slot, picture, independent); }
    void finish() override { session.finish(); }
    bool restart() override { return session.restart(); }

private:
    std::vector<Target> targets;
    Nvenc session; // Last, so it lets go of the surfaces before they are released.
    size_t slot = 0;
};

// The driver's encoder runs on its own: it says when it wants a picture and when it has a packet.
class DriverEncoder final : public Encoder {
public:
    DriverEncoder(Device& device, UINT width, UINT height, const EncodeSettings& settings)
        : d(device), width(width), height(height), settings(settings) {
        load();
        ComPtr<IMFAttributes> attributes;
        checked(encoder->GetAttributes(&attributes), "encoder settings");
        checked(attributes->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE), "encoder settings");
        checked(encoder.As(&events), "encoder events");
        UINT token = 0;
        checked(MFCreateDXGIDeviceManager(&token, &manager), "video device");
        checked(manager->ResetDevice(d.gpu.Get(), token), "video device");
        checked(encoder->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(manager.Get())), "GPU encoding");
        if (FAILED(encoder->GetStreamIDs(1, &input, 1, &output))) input = output = 0;
        configure();
        ComPtr<IMFAttributes> surfaces;
        if (SUCCEEDED(encoder->GetInputStreamAttributes(input, &surfaces))) surfaces->GetUINT32(MF_SA_D3D11_BINDFLAGS, &extra);
        checked(encoder->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0), "start encoder");
        checked(encoder->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0), "start encoder");
        listener = std::thread([this] { listen(); });
    }
    ~DriverEncoder() override {
        {
            std::lock_guard<std::mutex> lock(shared->mutex);
            closing = true;
        }
        encoder->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        encoder->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
        activation->ShutdownObject(); // Ends the wait for the next event.
        listener.join();
    }

    void begin(Send to) override {
        std::lock_guard<std::mutex> lock(shared->mutex);
        send = std::move(to);
    }

    const Target& acquire() override {
        std::unique_lock<std::mutex> lock(shared->mutex);
        // How many pictures a driver keeps is its own business. Add surfaces for as long as it asks.
        shared->changed.wait(lock, [this] { return shared->failure || !shared->unused.empty() || (wanted && targets.size() < 64); });
        if (shared->failure) std::rethrow_exception(shared->failure);
        if (shared->unused.empty()) {
            targets.push_back(Target::encoder(d, width, height, extra));
            shared->unused.push_back(targets.size() - 1);
        }
        slot = shared->unused.front();
        shared->unused.pop_front();
        return targets[slot];
    }

    void encode(uint32_t picture, bool independent) override {
        ComPtr<IMFTrackedSample> lent;
        checked(MFCreateTrackedSample(&lent), "hand over a picture");
        ComPtr<IMFSample> sample;
        checked(lent.As(&sample), "hand over a picture");
        ComPtr<IMFMediaBuffer> buffer;
        checked(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), targets[slot].first.Get(), 0, FALSE, &buffer), "hand over a picture");
        ComPtr<IMF2DBuffer> rows;
        DWORD bytes = 0;
        if (SUCCEEDED(buffer.As(&rows)) && SUCCEEDED(rows->GetContiguousLength(&bytes))) buffer->SetCurrentLength(bytes);
        checked(sample->AddBuffer(buffer.Get()), "hand over a picture");
        checked(sample->SetSampleTime(clock(picture)), "hand over a picture");
        checked(sample->SetSampleDuration(clock(picture + 1) - clock(picture)), "hand over a picture");
        const auto returned = Microsoft::WRL::Make<Returned>();
        require(returned != nullptr, "hand over a picture");
        returned->shared = shared;
        returned->slot = slot;
        checked(lent->SetAllocator(returned.Get(), nullptr), "hand over a picture");
        {
            std::unique_lock<std::mutex> lock(shared->mutex);
            shared->changed.wait(lock, [this] { return shared->failure || wanted; });
            if (shared->failure) std::rethrow_exception(shared->failure);
            --wanted;
            if (independent) cuts.push_back(picture);
        }
        if (independent) set(CODECAPI_AVEncVideoForceKeyFrame, number(1), "independent pictures");
        checked(encoder->ProcessInput(input, sample.Get(), 0), "encode a picture");
    }

    void finish() override {
        checked(encoder->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0), "finish the movie");
        checked(encoder->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0), "finish the movie");
        std::unique_lock<std::mutex> lock(shared->mutex);
        shared->changed.wait(lock, [this] { return shared->failure || drained; });
        if (shared->failure) std::rethrow_exception(shared->failure);
    }

    // Every picture has a fixed quality, so nothing about the last movie can change the next one.
    bool restart() override {
        checked(encoder->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0), "restart encoder");
        {
            std::lock_guard<std::mutex> lock(shared->mutex);
            wanted = next = 0;
            drained = false;
            cuts.clear();
        }
        checked(encoder->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0), "restart encoder");
        return true;
    }

private:
    // Outlives the encoder, because a driver may return a surface late.
    struct Shared {
        std::mutex mutex;
        std::condition_variable changed;
        std::deque<size_t> unused;
        std::exception_ptr failure;
    };
    struct Returned : Microsoft::WRL::RuntimeClass<Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>, IMFAsyncCallback> {
        std::shared_ptr<Shared> shared;
        size_t slot = 0;
        STDMETHODIMP GetParameters(DWORD*, DWORD*) override { return E_NOTIMPL; }
        STDMETHODIMP Invoke(IMFAsyncResult*) override {
            {
                std::lock_guard<std::mutex> lock(shared->mutex);
                shared->unused.push_back(slot);
            }
            shared->changed.notify_all();
            return S_OK;
        }
    };

    Device& d;
    const UINT width, height;
    const EncodeSettings settings;
    ComPtr<IMFActivate> activation;
    ComPtr<IMFTransform> encoder;
    ComPtr<IMFMediaEventGenerator> events;
    ComPtr<ICodecAPI> codec;
    ComPtr<IMFDXGIDeviceManager> manager;
    DWORD input = 0, output = 0;
    UINT32 extra = 0;
    std::vector<BYTE> headers, packet;
    std::deque<Target> targets; // A deque, so adding one never moves the one being drawn on.
    size_t slot = 0;

    const std::shared_ptr<Shared> shared = std::make_shared<Shared>();
    uint32_t wanted = 0, next = 0; // Pictures asked for, and the one whose packet comes next.
    std::deque<uint32_t> cuts;     // Pictures that must not depend on earlier ones.
    bool drained = false, closing = false;
    Send send;
    std::thread listener;

    LONGLONG clock(uint32_t picture) const { return LONGLONG(std::llround(picture * 1e7 * settings.ticks / settings.scale)); }

    static VARIANT number(ULONG value) {
        VARIANT v{};
        v.vt = VT_UI4;
        v.ulVal = value;
        return v;
    }
    static VARIANT wide(uint64_t value) {
        VARIANT v{};
        v.vt = VT_UI8;
        v.ullVal = value;
        return v;
    }
    static VARIANT flag(bool value) {
        VARIANT v{};
        v.vt = VT_BOOL;
        v.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
        return v;
    }
    bool set(const GUID& setting, VARIANT value, const char* needed = nullptr) {
        const HRESULT hr = codec->SetValue(&setting, &value);
        if (needed) checked(hr, needed);
        return SUCCEEDED(hr);
    }

    void load() {
        const MFT_REGISTER_TYPE_INFO from{MFMediaType_Video, MFVideoFormat_NV12}, to{MFMediaType_Video, MFVideoFormat_H264};
        IMFActivate** list = nullptr;
        UINT32 count = 0;
        checked(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, &from, &to, &list, &count),
                "find a video encoder");
        wchar_t maker[24];
        swprintf_s(maker, L"VEN_%04X", d.maker);
        for (UINT32 i = 0; i < count; ++i) {
            ComPtr<IMFActivate> found;
            found.Attach(list[i]);
            wchar_t id[64]{};
            // A picture cannot move to another GPU, so only this one's own encoder will do.
            if (!encoder && SUCCEEDED(found->GetString(MFT_ENUM_HARDWARE_VENDOR_ID_Attribute, id, 64, nullptr)) && !_wcsicmp(id, maker) &&
                SUCCEEDED(found->ActivateObject(IID_PPV_ARGS(&encoder)))) activation = found;
        }
        CoTaskMemFree(list);
        require(encoder, "this GPU's driver has no H.264 encoder");
        checked(encoder.As(&codec), "encoder settings");
    }

    void describe(IMFMediaType* type, const GUID& format) {
        checked(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "encoded format");
        checked(type->SetGUID(MF_MT_SUBTYPE, format), "encoded format");
        checked(MFSetAttributeSize(type, MF_MT_FRAME_SIZE, width, height), "encoded format");
        checked(MFSetAttributeRatio(type, MF_MT_FRAME_RATE, settings.scale, settings.ticks), "encoded format");
        checked(MFSetAttributeRatio(type, MF_MT_PIXEL_ASPECT_RATIO, 1, 1), "encoded format");
        checked(type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive), "encoded format");
        checked(type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709), "encoded format");
        checked(type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235), "encoded format");
    }

    void configure() {
        // Several drivers read these only when the format is chosen, so they come first.
        set(CODECAPI_AVEncCommonRateControlMode, number(eAVEncCommonRateControlMode_Quality), "constant quality");
        // The general scale from 0 to 100 means something else to every driver. A quantizer does not,
        // so a driver without one cannot promise a quality and FFmpeg encodes instead.
        const uint64_t level = uint64_t(std::lround(settings.quality));
        set(CODECAPI_AVEncVideoEncodeQP, wide(level), "constant quality");
        set(CODECAPI_AVEncVideoEncodeFrameTypeQP, wide(level | level << 16 | level << 32));
        set(CODECAPI_AVEncMPVGOPSize, number(settings.interval), "independent pictures");
        set(CODECAPI_AVEncMPVDefaultBPictureCount, number(0));
        set(CODECAPI_AVEncCommonQualityVsSpeed, number((settings.preset - 1) * 100 / 6));
        set(CODECAPI_AVLowLatencyMode, flag(settings.lowLatency));
        set(CODECAPI_AVEncH264CABACEnable, flag(true));

        ComPtr<IMFMediaType> type;
        checked(MFCreateMediaType(&type), "encoded format");
        describe(type.Get(), MFVideoFormat_H264);
        checked(type->SetUINT32(MF_MT_AVG_BITRATE, UINT32(std::min(2e8, .2 * width * height * settings.scale / settings.ticks))), "encoded format");
        checked(type->SetUINT32(MF_MT_MPEG2_PROFILE, settings.lowLatency ? eAVEncH264VProfile_Main : eAVEncH264VProfile_High), "encoded format");
        checked(encoder->SetOutputType(output, type.Get(), 0), "encoded format");
        checked(MFCreateMediaType(&type), "encoder input");
        describe(type.Get(), MFVideoFormat_NV12);
        checked(encoder->SetInputType(input, type.Get(), 0), "encoder input");
    }

    void listen() {
        try {
            for (;;) {
                ComPtr<IMFMediaEvent> event;
                HRESULT hr = events->GetEvent(0, &event);
                {
                    std::lock_guard<std::mutex> lock(shared->mutex);
                    if (closing) return;
                }
                checked(hr, "encoder events");
                MediaEventType kind = MEUnknown;
                checked(event->GetType(&kind), "encoder events");
                checked(event->GetStatus(&hr), "encoder events");
                checked(hr, "encode");
                if (kind == METransformHaveOutput) collect();
                else if (kind == METransformNeedInput || kind == METransformDrainComplete) {
                    std::lock_guard<std::mutex> lock(shared->mutex);
                    if (kind == METransformNeedInput) ++wanted;
                    else drained = true;
                }
                shared->changed.notify_all();
            }
        } catch (...) {
            std::lock_guard<std::mutex> lock(shared->mutex);
            shared->failure = std::current_exception();
        }
        shared->changed.notify_all();
    }

    void collect() {
        MFT_OUTPUT_STREAM_INFO info{};
        checked(encoder->GetOutputStreamInfo(output, &info), "read a packet");
        MFT_OUTPUT_DATA_BUFFER result{};
        result.dwStreamID = output;
        ComPtr<IMFSample> sample;
        if (!(info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES))) {
            ComPtr<IMFMediaBuffer> room;
            checked(MFCreateMemoryBuffer(std::max<DWORD>(info.cbSize, width * height * 2), &room), "read a packet");
            checked(MFCreateSample(&sample), "read a packet");
            checked(sample->AddBuffer(room.Get()), "read a packet");
            result.pSample = sample.Get();
        }
        DWORD status = 0;
        const HRESULT hr = encoder->ProcessOutput(0, 1, &result, &status);
        if (result.pEvents) result.pEvents->Release();
        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            ComPtr<IMFMediaType> type;
            checked(encoder->GetOutputAvailableType(output, 0, &type), "encoded format");
            checked(encoder->SetOutputType(output, type.Get(), 0), "encoded format");
            return;
        }
        checked(hr, "read a packet");
        if (!sample) sample.Attach(result.pSample);
        LONGLONG time = 0;
        checked(sample->GetSampleTime(&time), "read a packet");
        ComPtr<IMFMediaBuffer> buffer;
        checked(sample->ConvertToContiguousBuffer(&buffer), "read a packet");
        BYTE* data = nullptr;
        DWORD size = 0;
        checked(buffer->Lock(&data, nullptr, &size), "read a packet");
        try { deliver(uint32_t(std::llround(double(time) * settings.scale / (1e7 * settings.ticks))), data, size); }
        catch (...) { buffer->Unlock(); throw; }
        buffer->Unlock();
    }

    // Nothing about a driver is taken on trust: one packet for each picture, in order, and a cut
    // starts with a picture that stands alone.
    void deliver(uint32_t picture, const BYTE* data, DWORD size) {
        bool independent = false, described = false;
        const DWORD zeros = size > 3 && !data[0] && !data[1] ? (data[2] == 1 ? 3u : !data[2] && data[3] == 1 ? 4u : 0u) : 0u;
        require(zeros, "unexpected packet format");
        for (DWORD i = 0; i + 3 < size; ++i) {
            if (data[i] || data[i + 1] || data[i + 2] != 1) continue;
            const int type = data[i + 3] & 31;
            described |= type == 7;
            independent |= type == 5;
            if (type == 1 || type == 5) break;
        }
        bool cut = false;
        {
            std::lock_guard<std::mutex> lock(shared->mutex);
            require(picture == next++, "the encoder changed the order of the pictures");
            if (!cuts.empty() && cuts.front() == picture) {
                cuts.pop_front();
                cut = true;
            }
        }
        require(independent || !cut, "the encoder ignored a cut");
        packet.clear();
        if (independent && !described) {
            if (headers.empty()) {
                ComPtr<IMFMediaType> type;
                UINT32 length = 0;
                checked(encoder->GetOutputCurrentType(output, &type), "encoded format");
                checked(type->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &length), "encoded format");
                headers.resize(length);
                checked(type->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, headers.data(), length, nullptr), "encoded format");
            }
            packet = headers;
        } else if (zeros == 3) packet.push_back(0);
        if (packet.empty()) return send(picture, data, size);
        packet.insert(packet.end(), data, data + size);
        send(picture, packet.data(), uint32_t(packet.size()));
    }
};
