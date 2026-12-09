#pragma once

#include "source.hpp"
#include <d3dcompiler.h>

static constexpr char shader[] = R"HLSL(
cbuffer Layer : register(b0) {
    float4 dest, crop, canvas, style, borderColor, shadowData, shadowColor;
};
Texture2D<float4> source : register(t0);
Texture2D<float2> chroma : register(t1);
SamplerState bilinear : register(s0);

float4 vertexMain(uint id : SV_VertexID) : SV_Position {
    float2 corner = float2(id & 1, id >> 1);
    float pad = style.z;
    if (shadowData.w > 0) pad += max(abs(shadowData.x), abs(shadowData.y)) + 3 * shadowData.z;
    float2 pixel = dest.xy - pad + (dest.zw + 2 * pad) * corner;
    return float4(pixel / canvas.xy * float2(2, -2) + float2(-1, 1), 0, 1);
}

float rounded(float2 q) {
    float2 d = abs(q - dest.zw * .5) - dest.zw * .5 + style.y;
    return length(max(d, 0)) + min(max(d.x, d.y), 0) - style.y;
}

float4 pixelMain(float4 position : SV_Position) : SV_Target {
    float2 q = position.xy - dest.xy;
    float2 span = crop.zw / dest.zw;
    float2 uv = q * span + crop.xy;
    // Bilinear sampling must not blend hidden pixels back into a cropped layer.
    uint texW, texH;
    source.GetDimensions(texW, texH);
    float2 inset = min(crop.zw * .5, .5 / float2(texW, texH));
    float2 lo = crop.xy + inset, hi = crop.xy + crop.zw - inset;
    float4 color;
    if (style.w > 1.6) {
        float2 dx = float2(span.x, 0) * .25, dy = float2(0, span.y) * .25;
        color = (source.SampleLevel(bilinear, clamp(uv - dx - dy, lo, hi), 0) + source.SampleLevel(bilinear, clamp(uv + dx - dy, lo, hi), 0)
               + source.SampleLevel(bilinear, clamp(uv - dx + dy, lo, hi), 0) + source.SampleLevel(bilinear, clamp(uv + dx + dy, lo, hi), 0)) * .25;
    } else color = source.SampleLevel(bilinear, clamp(uv, lo, hi), 0);
    // WIC gives premultiplied BGRA. Decoder surfaces stay NV12 on the GPU.
    if (canvas.z > 0) {
        float y = canvas.w ? color.r : (color.r * 255 - 16) / 219;
        float2 insetUV = min(crop.zw * .5, 2 * inset);
        float2 c = (chroma.SampleLevel(bilinear, clamp(uv, crop.xy + insetUV, crop.xy + crop.zw - insetUV), 0) * 255 - 128) / (canvas.w ? 255 : 224);
        float3 offset = canvas.z > 1
            ? float3(1.5748 * c.y, -.187324 * c.x - .468124 * c.y, 1.8556 * c.x)
            : float3(1.402 * c.y, -.344136 * c.x - .714136 * c.y, 1.772 * c.x);
        color = float4(saturate(y + offset), 1);
    }
    float sd = rounded(q);
    float inside = style.y > 0 ? saturate(.5 - sd) : float(sd <= 0);
    color *= inside;
    if (style.z > 0) {
        float stroke = saturate(.5 + style.z - sd) * (1 - inside) * borderColor.a;
        color += float4(borderColor.rgb, 1) * stroke;
    }
    color *= style.x;
    if (shadowData.w > 0) {
        // Approximate the rounded box's Gaussian shadow from its signed distance.
        float dist = rounded(q - shadowData.xy);
        float coverage = 1 / (1 + exp(clamp(1.702 * dist / max(.5, shadowData.z), -20, 20)));
        color += (1 - color.a) * shadowData.w * style.x * coverage * shadowColor;
    }
    return color;
}
// One 4x2 tile per thread. Each write packs four 8-bit components, avoiding
// cross-thread byte writes. The final row pitch is stripped during readback.
RWTexture2D<uint> packed : register(u0);
[numthreads(8, 8, 1)]
void packVideo(uint3 id : SV_DispatchThreadID) {
    uint w, h;
    source.GetDimensions(w, h);
    uint2 p = id.xy * uint2(4, 2);
    if (p.x >= w || p.y >= h) return;
    uint y0 = 0, y1 = 0, uv = 0;
    const float3 coeff = float3(.2126, .7152, .0722);
    [unroll] for (uint pair = 0; pair < 2; ++pair) {
        float3 total = 0;
        [unroll] for (uint i = 0; i < 2; ++i) {
            uint x = 2 * pair + i;
            float3 a = source.Load(int3(p + uint2(x, 0), 0)).rgb;
            float3 b = source.Load(int3(p + uint2(x, 1), 0)).rgb;
            y0 |= uint(round(16 + 219 * dot(a, coeff))) << (x * 8);
            y1 |= uint(round(16 + 219 * dot(b, coeff))) << (x * 8);
            total += a + b;
        }
        float3 rgb = total * .25;
        float luma = dot(rgb, coeff);
        uint u = uint(round(128 + 224 * (rgb.b - luma) / 1.8556));
        uint v = uint(round(128 + 224 * (rgb.r - luma) / 1.5748));
        uv |= (u | (v << 8)) << (pair * 16);
    }
    packed[uint2(id.x, p.y)] = y0;
    packed[uint2(id.x, p.y + 1)] = y1;
    packed[uint2(id.x, h + id.y)] = uv;
}
)HLSL";

