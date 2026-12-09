#pragma once

#include "request.hpp"
#include "cursor.hpp"
#include <d3d10.h>
#include <d3d11.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <wincodec.h>
#include <filesystem>
#include <list>
#include <memory>

struct Device {
    ComPtr<ID3D11Device> gpu;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<IMFDXGIDeviceManager> manager;
    ComPtr<IWICImagingFactory> images;

    Device() {
        const D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
        checked(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
                                  D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                                  &level, 1, D3D11_SDK_VERSION, &gpu, nullptr, &context), "D3D11 GPU");
        // Media Foundation's decoder uses the same immediate context on its own threads.
        ComPtr<ID3D10Multithread> lock;
        if (FAILED(gpu.As(&lock))) checked(context.As(&lock), "GPU multithread protection");
        lock->SetMultithreadProtected(TRUE);
        UINT token;
        checked(MFCreateDXGIDeviceManager(&token, &manager), "DXGI device manager");
        checked(manager->ResetDevice(gpu.Get(), token), "DXGI device");
        checked(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                 IID_PPV_ARGS(&images)), "WIC factory");
    }

    ComPtr<ID3D11Texture2D> texture(UINT w, UINT h, DXGI_FORMAT format, UINT bind) {
        D3D11_TEXTURE2D_DESC d{};
        d.Width = w;
        d.Height = h;
        d.MipLevels = d.ArraySize = d.SampleDesc.Count = 1;
        d.Format = format;
        d.BindFlags = bind;
        if (!bind) {
            d.Usage = D3D11_USAGE_STAGING;
            d.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        }
        ComPtr<ID3D11Texture2D> result;
        checked(gpu->CreateTexture2D(&d, nullptr, &result), "create texture");
        return result;
    }
};

struct Picture {
    UINT width = 0, height = 0;
    bool bt709 = false, fullRange = false, studio709 = false;
    ComPtr<ID3D11Texture2D> pixels;
    ComPtr<ID3D11ShaderResourceView> plane, chroma;

    void allocate(Device& d, bool video) {
        require(width && height && width <= 8192 && height <= 8192, "unsupported source size");
        require(!video || (width % 2 == 0 && height % 2 == 0), "odd size NV12");
        pixels = d.texture(width, height, video ? DXGI_FORMAT_NV12 : DXGI_FORMAT_B8G8R8A8_UNORM,
                           D3D11_BIND_SHADER_RESOURCE);
        auto view = [&](DXGI_FORMAT format, ComPtr<ID3D11ShaderResourceView>& out) {
            D3D11_SHADER_RESOURCE_VIEW_DESC desc{};
            desc.Format = format;
            desc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
            desc.Texture2D.MipLevels = 1;
            checked(d.gpu->CreateShaderResourceView(pixels.Get(), &desc, &out), "source texture view");
        };
        view(video ? DXGI_FORMAT_R8_UNORM : DXGI_FORMAT_B8G8R8A8_UNORM, plane);
        if (video) view(DXGI_FORMAT_R8G8_UNORM, chroma);
    }
};

class Source {
    static constexpr DWORD video = MF_SOURCE_READER_FIRST_VIDEO_STREAM;
    struct Sample { LONGLONG pts; ComPtr<IMFSample> frame; };
    ComPtr<IMFSourceReader> reader;
    Picture picture;
    PictureCursor<Sample> cursor;
    std::optional<LONGLONG> uploaded;
    LONGLONG interval = 0;
    std::optional<LONGLONG> firstPTS;
    std::vector<BYTE> unpacked;

    void image(Device& d, const wchar_t* path) {
        ComPtr<IWICBitmapDecoder> decoder;
        checked(d.images->CreateDecoderFromFilename(path, nullptr, GENERIC_READ, WICDecodeMetadataCacheOnDemand,
                                                     &decoder), "image decode");
        UINT count;
        checked(decoder->GetFrameCount(&count), "image frame count");
        require(count == 1, "animated image");
        ComPtr<IWICBitmapFrameDecode> frame;
        checked(decoder->GetFrame(0, &frame), "image frame");
        checked(frame->GetSize(&picture.width, &picture.height), "image size");
        picture.allocate(d, false);
        ComPtr<IWICFormatConverter> converter;
        checked(d.images->CreateFormatConverter(&converter), "pixel converter");
        checked(converter->Initialize(frame.Get(), GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone,
                                       nullptr, 0, WICBitmapPaletteTypeCustom), "premultiply image");
        const UINT stride = picture.width * 4;
        std::vector<BYTE> bytes(stride * picture.height);
        checked(converter->CopyPixels(nullptr, stride, static_cast<UINT>(bytes.size()), bytes.data()), "image pixels");
        d.context->UpdateSubresource(picture.pixels.Get(), 0, nullptr, bytes.data(), stride, 0);
    }

