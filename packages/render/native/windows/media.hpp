#pragma once
// Where layers come from on Windows: recordings, graphics and images.

#include "graphic.hpp"
#include "../shared/library.hpp"
#include <objbase.h>
#include <wincodec.h>

struct Still {
    ComPtr<ID3D11Texture2D> texture;
    ComPtr<ID3D11ShaderResourceView> view;
    UINT width = 0, height = 0;
};

struct Media {
    using Decoder = PictureDecoder;
    using Still = ::Still;

    explicit Media(UINT maker)
        : opening(std::async(std::launch::async, [maker] { return std::make_shared<Device>(maker); }).share()) {}

    // Nothing takes longer than loading the GPU's driver. It starts with the process, and goes on
    // while the request is read, the recordings are indexed and their codecs load.
    Device& device() { return *opening.get(); }

    uint64_t memory() { return std::clamp<uint64_t>(device().memory / 8, 512ull << 20, 3ull << 30); }

    // Once nothing is open any more: give back the rest too, except for the GPU.
    void rest() {
        uploads.clear();
        device().rest();
    }

    IWICImagingFactory* images() {
        std::call_once(firstImage, [this] {
            checked(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory)), "image support");
        });
        return factory.Get();
    }

    std::unique_ptr<PictureDecoder> decoder(const Movie& movie, size_t held) {
        if (movie.codec == Movie::Codec::ProRes) {
            std::call_once(firstGraphic, [this] { crew = std::make_unique<Crew>(); });
            return std::make_unique<GraphicDecoder>(device(), movie, *crew, uploads);
        }
        return std::make_unique<WindowsDecoder>([this]() -> Device& { return device(); }, movie, UINT(held));
    }

    std::shared_ptr<const Still> still(const std::string& path) {
        ComPtr<IWICBitmapDecoder> file;
        std::vector<uint8_t> bytes;
        if (inlined(path)) {
            bytes = unpacked(path);
            ComPtr<IWICStream> stream;
            checked(images()->CreateStream(&stream), "open image");
            checked(stream->InitializeFromMemory(bytes.data(), DWORD(bytes.size())), "open image");
            checked(images()->CreateDecoderFromStream(stream.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &file), "open image");
        } else checked(images()->CreateDecoderFromFilename(widePath(path).c_str(), nullptr, GENERIC_READ, WICDecodeMetadataCacheOnDemand, &file),
                       "open image");
        UINT count = 0;
        checked(file->GetFrameCount(&count), "read image");
        require(count == 1, "animated image");
        ComPtr<IWICBitmapFrameDecode> frame;
        checked(file->GetFrame(0, &frame), "read image");
        auto still = std::make_shared<Still>();
        checked(frame->GetSize(&still->width, &still->height), "read image");
        require(still->width && still->height && still->width <= 16384 && still->height <= 16384 &&
                uint64_t(still->width) * still->height <= 64'000'000, "the image is too large");
        ComPtr<IWICFormatConverter> converter;
        checked(images()->CreateFormatConverter(&converter), "convert image");
        checked(converter->Initialize(frame.Get(), GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, nullptr, 0,
                                      WICBitmapPaletteTypeCustom), "convert image");
        const UINT stride = still->width * 4;
        std::vector<BYTE> pixels(size_t(stride) * still->height);
        checked(converter->CopyPixels(nullptr, stride, UINT(pixels.size()), pixels.data()), "read image");
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = still->width;
        desc.Height = still->height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.Usage = D3D11_USAGE_IMMUTABLE;
        desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        const D3D11_SUBRESOURCE_DATA data{pixels.data(), stride, 0};
        checked(device().gpu->CreateTexture2D(&desc, &data, &still->texture), "upload image");
        still->view = device().view(still->texture.Get(), 0, DXGI_FORMAT_B8G8R8A8_UNORM);
        return still;
    }

private:
    const std::shared_future<std::shared_ptr<Device>> opening;
    std::once_flag firstImage, firstGraphic;
    ComPtr<IWICImagingFactory> factory;
    std::unique_ptr<Crew> crew;
    Uploads uploads;
};
