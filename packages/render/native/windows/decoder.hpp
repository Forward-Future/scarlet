#pragma once
// Windows' own H.264 and HEVC decoders on the GPU. We give them exactly the coded pictures we want,
// so nothing depends on how a Windows release reads MP4 files.

#include "device.hpp"
#include "../shared/prores.hpp"
#include "../shared/reader.hpp"
#include <codecapi.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include <map>

// A finished picture: one slice of a texture. Holding it keeps its decoder from writing over it.
struct Surface {
    ComPtr<IMFSample> sample;
    std::shared_ptr<char> lease;
    ComPtr<ID3D11Texture2D> texture;
    UINT slice = 0, width = 0, height = 0;         // The texture's size, which can exceed the picture's.
    ComPtr<ID3D11ShaderResourceView> luma, chroma; // A graphic has everything in the first.
    bool graphic = false;
    ProRes::Area visible{};                        // The part of a graphic that is not clear.
};

struct PictureDecoder { // See reader.hpp.
    using Surface = ::Surface;
    virtual ~PictureDecoder() = default;
    virtual void feed(uint32_t picture, Buffer& packet, Hint hint) = 0;
    virtual std::optional<std::pair<uint32_t, Surface>> next() = 0;
    virtual void drain() = 0;
    virtual void restart() = 0;
};

class WindowsDecoder final : public PictureDecoder {
public:
    // `held` is how many finished pictures the reader and the compositor may keep at once. Loading a
    // codec takes a while, so it comes before waiting for a GPU that is still opening.
    WindowsDecoder(const std::function<Device&()>& device, const Movie& movie, UINT held)
        : movie(movie), decoder(load(movie.codec)), d(device()) {
        ComPtr<IMFAttributes> settings;
        UINT32 aware = 0;
        checked(decoder->GetAttributes(&settings), "decoder settings");
        settings->GetUINT32(MF_SA_D3D11_AWARE, &aware);
        require(aware, "the decoder does not use the GPU");
        UINT token = 0;
        checked(MFCreateDXGIDeviceManager(&token, &manager), "video device");
        checked(manager->ResetDevice(d.gpu.Get(), token), "video device");
        checked(decoder->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, reinterpret_cast<ULONG_PTR>(manager.Get())), "GPU decoding");
        // Let shaders read the decoder's own surfaces, which saves copying every picture.
        ComPtr<IMFAttributes> output;
        if (SUCCEEDED(decoder->GetOutputStreamAttributes(0, &output))) {
            output->SetUINT32(MF_SA_D3D11_BINDFLAGS, D3D11_BIND_DECODER | D3D11_BIND_SHADER_RESOURCE);
            output->SetUINT32(MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT, held);
            output->SetUINT32(MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT_PROGRESSIVE, held);
        }
        ComPtr<IMFMediaType> input;
        checked(MFCreateMediaType(&input), "recorded format");
        checked(input->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "recorded format");
        checked(input->SetGUID(MF_MT_SUBTYPE, format(movie.codec)), "recorded format");
        checked(MFSetAttributeSize(input.Get(), MF_MT_FRAME_SIZE, movie.codedWidth, movie.codedHeight), "recorded format");
        checked(input->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive), "recorded format");
        // The decoder offers ten bits only to those who say that the recording has them.
        if (movie.depth > 8) checked(input->SetUINT32(MF_MT_VIDEO_PROFILE, eAVEncH265VProfile_Main_420_10), "recorded format");
        checked(input->SetBlob(MF_MT_MPEG_SEQUENCE_HEADER, movie.headers.data(), UINT32(movie.headers.size())), "recorded format");
        checked(decoder->SetInputType(0, input.Get(), 0), "open the recording's format");
        chooseOutput();
        checked(decoder->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0), "start decoding");
        checked(decoder->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0), "start decoding");
    }
    WindowsDecoder(const WindowsDecoder&) = delete;
    ~WindowsDecoder() {
        views.clear();
        if (decoder) {
            decoder->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            decoder->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, 0);
            // Decoders in Windows can keep running threads until told to stop.
            ComPtr<IMFShutdown> stop;
            if (SUCCEEDED(decoder.As(&stop))) stop->Shutdown();
        }
    }

    void feed(uint32_t picture, Buffer& packet, Hint) override {
        const DWORD extra = opening ? DWORD(movie.headers.size()) : 0, size = extra + DWORD(packet.size());
        ComPtr<IMFMediaBuffer> buffer;
        checked(MFCreateMemoryBuffer(size, &buffer), "picture memory");
        BYTE* data = nullptr;
        checked(buffer->Lock(&data, nullptr, nullptr), "picture memory");
        if (extra) std::memcpy(data, movie.headers.data(), extra);
        std::memcpy(data + extra, packet.data(), packet.size());
        checked(buffer->Unlock(), "picture memory");
        checked(buffer->SetCurrentLength(size), "picture memory");
        ComPtr<IMFSample> sample;
        checked(MFCreateSample(&sample), "coded picture");
        checked(sample->AddBuffer(buffer.Get()), "coded picture");
        // The clock only carries our picture number through the decoder.
        checked(sample->SetSampleTime(LONGLONG(picture) * tick), "coded picture");
        checked(sample->SetSampleDuration(tick), "coded picture");
        if (extra) checked(sample->SetUINT32(MFSampleExtension_CleanPoint, TRUE), "coded picture");
        opening = false;
        // The caller empties next() first, so there is room for one more picture.
        checked(decoder->ProcessInput(0, sample.Get(), 0), "decode");
    }

    std::optional<std::pair<uint32_t, Surface>> next() override {
        for (unsigned waited = 0;;) {
            MFT_OUTPUT_DATA_BUFFER output{};
            DWORD status = 0;
            const HRESULT hr = decoder->ProcessOutput(0, 1, &output, &status);
            ComPtr<IMFSample> sample;
            sample.Attach(output.pSample);
            if (output.pEvents) output.pEvents->Release();
            if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return {};
            if (hr == MF_E_TRANSFORM_STREAM_CHANGE) { chooseOutput(); continue; }
            if (hr == MF_E_SAMPLEALLOCATOR_EMPTY) {
                // Every surface is waiting to be drawn. One comes back within a picture or two.
                require(++waited < 5000, "the decoder ran out of surfaces");
                Sleep(1);
                continue;
            }
            checked(hr, "decode");
            if (!sample) continue;
            LONGLONG time = 0;
            checked(sample->GetSampleTime(&time), "decoded picture");
            const uint32_t picture = uint32_t((time + tick / 2) / tick);
            return std::make_pair(picture, surface(std::move(sample)));
        }
    }

    void drain() override {
        checked(decoder->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0), "finish decoding");
        checked(decoder->ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0), "finish decoding");
    }

    void restart() override {
        if (!opening) checked(decoder->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0), "restart decoding");
        opening = true;
    }