inline ComPtr<ID3DBlob> compileShader(const char* name, const char* profile) {
    ComPtr<ID3DBlob> code, error;
    HRESULT hr = D3DCompile(shader, sizeof(shader) - 1, "Scarlet", nullptr, nullptr, name, profile,
                            D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code, &error);
    if (FAILED(hr) && error) throw std::runtime_error(static_cast<const char*>(error->GetBufferPointer()));
    checked(hr, "compile shader");
    return code;
}

struct MappedPicture {
    ID3D11DeviceContext* context;
    ID3D11Texture2D* texture;
    D3D11_MAPPED_SUBRESOURCE map{};

    MappedPicture(ID3D11DeviceContext* c, ID3D11Texture2D* t) : context(c), texture(t) {
        checked(context->Map(texture, 0, D3D11_MAP_READ, 0, &map), "read GPU result");
    }
    MappedPicture(const MappedPicture&) = delete;
    ~MappedPicture() { context->Unmap(texture, 0); }
};

class Compositor {
    struct Params {
        LayerRect dest, crop;
        float canvas[4], style[4];
        std::array<float, 4> borderColor;
        float shadowData[4], shadowColor[4];
    };
    Device& d;
    Sources sources;
    ComPtr<ID3D11VertexShader> vertex;
    ComPtr<ID3D11PixelShader> pixel;
    ComPtr<ID3D11ComputeShader> converter;
    ComPtr<ID3D11SamplerState> sampler;
    ComPtr<ID3D11BlendState> blend;
    ComPtr<ID3D11Buffer> params;
    ComPtr<ID3D11Texture2D> target, staging, nv12Staging;
    bool copyUnsupported = false;
    ComPtr<ID3D11RenderTargetView> view;
    ComPtr<ID3D11ShaderResourceView> output;
    ComPtr<ID3D11Texture2D> packed;
    ComPtr<ID3D11UnorderedAccessView> planesOut;
    UINT width = 0, height = 0;

    void pack() {
        auto* ctx = d.context.Get();
        ctx->CSSetShader(converter.Get(), nullptr, 0);
        ctx->CSSetShaderResources(0, 1, output.GetAddressOf());
        ctx->CSSetUnorderedAccessViews(0, 1, planesOut.GetAddressOf(), nullptr);
        ctx->Dispatch((width + 31) / 32, (height + 15) / 16, 1);
        ID3D11ShaderResourceView* clearInput = nullptr;
        ID3D11UnorderedAccessView* clearOutput = nullptr;
        ctx->CSSetShaderResources(0, 1, &clearInput);
        ctx->CSSetUnorderedAccessViews(0, 1, &clearOutput, nullptr);
    }

public:
    explicit Compositor(Device& device) : d(device) {
        auto vs = compileShader("vertexMain", "vs_5_0");
        auto ps = compileShader("pixelMain", "ps_5_0");
        checked(d.gpu->CreateVertexShader(vs->GetBufferPointer(), vs->GetBufferSize(), nullptr, &vertex), "vertex shader");
        checked(d.gpu->CreatePixelShader(ps->GetBufferPointer(), ps->GetBufferSize(), nullptr, &pixel), "pixel shader");
        D3D11_SAMPLER_DESC s{};
        s.AddressU = s.AddressV = s.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        s.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        s.ComparisonFunc = D3D11_COMPARISON_NEVER;
        s.MaxAnisotropy = 1;
        checked(d.gpu->CreateSamplerState(&s, &sampler), "bilinear sampling");
        D3D11_BLEND_DESC b{};
        auto& state = b.RenderTarget[0];
        state.BlendEnable = TRUE;
        state.SrcBlend = state.SrcBlendAlpha = D3D11_BLEND_ONE;
        state.DestBlend = state.DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
        state.BlendOp = state.BlendOpAlpha = D3D11_BLEND_OP_ADD;
        state.RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        checked(d.gpu->CreateBlendState(&b, &blend), "premultiplied blend");
        D3D11_BUFFER_DESC p{};
        p.ByteWidth = sizeof(Params);
        p.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        checked(d.gpu->CreateBuffer(&p, nullptr, &params), "layer parameters");
    }

