#pragma once
// One Direct3D device for decoding, drawing and encoding.

#include "../shared/plan.hpp"
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <wrl/client.h>
#include <d3d10_1.h>
#include <d3d11.h>
#include <dxgi1_6.h>
#include <algorithm>
#include <cstdio>
#include <vector>

using Microsoft::WRL::ComPtr;

inline void checked(HRESULT hr, const char* action) {
    if (SUCCEEDED(hr)) return;
    char code[16];
    std::snprintf(code, sizeof(code), "0x%08lx", static_cast<unsigned long>(hr));
    throw std::runtime_error(std::string(action) + ": " + code);
}

struct Device {
    ComPtr<ID3D11Device> gpu;
    ComPtr<ID3D11DeviceContext> context;
    UINT maker = 0; // Its number on the PCI bus.
    uint64_t memory = 0; // The GPU's own, or what it may share with the system.

    // Decoding, drawing and encoding happen on one GPU, so pictures never travel between two. When a
    // computer has several, take the maker asked for, else NVIDIA's, else the main display's. What is
    // listed as a GPU may be a chip that only computes, so move on from one that cannot do the work.
    explicit Device(UINT wanted) {
        ComPtr<IDXGIFactory1> factory;
        checked(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "list GPUs");
        struct Candidate { ComPtr<IDXGIAdapter1> adapter; DXGI_ADAPTER_DESC1 desc{}; };
        std::vector<Candidate> found;
        Candidate next;
        for (UINT i = 0; factory->EnumAdapters1(i, &next.adapter) == S_OK; ++i) {
            checked(next.adapter->GetDesc1(&next.desc), "read GPU");
            if (!(next.desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) && (!wanted || next.desc.VendorId == wanted)) found.push_back(next);
        }
        require(!found.empty(), wanted ? "no GPU of that make" : "no GPU");
        std::stable_partition(found.begin(), found.end(), [](const Candidate& c) { return c.desc.VendorId == EncodeSettings::nvidia; });
        const D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
        HRESULT hr = E_FAIL;
        for (const auto& c : found) {
            hr = D3D11CreateDevice(c.adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                                   D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                                   &level, 1, D3D11_SDK_VERSION, &gpu, nullptr, &context);
            if (FAILED(hr)) continue;
            maker = c.desc.VendorId;
            memory = std::max<uint64_t>(c.desc.DedicatedVideoMemory, c.desc.SharedSystemMemory / 2);
            break;
        }
        checked(hr, "D3D11 GPU");
        // Each recording decodes on its own thread through this one device.
        ComPtr<ID3D10Multithread> lock;
        if (FAILED(gpu.As(&lock))) checked(context.As(&lock), "GPU multithread protection");
        lock->SetMultithreadProtected(TRUE);
    }

    // Nothing will be drawn for a while. Drivers keep memory for the next picture until they are told.
    void rest() {
        context->ClearState();
        context->Flush();
        ComPtr<IDXGIDevice3> kept;
        if (SUCCEEDED(gpu.As(&kept))) kept->Trim();
    }

    ComPtr<ID3D11Texture2D> texture(UINT width, UINT height, DXGI_FORMAT format, UINT bind) {
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = format;
        desc.BindFlags = bind;
        if (!bind) {
            desc.Usage = D3D11_USAGE_STAGING;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        }
        ComPtr<ID3D11Texture2D> result;
        checked(gpu->CreateTexture2D(&desc, nullptr, &result), "create texture");
        return result;
    }

    // For pictures on their way to the GPU.
    ComPtr<ID3D11Texture2D> upload(UINT width, UINT height, DXGI_FORMAT format) {
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = format;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        ComPtr<ID3D11Texture2D> result;
        checked(gpu->CreateTexture2D(&desc, nullptr, &result), "create texture");
        return result;
    }

    // Every source is read as an array slice, because decoders return slices of one large array.
    ComPtr<ID3D11ShaderResourceView> view(ID3D11Texture2D* texture, UINT slice, DXGI_FORMAT format) {
        D3D11_SHADER_RESOURCE_VIEW_DESC desc{};
        desc.Format = format;
        desc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2DARRAY;
        desc.Texture2DArray.MipLevels = 1;
        desc.Texture2DArray.FirstArraySlice = slice;
        desc.Texture2DArray.ArraySize = 1;
        ComPtr<ID3D11ShaderResourceView> result;
        checked(gpu->CreateShaderResourceView(texture, &desc, &result), "read texture");
        return result;
    }

    ComPtr<ID3D11RenderTargetView> target(ID3D11Texture2D* texture, DXGI_FORMAT format) {
        D3D11_RENDER_TARGET_VIEW_DESC desc{};
        desc.Format = format;
        desc.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
        ComPtr<ID3D11RenderTargetView> result;
        checked(gpu->CreateRenderTargetView(texture, &desc, &result), "draw on texture");
        return result;
    }
};