    void open(const wchar_t* path, IMFDXGIDeviceManager* manager) {
        ComPtr<IMFAttributes> attrs;
        checked(MFCreateAttributes(&attrs, 2), "reader settings");
        if (manager) {
            checked(attrs->SetUnknown(MF_SOURCE_READER_D3D_MANAGER, manager), "video device");
            checked(attrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE), "hardware video");
        }
        ComPtr<IMFByteStream> file;
        checked(MFCreateFile(MF_ACCESSMODE_READ, MF_OPENMODE_FAIL_IF_NOT_EXIST, MF_FILEFLAGS_NONE, path, &file), "open recording");
        checked(MFCreateSourceReaderFromByteStream(file.Get(), attrs.Get(), &reader), "open video stream");
        checked(reader->SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS, FALSE), "disable other streams");
        checked(reader->SetStreamSelection(video, TRUE), "select video");
        ComPtr<IMFMediaType> type;
        checked(MFCreateMediaType(&type), "video type");
        checked(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video), "source type");
        checked(type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12), "source format");
        checked(reader->SetCurrentMediaType(video, nullptr, type.Get()), "NV12 decoder");
    }

    void setupVideo(Device& d, const wchar_t* path) {
        try {
            open(path, d.manager.Get());
        } catch (const std::runtime_error&) {
            reader.Reset();
            open(path, nullptr); // A codec may only be available in system memory.
        }
        ComPtr<IMFMediaType> type;
        checked(reader->GetCurrentMediaType(video, &type), "decoded type");
        checked(MFGetAttributeSize(type.Get(), MF_MT_FRAME_SIZE, &picture.width, &picture.height), "video dimensions");
        UINT numerator, denominator;
        checked(MFGetAttributeRatio(type.Get(), MF_MT_FRAME_RATE, &numerator, &denominator), "frame rate");
        require(numerator && denominator && double(numerator) / denominator < 500, "invalid frame rate");
        interval = std::llround(10'000'000.0 * denominator / numerator);
        ComPtr<IMFMediaType> native;
        checked(reader->GetNativeMediaType(video, 0, &native), "recorded type");
        auto attr = [&](REFGUID key) {
            return MFGetAttributeUINT32(native.Get(), key, MFGetAttributeUINT32(type.Get(), key, 0));
        };
        GUID codec;
        checked(native->GetGUID(MF_MT_SUBTYPE, &codec), "video codec");
        require(codec == MFVideoFormat_H264 || codec == MFVideoFormat_HEVC, "unsupported video codec");
        const auto transfer = attr(MF_MT_TRANSFER_FUNCTION);
        const auto matrix = attr(MF_MT_YUV_MATRIX);
        const auto range = attr(MF_MT_VIDEO_NOMINAL_RANGE);
        require(attr(MF_MT_VIDEO_ROTATION) == 0 && transfer != MFVideoTransFunc_2084 &&
                transfer != MFVideoTransFunc_HLG && attr(MF_MT_VIDEO_PRIMARIES) != MFVideoPrimaries_BT2020 &&
                (!matrix || matrix == MFVideoTransferMatrix_BT601 || matrix == MFVideoTransferMatrix_BT709) &&
                (!range || range == MFNominalRange_0_255 || range == MFNominalRange_16_235),
                "unsupported video transform or color space");
        picture.bt709 = matrix == MFVideoTransferMatrix_BT709 || (!matrix && picture.height >= 720);
        picture.fullRange = range == MFNominalRange_0_255;
        // Only explicitly tagged studio-range video can bypass color conversion.
        picture.studio709 = matrix == MFVideoTransferMatrix_BT709 && range == MFNominalRange_16_235;
        picture.allocate(d, true);
    }

    void seek(LONGLONG t) {
        PROPVARIANT pos{};
        pos.vt = VT_I8;
        pos.hVal.QuadPart = t;
        checked(reader->SetCurrentPosition(GUID_NULL, pos), "seek");
    }

    std::optional<Sample> read() {
        for (unsigned i = 0; i < 128; ++i) {
            DWORD flags = 0;
            Sample sample{};
            checked(reader->ReadSample(video, 0, nullptr, &flags, &sample.pts, &sample.frame), "decode");
            require(!(flags & (MF_SOURCE_READERF_ERROR | MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED |
                               MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED)), "video format changed");
            if (sample.frame) return sample;
            if (flags & MF_SOURCE_READERF_ENDOFSTREAM) return {};
        }
        throw std::runtime_error("no video samples");
    }

    void upload(Device& d, IMFSample* sample) {
        ComPtr<IMFMediaBuffer> buffer;
        checked(sample->GetBufferByIndex(0, &buffer), "video buffer");
        ComPtr<IMFDXGIBuffer> gpu;
        if (SUCCEEDED(buffer.As(&gpu))) {
            // Decoder arrays cannot generally be sampled directly. Copy only the active
            // picture, without padded rows or a round trip through CPU memory.
            ComPtr<ID3D11Texture2D> decoded;
            checked(gpu->GetResource(IID_PPV_ARGS(&decoded)), "video texture");
            UINT index;
            checked(gpu->GetSubresourceIndex(&index), "video texture index");
            D3D11_TEXTURE2D_DESC desc;
            decoded->GetDesc(&desc);
            require(desc.Format == DXGI_FORMAT_NV12 && desc.Width >= picture.width &&
                    desc.Height >= picture.height, "unexpected decoder surface");
            D3D11_BOX crop{0, 0, 0, picture.width, picture.height, 1};
            d.context->CopySubresourceRegion(picture.pixels.Get(), 0, 0, 0, 0, decoded.Get(), index, &crop);
        } else {
            // ContiguousCopyTo removes decoder stride and plane padding.
            ComPtr<IMF2DBuffer> planes;
            const UINT bytes = picture.width * picture.height * 3 / 2;
            if (SUCCEEDED(buffer.As(&planes))) {
                unpacked.resize(bytes);
                checked(planes->ContiguousCopyTo(unpacked.data(), bytes), "unpack NV12");
                d.context->UpdateSubresource(picture.pixels.Get(), 0, nullptr, unpacked.data(), picture.width, 0);
            } else {
                checked(sample->ConvertToContiguousBuffer(&buffer), "pack NV12");
                BYTE* data;
                DWORD size;
                checked(buffer->Lock(&data, nullptr, &size), "map video");
                if (size == bytes) d.context->UpdateSubresource(picture.pixels.Get(), 0, nullptr, data, picture.width, 0);
                checked(buffer->Unlock(), "unmap video");
                require(size == bytes, "unsupported packed stride");
            }
        }
    }