    void begin(const Request& request) {
        sources.begin();
        if (width == request.width && height == request.height && bool(packed) == request.nv12) return;
        target = d.texture(request.width, request.height, DXGI_FORMAT_B8G8R8A8_UNORM,
                           D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE);
        checked(d.gpu->CreateRenderTargetView(target.Get(), nullptr, &view), "drawing surface");
        nv12Staging.Reset();
        copyUnsupported = false;
        packed.Reset();
        output.Reset();
        planesOut.Reset();
        if (request.nv12) {
            if (!converter) {
                auto cs = compileShader("packVideo", "cs_5_0");
                checked(d.gpu->CreateComputeShader(cs->GetBufferPointer(), cs->GetBufferSize(), nullptr, &converter),
                        "NV12 shader");
            }
            UINT stride = (request.width + 3) / 4, rows = request.height * 3 / 2;
            packed = d.texture(stride, rows, DXGI_FORMAT_R32_UINT, D3D11_BIND_UNORDERED_ACCESS);
            staging = d.texture(stride, rows, DXGI_FORMAT_R32_UINT, 0);
            checked(d.gpu->CreateShaderResourceView(target.Get(), nullptr, &output), "composite view");
            checked(d.gpu->CreateUnorderedAccessView(packed.Get(), nullptr, &planesOut), "NV12 output");
        } else staging = d.texture(request.width, request.height, DXGI_FORMAT_B8G8R8A8_UNORM, 0);
        width = request.width;
        height = request.height;
    }

    MappedPicture draw(const std::vector<Layer>& layers) {
        auto* ctx = d.context.Get();
        // Keep unchanged camera samples in NV12, including colors outside the
        // RGB gamut. The decoder copy in Source already strips surface padding.
        const Picture* single = nullptr;
        if (packed && !copyUnsupported && layers.size() == 1 && layers[0].unchanged(width, height)) {
            single = &sources.at(d, layers[0], 0);
            if (single->studio709 && single->width == width && single->height == height) {
                try {
                    if (!nv12Staging) nv12Staging = d.texture(width, height, DXGI_FORMAT_NV12, 0);
                    ctx->CopyResource(nv12Staging.Get(), single->pixels.Get());
                    return MappedPicture(ctx, nv12Staging.Get());
                } catch (const std::runtime_error&) {
                    // Some drivers cannot map planar staging textures. Reuse
                    // the selected frame with the existing shader on this device.
                    nv12Staging.Reset();
                    copyUnsupported = true;
                }
            }
        }
        D3D11_VIEWPORT viewport{0, 0, float(width), float(height), 0, 1};
        ctx->RSSetViewports(1, &viewport);
        ctx->OMSetRenderTargets(1, view.GetAddressOf(), nullptr);
        constexpr float black[]{0, 0, 0, 1};
        ctx->ClearRenderTargetView(view.Get(), black);
        ctx->OMSetBlendState(blend.Get(), nullptr, 0xffffffff);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
        ctx->VSSetShader(vertex.Get(), nullptr, 0);
        ctx->PSSetShader(pixel.Get(), nullptr, 0);
        ctx->VSSetConstantBuffers(0, 1, params.GetAddressOf());
        ctx->PSSetConstantBuffers(0, 1, params.GetAddressOf());
        ctx->PSSetSamplers(0, 1, sampler.GetAddressOf());
        for (size_t i = 0; i < layers.size(); ++i) {
            const auto& layer = layers[i];
            if (layer.opacity == 0) continue;
            UINT occurrence = 0;
            for (size_t j = 0; j < i; ++j) if (layers[j].path == layer.path) ++occurrence;
            const auto& input = single ? *single : sources.at(d, layer, occurrence);
            const auto shadow = layer.shadowStyle.value_or(std::array<float, 7>{
                0, std::round(height * 10.f / 1080), height * 18.f / 1080, .45f, 0, 0, 0});
            const Params p{layer.dest, layer.crop,
                {float(width), float(height), !input.chroma ? 0.f : (input.bt709 ? 2.f : 1.f), float(input.fullRange)},
                {layer.opacity, layer.radius, layer.border, layer.crop.w * input.width / layer.dest.w},
                layer.borderRGBA, {shadow[0], shadow[1], shadow[2], layer.shadow ? shadow[3] : 0},
                {shadow[4], shadow[5], shadow[6], 1}};
            ctx->UpdateSubresource(params.Get(), 0, nullptr, &p, 0, 0);
            ID3D11ShaderResourceView* planes[]{input.plane.Get(), input.chroma.Get()};
            ctx->PSSetShaderResources(0, 2, planes);
            ctx->Draw(4, 0);
            ID3D11ShaderResourceView* clear[]{nullptr, nullptr};
            ctx->PSSetShaderResources(0, 2, clear);
        }
        ctx->OMSetRenderTargets(0, nullptr, nullptr);
        if (packed) pack();
        ctx->CopyResource(staging.Get(), packed ? packed.Get() : target.Get());
        return MappedPicture(ctx, staging.Get());
    }
};
