// Headless resident renderer. The only bytes on stdout are little-endian
// lengths followed by packed, top-down BGRA, NV12 or a JPEG. Zero aborts one request.
#include "compositor.hpp"
#include <fcntl.h>
#include <io.h>
#include <iostream>

static void writeBytes(const void* data, size_t size) {
    if (fwrite(data, 1, size, stdout) != size) std::exit(1);
}

static void raw(const D3D11_MAPPED_SUBRESOURCE& frame, UINT stride, UINT height) {
    const UINT bytes = stride * height;
    writeBytes(&bytes, 4);
    if (stride == frame.RowPitch) writeBytes(frame.pData, bytes);
    else for (UINT y = 0; y < height; ++y)
        writeBytes(static_cast<const BYTE*>(frame.pData) + y * frame.RowPitch, stride);
}

static void jpeg(IWICImagingFactory* factory, const D3D11_MAPPED_SUBRESOURCE& frame, UINT width, UINT height) {
    ComPtr<IStream> stream;
    checked(CreateStreamOnHGlobal(nullptr, TRUE, &stream), "JPEG stream");
    ComPtr<IWICBitmapEncoder> encoder;
    checked(factory->CreateEncoder(GUID_ContainerFormatJpeg, nullptr, &encoder), "JPEG encoder");
    checked(encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache), "JPEG output");
    ComPtr<IWICBitmapFrameEncode> output;
    ComPtr<IPropertyBag2> properties;
    checked(encoder->CreateNewFrame(&output, &properties), "JPEG frame");
    PROPBAG2 option{};
    wchar_t name[] = L"ImageQuality";
    option.pstrName = name;
    VARIANT quality{};
    quality.vt = VT_R4;
    quality.fltVal = .93f;
    checked(properties->Write(1, &option, &quality), "JPEG quality");
    checked(output->Initialize(properties.Get()), "JPEG settings");
    checked(output->SetSize(width, height), "JPEG dimensions");
    WICPixelFormatGUID format = GUID_WICPixelFormat24bppBGR;
    checked(output->SetPixelFormat(&format), "JPEG format");
    ComPtr<IWICBitmap> bitmap;
    checked(factory->CreateBitmapFromMemory(width, height, GUID_WICPixelFormat32bppBGRA,
            frame.RowPitch, frame.RowPitch * height, static_cast<BYTE*>(frame.pData), &bitmap), "JPEG input");
    ComPtr<IWICBitmapSource> converted;
    checked(WICConvertBitmapSource(format, bitmap.Get(), &converted), "JPEG conversion");
    checked(output->WriteSource(converted.Get(), nullptr), "encode JPEG");
    checked(output->Commit(), "finish JPEG frame");
    checked(encoder->Commit(), "finish JPEG");
    STATSTG info{};
    checked(stream->Stat(&info, STATFLAG_NONAME), "JPEG length");
    require(info.cbSize.HighPart == 0 && info.cbSize.LowPart > 0, "invalid JPEG");
    HGLOBAL memory;
    checked(GetHGlobalFromStream(stream.Get(), &memory), "JPEG data");
    const void* data = GlobalLock(memory);
    require(data, "JPEG lock");
    writeBytes(&info.cbSize.LowPart, 4);
    writeBytes(data, info.cbSize.LowPart);
    GlobalUnlock(memory);
}

struct Renderer {
    Device device;
    Compositor compositor{device};

    void render(const Request& request) {
        compositor.begin(request);
        for (UINT i = 0; i < request.size; ++i) {
            auto frame = compositor.draw(request.at(i));
            if (request.jpeg) jpeg(device.images.Get(), frame.map, request.width, request.height);
            else if (request.nv12) raw(frame.map, request.width, request.height * 3 / 2);
            else raw(frame.map, request.width * 4, request.height);
            if (fflush(stdout) != 0) std::exit(1);
        }
    }
};

int main() {
    if (_setmode(_fileno(stdout), _O_BINARY) == -1 || _setmode(_fileno(stdin), _O_BINARY) == -1) return 1;
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    Microsoft::WRL::Wrappers::RoInitializeWrapper apartment(RO_INIT_MULTITHREADED);
    if (FAILED(apartment) || FAILED(MFStartup(MF_VERSION))) {
        std::fputs("Windows media services unavailable\n", stderr);
        return 1;
    }
    std::unique_ptr<Renderer> renderer;
    std::string line;
    while (std::getline(std::cin, line)) {
        try {
            Request request(line);
            if (!renderer) renderer = std::make_unique<Renderer>();
            renderer->render(request);
        } catch (const std::exception& error) {
            std::fprintf(stderr, "Scarlet frames: %s\n", error.what());
            renderer.reset(); // Drop failed decoders and allow recovery from GPU removal.
            constexpr UINT failed = 0;
            writeBytes(&failed, 4);
            if (fflush(stdout) != 0) break;
        }
    }
    renderer.reset();
    MFShutdown();
    return 0;
}