public:
    Source(Device& d, const std::wstring& path) {
        const std::filesystem::path file(path);
        require(file.is_absolute(), "expected an absolute media path");
        auto ext = file.extension().wstring();
        if (_wcsicmp(ext.c_str(), L".jpg") == 0 || _wcsicmp(ext.c_str(), L".jpeg") == 0 ||
            _wcsicmp(ext.c_str(), L".png") == 0 || _wcsicmp(ext.c_str(), L".bmp") == 0)
            image(d, path.c_str());
        else {
            require(_wcsicmp(ext.c_str(), L".mov") == 0 || _wcsicmp(ext.c_str(), L".mp4") == 0 ||
                    _wcsicmp(ext.c_str(), L".m4v") == 0, "unsupported movie");
            setupVideo(d, path.c_str());
        }
    }

    const Picture& at(Device& d, const Layer& layer) {
        if (!reader) return picture;
        auto time = std::llround(layer.time * 10'000'000);
        // Some Media Foundation sources expose the container offset, others reset
        // the first sample to zero. Measure this on the recording before any jump.
        if (layer.sourceStart > 0) {
            if (!firstPTS) {
                cursor = {};
                seek(0);
                const auto first = read();
                require(first.has_value(), "no initial picture");
                firstPTS = first->pts;
            }
            const auto start = std::llround(layer.sourceStart * 10'000'000);
            if (std::abs(*firstPTS) <= 1) time = std::max<LONGLONG>(0, time - start);
            else require(std::abs(*firstPTS - start) <= 1, "ambiguous video start");
        }
        const auto& sample = cursor.select(time, layer.seek, layer.step, interval,
                                           [this](auto t) { seek(t); }, [this]() { return read(); });
        const double error = std::abs(double(sample.pts - time) - layer.step * double(interval));
        require(error <= (layer.seek ? 1.5 : .5) * interval + 10'000, "discontinuous video timestamps");
        if (sample.pts != uploaded) {
            upload(d, sample.frame.Get());
            uploaded = sample.pts;
        }
        return picture;
    }
};

// One persistent decoder per occurrence of a recording in the layer stack. The same
// file can appear twice at unrelated times, for example an inset over its own B-roll.
class Sources {
    struct Entry {
        std::wstring path;
        UINT occurrence;
        WIN32_FILE_ATTRIBUTE_DATA stamp;
        std::unique_ptr<Source> source;
        uint64_t request;
    };
    std::list<Entry> recent;
    uint64_t request = 0;
public:
    void begin() { ++request; }
    const Picture& at(Device& d, const Layer& layer, UINT occurrence) {
        auto it = std::find_if(recent.begin(), recent.end(), [&](const Entry& e) {
            return e.occurrence == occurrence && e.path == layer.path;
        });
        if (it == recent.end() || it->request != request) {
            WIN32_FILE_ATTRIBUTE_DATA stamp{};
            require(GetFileAttributesExW(layer.path.c_str(), GetFileExInfoStandard, &stamp), "source unavailable");
            if (it != recent.end() && (CompareFileTime(&stamp.ftLastWriteTime, &it->stamp.ftLastWriteTime) ||
                CompareFileTime(&stamp.ftCreationTime, &it->stamp.ftCreationTime) ||
                stamp.nFileSizeHigh != it->stamp.nFileSizeHigh || stamp.nFileSizeLow != it->stamp.nFileSizeLow)) {
                recent.erase(it);
                it = recent.end();
            }
            if (it == recent.end()) {
                if (recent.size() >= 4) recent.pop_back();
                recent.push_front({layer.path, occurrence, stamp, std::make_unique<Source>(d, layer.path), request});
                it = recent.begin();
            }
            it->request = request;
        }
        recent.splice(recent.begin(), recent, it);
        return recent.front().source->at(d, layer);
    }
};