private:
    static constexpr LONGLONG tick = 10'000; // 1 ms in Media Foundation's clock.
    const Movie& movie;
    ComPtr<IMFTransform> decoder;
    Device& d;
    ComPtr<IMFDXGIDeviceManager> manager;
    bool opening = true;
    struct Views { ComPtr<ID3D11ShaderResourceView> luma, chroma; };
    std::map<std::pair<ID3D11Texture2D*, UINT>, Views> views;

    static GUID format(Movie::Codec codec) {
        require(codec == Movie::Codec::H264 || codec == Movie::Codec::Hevc, "unsupported video codec");
        return codec == Movie::Codec::H264 ? MFVideoFormat_H264 : MFVideoFormat_HEVC;
    }

    static ComPtr<IMFTransform> load(Movie::Codec codec) {
        const MFT_REGISTER_TYPE_INFO wanted{MFMediaType_Video, format(codec)};
        IMFActivate** list = nullptr;
        UINT32 count = 0;
        checked(MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER, MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER,
                          &wanted, nullptr, &list, &count), "find a video decoder");
        ComPtr<IMFTransform> result;
        for (UINT32 i = 0; i < count; ++i) {
            if (!result) list[i]->ActivateObject(IID_PPV_ARGS(&result));
            list[i]->Release();
        }
        CoTaskMemFree(list);
        require(result, "Windows has no decoder for this recording");
        return result;
    }

    void chooseOutput() {
        views.clear();
        for (DWORD i = 0;; ++i) {
            ComPtr<IMFMediaType> type;
            checked(decoder->GetOutputAvailableType(0, i, &type), "decoded format");
            GUID format{};
            checked(type->GetGUID(MF_MT_SUBTYPE, &format), "decoded format");
            if (format != (movie.depth > 8 ? MFVideoFormat_P010 : MFVideoFormat_NV12)) continue;
            checked(decoder->SetOutputType(0, type.Get(), 0), "decoded format");
            require(keepsSize(type.Get()), "the recording changes its size");
            return;
        }
    }

    // Everything is measured by the picture in the file's header. A recording that starts over in another size no longer has it.
    bool keepsSize(IMFMediaType* type) const {
        UINT32 across = 0, down = 0;
        checked(MFGetAttributeSize(type, MF_MT_FRAME_SIZE, &across, &down), "decoded format");
        const UINT32 right = movie.cropX + movie.width, bottom = movie.cropY + movie.height;
        MFVideoArea shown{};
        // Without this, all of the picture is shown but for what fills up its last blocks.
        if (FAILED(type->GetBlob(MF_MT_MINIMUM_DISPLAY_APERTURE, reinterpret_cast<UINT8*>(&shown), sizeof shown, nullptr)))
            return across >= right && down >= bottom && across - right < 64 && down - bottom < 64;
        return UINT32(shown.OffsetX.value) == movie.cropX && UINT32(shown.OffsetY.value) == movie.cropY &&
               UINT32(shown.Area.cx) == movie.width && UINT32(shown.Area.cy) == movie.height;
    }

    Surface surface(ComPtr<IMFSample> sample) {
        Surface result;
        ComPtr<IMFMediaBuffer> buffer;
        checked(sample->GetBufferByIndex(0, &buffer), "decoded picture");
        ComPtr<IMFDXGIBuffer> memory;
        checked(buffer.As(&memory), "the decoder returned a picture outside the GPU");
        checked(memory->GetResource(IID_PPV_ARGS(&result.texture)), "decoded picture");
        checked(memory->GetSubresourceIndex(&result.slice), "decoded picture");
        D3D11_TEXTURE2D_DESC desc{};
        result.texture->GetDesc(&desc);
        const bool deep = movie.depth > 8; // The ten bits of a number are at the top of sixteen.
        require(desc.Format == (deep ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12) && desc.Width >= movie.cropX + movie.width &&
                desc.Height >= movie.cropY + movie.height, "unexpected decoder surface");
        result.width = desc.Width;
        result.height = desc.Height;
        if (desc.BindFlags & D3D11_BIND_SHADER_RESOURCE) {
            auto& cached = views[{result.texture.Get(), result.slice}];
            if (!cached.luma) {
                // A decoder that keeps making textures would otherwise grow this list without end.
                if (views.size() > 64) { views.clear(); return surface(std::move(sample)); }
                cached.luma = d.view(result.texture.Get(), result.slice, deep ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM);
                cached.chroma = d.view(result.texture.Get(), result.slice, deep ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM);
            }
            result.luma = cached.luma;
            result.chroma = cached.chroma;
        }
        result.sample = std::move(sample);
        return result;
    }
};
