#pragma once
// Draw the layers of one picture, straight into the encoder's own planes for a movie, or in RGB for
// a still.

#include "../shared/look.hpp"
#include "media.hpp"
#include "shaders.h" // Built from shaders.hlsl.

// Something to draw on: one NV12 surface for an encoder, two separate planes to read back, or RGB.
struct Target {
    ComPtr<ID3D11Texture2D> first, second;
    ComPtr<ID3D11RenderTargetView> firstView, secondView;
    bool rgb = false;

    // `extra` is how else the encoder's driver wants to use the surface.
    static Target encoder(Device& d, UINT width, UINT height, UINT extra = 0) {
        Target t;
        t.first = d.texture(width, height, DXGI_FORMAT_NV12, D3D11_BIND_RENDER_TARGET | extra);
        t.firstView = d.target(t.first.Get(), DXGI_FORMAT_R8_UNORM);
        t.secondView = d.target(t.first.Get(), DXGI_FORMAT_R8G8_UNORM);
        return t;
    }
    static Target planes(Device& d, UINT width, UINT height) {
        Target t;
        t.first = d.texture(width, height, DXGI_FORMAT_R8_UNORM, D3D11_BIND_RENDER_TARGET);
        t.second = d.texture(width / 2, height / 2, DXGI_FORMAT_R8G8_UNORM, D3D11_BIND_RENDER_TARGET);
        t.firstView = d.target(t.first.Get(), DXGI_FORMAT_R8_UNORM);
        t.secondView = d.target(t.second.Get(), DXGI_FORMAT_R8G8_UNORM);
        return t;
    }
    static Target color(Device& d, UINT width, UINT height) {
        Target t;
        t.rgb = true;
        t.first = d.texture(width, height, DXGI_FORMAT_B8G8R8A8_UNORM, D3D11_BIND_RENDER_TARGET);
        t.firstView = d.target(t.first.Get(), DXGI_FORMAT_B8G8R8A8_UNORM);
        return t;
    }
};

// A color table on the GPU.
struct Look {
    Look(Device& d, const std::string& path) {
        const LookFile file(path);
        size = float(file.size);
        numbers = file.numbers;
        D3D11_TEXTURE3D_DESC desc{};
        desc.Width = desc.Height = desc.Depth = file.size;
        desc.MipLevels = 1;
        desc.Format = DXGI_FORMAT_R16G16B16A16_UNORM;
        desc.Usage = D3D11_USAGE_IMMUTABLE;
        desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        const D3D11_SUBRESOURCE_DATA data{file.colors(), file.size * 8, file.size * file.size * 8};
        ComPtr<ID3D11Texture3D> texture;
        checked(d.gpu->CreateTexture3D(&desc, &data, &texture), "upload a color table");
        checked(d.gpu->CreateShaderResourceView(texture.Get(), nullptr, &view), "upload a color table");
    }
    ComPtr<ID3D11ShaderResourceView> view;
    float size = 0; // Shades of each color.
    LookFile::Numbers numbers;
};

// Blurs or pixelates parts of a source, before it is drawn.
class Softener {
public:
    // The first plane is all there is of an image or a graphic.
    struct Picture {
        ComPtr<ID3D11Texture2D> first, chroma;
        ComPtr<ID3D11ShaderResourceView> firstView, chromaView;
        ComPtr<ID3D11RenderTargetView> firstTarget, chromaTarget;
        UINT width = 0, height = 0;
    };

    explicit Softener(Device& device) : d(device) {
        auto compute = [&](const BYTE* code, size_t size) {
            ComPtr<ID3D11ComputeShader> result;
            checked(d.gpu->CreateComputeShader(code, size, nullptr, &result), "compute shader");
            return result;
        };
        auto pixel = [&](const BYTE* code, size_t size) {
            ComPtr<ID3D11PixelShader> result;
            checked(d.gpu->CreatePixelShader(code, size, nullptr, &result), "pixel shader");
            return result;
        };
        checked(d.gpu->CreateVertexShader(wholeMain, sizeof(wholeMain), nullptr, &whole), "vertex shader");
        rows = compute(softRows, sizeof(softRows));
        columns = compute(softColumns, sizeof(softColumns));
        blocks = compute(softBlocks, sizeof(softBlocks));
        copyFirst = pixel(wholeFirst, sizeof(wholeFirst));
        copyChroma = pixel(wholeChroma, sizeof(wholeChroma));
        mixFirst = pixel(softFirst, sizeof(softFirst));
        mixChroma = pixel(softChroma, sizeof(softChroma));
        D3D11_BLEND_DESC b{};
        auto& state = b.RenderTarget[0];
        state.BlendEnable = TRUE;
        state.SrcBlend = state.SrcBlendAlpha = D3D11_BLEND_SRC1_ALPHA;
        state.DestBlend = state.DestBlendAlpha = D3D11_BLEND_INV_SRC1_ALPHA;
        state.BlendOp = state.BlendOpAlpha = D3D11_BLEND_OP_ADD;
        state.RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        checked(d.gpu->CreateBlendState(&b, &partly), "blending");
        D3D11_RASTERIZER_DESC r{};
        r.FillMode = D3D11_FILL_SOLID;
        r.CullMode = D3D11_CULL_NONE;
        r.DepthClipEnable = r.ScissorEnable = TRUE;
        checked(d.gpu->CreateRasterizerState(&r, &raster), "rasterizer");
        D3D11_BUFFER_DESC p{};
        p.ByteWidth = sizeof(Values);
        p.Usage = D3D11_USAGE_DYNAMIC;
        p.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        p.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        checked(d.gpu->CreateBuffer(&p, nullptr, &constants), "blur settings");
    }

    // A copy of a picture with its parts done, in `to`. The texture may be larger than the picture, which starts at `left` and `top`.
    void soften(ID3D11ShaderResourceView* first, ID3D11ShaderResourceView* chroma, UINT width, UINT height, float left, float top,
                const Soft* soft, const Soft* end, Picture& to) {
        auto* const ctx = d.context.Get();
        if (to.width != width || to.height != height || !to.chroma != !chroma) {
            to = {};
            // Sixteen bits, so a smooth blur stays smooth.
            constexpr UINT bind = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
            const auto format = chroma ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R16G16B16A16_UNORM;
            to.first = d.texture(width, height, format, bind);
            to.firstView = d.view(to.first.Get(), 0, format);
            to.firstTarget = d.target(to.first.Get(), format);
            if (chroma) {
                to.chroma = d.texture(width / 2, height / 2, DXGI_FORMAT_R16G16_UNORM, bind);
                to.chromaView = d.view(to.chroma.Get(), 0, DXGI_FORMAT_R16G16_UNORM);
                to.chromaTarget = d.target(to.chroma.Get(), DXGI_FORMAT_R16G16_UNORM);
            }
            to.width = width;
            to.height = height;
        }
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->RSSetState(raster.Get());
        ctx->VSSetShader(whole.Get(), nullptr, 0);
        ID3D11ShaderResourceView* from[]{first, chroma};
        ctx->PSSetShaderResources(0, 2, from);
        draw(to, {0, 0, LONG(width), LONG(height)}, copyFirst, copyChroma, nullptr);
        for (; soft != end; ++soft) {
            const float w = soft->w, h = soft->h;
            Values values{{left + soft->x, top + soft->y, w, h}, {}, {soft->passes, soft->amount, soft->corner, chroma ? 0.f : 1.f}, {}};
            if (soft->block) {
                const float across = std::max(2.f, std::floor(w / soft->block)), down = std::max(2.f, std::floor(h / soft->block));
                values.blocks = {across, down, std::ceil(across / 2), std::ceil(down / 2)};
            } else values.keep = {kept(soft->across, soft->passes), kept(soft->down, soft->passes),
                                  kept(soft->across * soft->spread / 2, soft->passes), kept(soft->down * soft->spread / 2, soft->passes)};
            reserve(chroma ? size_t(w) * size_t(h) * 3 / 2 + 8 : size_t(w) * size_t(h) * 4);
            D3D11_MAPPED_SUBRESOURCE map{};
            checked(ctx->Map(constants.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &map), "blur settings");
            std::memcpy(map.pData, &values, sizeof(values));
            ctx->Unmap(constants.Get(), 0);
            unbind();
            ctx->CSSetConstantBuffers(1, 1, constants.GetAddressOf());
            ctx->CSSetShaderResources(0, 2, from);
            ctx->CSSetUnorderedAccessViews(0, 1, written.GetAddressOf(), nullptr);
            auto run = [&](const ComPtr<ID3D11ComputeShader>& shader, UINT x, UINT y) {
                ctx->CSSetShader(shader.Get(), nullptr, 0);
                ctx->Dispatch(x, y, chroma ? 3 : 4);
            };
            if (soft->block) run(blocks, (UINT(values.blocks[0]) + 7) / 8, (UINT(values.blocks[1]) + 7) / 8);
            else {
                run(rows, (UINT(h) + 63) / 64, 1);
                run(columns, (UINT(w) + 63) / 64, 1);
            }
            unbind();
            ctx->PSSetConstantBuffers(1, 1, constants.GetAddressOf());
            ctx->PSSetShaderResources(5, 1, read.GetAddressOf());
            const auto x = LONG(left + soft->x), y = LONG(top + soft->y);
            draw(to, {x, y, x + LONG(w), y + LONG(h)}, mixFirst, mixChroma, partly.Get());
            // The next part starts from what this one left.
            from[0] = to.firstView.Get();
            from[1] = to.chromaView.Get();
        }
        unbind();
    }

private:
    using Four = std::array<float, 4>;
    struct Values { Four part, keep, use, blocks; };

    Device& d;
    ComPtr<ID3D11VertexShader> whole;
    ComPtr<ID3D11ComputeShader> rows, columns, blocks;
    ComPtr<ID3D11PixelShader> copyFirst, copyChroma, mixFirst, mixChroma;
    ComPtr<ID3D11BlendState> partly;
    ComPtr<ID3D11RasterizerState> raster;
    ComPtr<ID3D11Buffer> constants, work;
    ComPtr<ID3D11UnorderedAccessView> written;
    ComPtr<ID3D11ShaderResourceView> read;
    size_t room = 0;

    // FFmpeg's own sum, for how much of the last average the next number leaves.
    static float kept(float sigma, float passes) {
        const double spread = double(sigma) * sigma / (2 * passes);
        return spread > 1e-6 ? float((1 + 2 * spread - std::sqrt(1 + 4 * spread)) / (2 * spread)) : 0;
    }

    void reserve(size_t numbers) {
        if (room >= numbers) return;
        D3D11_BUFFER_DESC desc{};
        desc.ByteWidth = UINT(numbers * 4);
        desc.BindFlags = D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE;
        desc.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_STRUCTURED;
        desc.StructureByteStride = 4;
        checked(d.gpu->CreateBuffer(&desc, nullptr, &work), "blur memory");
        checked(d.gpu->CreateUnorderedAccessView(work.Get(), nullptr, &written), "blur memory");
        checked(d.gpu->CreateShaderResourceView(work.Get(), nullptr, &read), "blur memory");
        room = numbers;
    }

    void draw(const Picture& to, const D3D11_RECT& box, const ComPtr<ID3D11PixelShader>& first, const ComPtr<ID3D11PixelShader>& chroma, ID3D11BlendState* blend) {
        auto* const ctx = d.context.Get();
        ctx->OMSetBlendState(blend, nullptr, 0xffffffff);
        for (const int half : {1, 2}) {
            if (half == 2 && !to.chroma) break;
            const D3D11_VIEWPORT area{0, 0, float(to.width / half), float(to.height / half), 0, 1};
            const D3D11_RECT inside{box.left / half, box.top / half, box.right / half, box.bottom / half};
            ctx->RSSetViewports(1, &area);
            ctx->RSSetScissorRects(1, &inside);
            ctx->OMSetRenderTargets(1, half == 1 ? to.firstTarget.GetAddressOf() : to.chromaTarget.GetAddressOf(), nullptr);
            ctx->PSSetShader((half == 1 ? first : chroma).Get(), nullptr, 0);
            ctx->Draw(3, 0);
        }
    }

    // Nothing may be read and written at once.
    void unbind() {
        ID3D11ShaderResourceView* const none[6]{};
        ID3D11UnorderedAccessView* const nowhere = nullptr;
        d.context->OMSetRenderTargets(0, nullptr, nullptr);
        d.context->PSSetShaderResources(0, 6, none);
        d.context->CSSetShaderResources(0, 2, none);
        d.context->CSSetUnorderedAccessViews(0, 1, &nowhere, nullptr);
    }
};

class Compositor {
public:
    explicit Compositor(Device& device) : d(device) {
        checked(d.gpu->CreateVertexShader(vertexMain, sizeof(vertexMain), nullptr, &vertex), "vertex shader");
        auto pixel = [&](const BYTE* code, size_t size) {
            ComPtr<ID3D11PixelShader> result;
            checked(d.gpu->CreatePixelShader(code, size, nullptr, &result), "pixel shader");
            return result;
        };
        luma = pixel(lumaMain, sizeof(lumaMain));
        chroma = pixel(chromaMain, sizeof(chromaMain));
        lumaExact = pixel(lumaCopy, sizeof(lumaCopy));
        chromaExact = pixel(chromaCopy, sizeof(chromaCopy));
        lumaMix = pixel(lumaBlend, sizeof(lumaBlend));
        chromaMix = pixel(chromaBlend, sizeof(chromaBlend));
        color = pixel(colorMain, sizeof(colorMain));
        colorMix = pixel(colorBlend, sizeof(colorBlend));
        D3D11_SAMPLER_DESC s{};
        s.AddressU = s.AddressV = s.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        s.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        s.ComparisonFunc = D3D11_COMPARISON_NEVER;
        s.MaxAnisotropy = 1;
        checked(d.gpu->CreateSamplerState(&s, &sampler), "sampler");
        D3D11_BLEND_DESC b{};
        auto& state = b.RenderTarget[0];
        state.BlendEnable = TRUE;
        state.SrcBlend = state.SrcBlendAlpha = D3D11_BLEND_ONE;
        state.DestBlend = state.DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
        state.BlendOp = state.BlendOpAlpha = D3D11_BLEND_OP_ADD;
        state.RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
        checked(d.gpu->CreateBlendState(&b, &over), "blending");
        D3D11_RASTERIZER_DESC r{};
        r.FillMode = D3D11_FILL_SOLID;
        r.CullMode = D3D11_CULL_NONE;
        r.DepthClipEnable = r.ScissorEnable = TRUE;
        checked(d.gpu->CreateRasterizerState(&r, &raster), "rasterizer");
        D3D11_BUFFER_DESC p{};
        p.ByteWidth = sizeof(Constants);
        p.Usage = D3D11_USAGE_DYNAMIC;
        p.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
        p.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        checked(d.gpu->CreateBuffer(&p, nullptr, &constants), "layer settings");
    }

    // Loads the color tables of a request, so one that is missing stops it before the first picture.
    void prepare(const Request& request) {
        looks.clear();
        for (const auto& path : request.looks) {
            auto found = std::find_if(recent.begin(), recent.end(), [&](const auto& look) { return look.first == path; });
            if (found == recent.end()) found = recent.insert(found, {path, std::make_shared<Look>(d, path)});
            std::rotate(recent.begin(), found, found + 1);
            looks.push_back(recent.front().second);
        }
        if (recent.size() > 16) recent.resize(16);
    }

    // Draws one picture. Throws before that when a blurred part doesn't fit.
    void draw(const Target& target, const Request& request, uint32_t frame, Library<Media>& library) {
        const Layer* const layers = request.begin(frame);
        const size_t count = size_t(request.end(frame) - layers), offset = size_t(layers - request.layers.data());
        const float width = float(request.width), height = float(request.height);
        // Every recording moves on by one picture, whether or not its layer turns out to matter.
        inputs.clear();
        done.clear();
        bool recorded = false; // A check shifts the colors of a recording and everything over it.
        for (size_t i = 0; i < count; ++i) {
            if (layers[i].opacity == 0) continue;
            Input next = input(library, offset + i);
            next.layer = &layers[i];
            recorded |= request.check && next.kind != Input::Image;
            next.shifted = recorded;
            if (!reach(next, width, height)) continue;
            if (layers[i].softs) soften(next, request.softs.data() + layers[i].firstSoft, layers[i].softs);
            inputs.push_back(next);
        }
        auto* const ctx = d.context.Get();
        auto untouched = [&](const Input& in) {
            return in.kind == Input::Recording && !target.rgb && in.layer->unchanged(request.width, request.height) &&
                   in.width == width && in.height == height;
        };
        if (inputs.size() == 1 && !target.second && untouched(inputs[0])) {
            const auto& only = inputs[0];
            const D3D11_BOX box{UINT(only.x), UINT(only.y), 0, UINT(only.x + width), UINT(only.y + height), 1};
            ctx->CopySubresourceRegion(target.first.Get(), 0, 0, 0, 0, only.texture, only.slice, &box);
            return;
        }
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
        ctx->RSSetState(raster.Get());
        ctx->VSSetShader(vertex.Get(), nullptr, 0);
        ctx->VSSetConstantBuffers(0, 1, constants.GetAddressOf());
        ctx->PSSetConstantBuffers(0, 1, constants.GetAddressOf());
        ctx->PSSetSamplers(0, 1, sampler.GetAddressOf());
        // An opaque recording over the whole canvas needs neither a background nor blending.
        auto covers = [&](const Input& in) { return in.kind == Input::Recording && in.layer->covers(width, height); };
        if (inputs.empty() || !covers(inputs[0])) {
            constexpr float black[]{0, 0, 0, 1}, y[]{16 / 255.f, 0, 0, 1}, uv[]{128 / 255.f, 128 / 255.f, 0, 1};
            ctx->ClearRenderTargetView(target.firstView.Get(), target.rgb ? black : y);
            if (!target.rgb) ctx->ClearRenderTargetView(target.secondView.Get(), uv);
        }
        for (const auto& from : inputs) {
            const auto& layer = *from.layer;
            const bool mix = layer.blend != Blend::Normal;
            const auto shadow = layer.shadowOr(request.height);
            const Four crop{from.x + layer.crop.x * from.width, from.y + layer.crop.y * from.height, layer.crop.w * from.width, layer.crop.h * from.height};
            const float across = crop[2] / layer.dest.w, down = crop[3] / layer.dest.h;
            auto own = [&](float r, float g, float b, float a) { return target.rgb || mix ? Four{r, g, b, a} : coded(r, g, b, a); };
            const auto fall = layer.turn.back(shadow[0], shadow[1]);
            const auto& seen = layer.mask;
            const Turn window(seen[5]);
            const Look* const look = layer.look ? looks[layer.look - 1].get() : nullptr;
            const auto n = look ? look->numbers : LookFile::Numbers{};
            const Constants values{
                {layer.dest.x, layer.dest.y, layer.dest.w, layer.dest.h},
                crop,
                {width, height, float(from.kind), float(uint32_t(layer.blend))},
                {layer.opacity, layer.radius, layer.border, layer.shadow ? 1.f : 0.f},
                own(layer.borderRGBA[0], layer.borderRGBA[1], layer.borderRGBA[2], layer.borderRGBA[3]),
                {fall[0], fall[1], shadow[2], shadow[3]},
                own(shadow[4], shadow[5], shadow[6], 0),
                {1 / from.textureWidth, 1 / from.textureHeight, request.check ? 64.f : 0.f, from.shifted ? 1.f : 0.f},
                {layer.flipX ? crop[0] + crop[2] : crop[0], layer.flipY ? crop[1] + crop[3] : crop[1],
                 layer.flipX ? -across : across, layer.flipY ? -down : down},
                {layer.turn.x, layer.turn.y, layer.turn.any() ? 1.f : 0.f, look ? 1.f : 0.f},
                {seen[0], seen[1], seen[2], seen[3]},
                {seen[4], layer.masked ? 1 / seen[6] : 0, window.x, window.y},
                {n.from, look ? (look->size - 1) / (n.to - n.from) : 0, look ? look->size - 1 : 0, !layer.masked ? 0.f : seen[7] > 0 ? -1.f : 1.f},
                // 255 in eight bits is 65280 in sixteen.
                {from.deep ? 65535.f / 65280 : 1.f, n.offset, n.scale, n.chroma},
                {n.rv, n.gu, n.gv, n.bu},
                own(layer.fade[2], layer.fade[3], layer.fade[4], layer.fade[0]),
                {layer.fade[1], layer.faded ? 1.f : 0.f, target.rgb || mix ? 1.f : 0.f, 0}};
            D3D11_MAPPED_SUBRESOURCE map{};
            checked(ctx->Map(constants.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &map), "layer settings");
            std::memcpy(map.pData, &values, sizeof(values));
            ctx->Unmap(constants.Get(), 0);
            if (mix) copyUnder(target, request.width, request.height);
            ID3D11ShaderResourceView* const views[]{from.main, from.chroma, mix ? under.first.Get() : nullptr, mix ? under.second.Get() : nullptr,
                                                    look ? look->view.Get() : nullptr};
            ctx->PSSetShaderResources(0, 5, views);
            ctx->OMSetBlendState(covers(from) ? nullptr : over.Get(), nullptr, 0xffffffff);
            if (target.rgb) {
                pass(target.firstView.Get(), width, height, from.reach, mix ? colorMix : color);
                continue;
            }
            const bool exact = untouched(from);
            const D3D11_RECT half{from.reach.left / 2, from.reach.top / 2, (from.reach.right + 1) / 2, (from.reach.bottom + 1) / 2};
            pass(target.firstView.Get(), width, height, from.reach, exact ? lumaExact : mix ? lumaMix : luma);
            pass(target.secondView.Get(), width / 2, height / 2, half, exact ? chromaExact : mix ? chromaMix : chroma);
        }
        release();
    }

private:
    using Four = std::array<float, 4>;
    struct Constants { Four dest, crop, canvas, style, border, shadow, tint, source, map, turn, mask, window, shades, codes, matrix, fade, left; };
    // A layer's source, wherever it came from. A recording has a color plane.
    struct Input {
        enum Kind { Image, Recording, Graphic };
        Kind kind = Image;
        ID3D11ShaderResourceView *main = nullptr, *chroma = nullptr;
        ID3D11Texture2D* texture = nullptr;
        UINT slice = 0;
        float x = 0, y = 0, width = 0, height = 0, textureWidth = 0, textureHeight = 0;
        ProRes::Area visible{};
        bool deep = false; // Ten bits a number, at the top of sixteen.
        const Layer* layer = nullptr;
        bool shifted = false;
        D3D11_RECT reach{}; // The part of the canvas that it can change.
    };
    struct Copy {
        ComPtr<ID3D11Texture2D> texture, more;
        ComPtr<ID3D11ShaderResourceView> first, second;
        UINT width = 0, height = 0;
        DXGI_FORMAT format = DXGI_FORMAT_UNKNOWN;
    };

    Device& d;
    ComPtr<ID3D11VertexShader> vertex;
    ComPtr<ID3D11PixelShader> luma, chroma, lumaExact, chromaExact, lumaMix, chromaMix, color, colorMix;
    ComPtr<ID3D11SamplerState> sampler;
    ComPtr<ID3D11BlendState> over;
    ComPtr<ID3D11RasterizerState> raster;
    ComPtr<ID3D11Buffer> constants;
    std::vector<std::shared_ptr<const Look>> looks;                          // Those of this request.
    std::vector<std::pair<std::string, std::shared_ptr<const Look>>> recent; // The latest first.
    std::vector<Input> inputs;
    std::vector<Copy> readable; // For decoders whose own surfaces a shader cannot read.
    // What is blurred of this picture. The same source can be in it more than once.
    struct Blurred { ID3D11ShaderResourceView* from; const Soft* soft; size_t count, slot; };
    std::unique_ptr<Softener> softener; // Few requests need it.
    std::vector<Softener::Picture> softened;
    std::vector<Blurred> done;
    Copy under;

    static Four coded(float r, float g, float b, float a) {
        const float y = .2126f * r + .7152f * g + .0722f * b;
        return {(16 + 219 * y) / 255, (128 + 224 * (b - y) / 1.8556f) / 255, (128 + 224 * (r - y) / 1.5748f) / 255, a};
    }

    // Nothing may stay bound that is drawn on, copied or handed to the encoder next.
    void release() {
        ID3D11ShaderResourceView* const none[5]{};
        d.context->PSSetShaderResources(0, 5, none);
        d.context->OMSetRenderTargets(0, nullptr, nullptr);
    }

    // Find where a layer shows. Graphics are mostly clear, and drawing nothing takes as long as
    // drawing something. False if there is nothing to draw.
    static bool reach(Input& in, float width, float height) {
        in.reach = {0, 0, LONG(width), LONG(height)};
        const auto& l = *in.layer;
        if (in.kind != Input::Graphic || l.border > 0 || l.shadow || l.softs) return true;
        if (!in.visible.width) return false;
        const float across = l.dest.w / (l.crop.w * in.width), down = l.dest.h / (l.crop.h * in.height);
        const float seenX = float(in.visible.x) - l.crop.x * in.width, seenY = float(in.visible.y) - l.crop.y * in.height;
        const float left = l.dest.x + (l.flipX ? l.crop.w * in.width - seenX - float(in.visible.width) : seenX) * across;
        const float top = l.dest.y + (l.flipY ? l.crop.h * in.height - seenY - float(in.visible.height) : seenY) * down;
        // A filter reaches two source pixels further when it enlarges, or two canvas pixels.
        const float x = 2 * std::max(across, 1.f) + 1, y = 2 * std::max(down, 1.f) + 1;
        const auto box = l.around({left - x, top - y, float(in.visible.width) * across + 2 * x, float(in.visible.height) * down + 2 * y});
        in.reach.left = LONG(std::clamp(std::floor(box.x), 0.f, width));
        in.reach.top = LONG(std::clamp(std::floor(box.y), 0.f, height));
        in.reach.right = LONG(std::clamp(std::ceil(box.x + box.w), 0.f, width));
        in.reach.bottom = LONG(std::clamp(std::ceil(box.y + box.h), 0.f, height));
        return in.reach.left < in.reach.right && in.reach.top < in.reach.bottom;
    }

    void pass(ID3D11RenderTargetView* view, float width, float height, const D3D11_RECT& reach, const ComPtr<ID3D11PixelShader>& shader) {
        auto* const ctx = d.context.Get();
        const D3D11_VIEWPORT area{0, 0, width, height, 0, 1};
        ctx->RSSetScissorRects(1, &reach);
        ctx->OMSetRenderTargets(1, &view, nullptr);
        ctx->RSSetViewports(1, &area);
        ctx->PSSetShader(shader.Get(), nullptr, 0);
        ctx->Draw(4, 0);
    }

    Input input(Library<Media>& library, size_t layer) {
        if (const Still* still = library.still(layer)) {
            const float w = float(still->width), h = float(still->height);
            return {Input::Image, still->view.Get(), nullptr, still->texture.Get(), 0, 0, 0, w, h, w, h};
        }
        const Movie& movie = library.movie(layer);
        const auto& surface = library.surface(layer);
        Input result{surface.graphic ? Input::Graphic : Input::Recording, surface.luma.Get(), surface.chroma.Get(), surface.texture.Get(),
                     surface.slice, float(movie.cropX), float(movie.cropY), float(movie.width), float(movie.height),
                     float(surface.width), float(surface.height), surface.visible, movie.depth > 8};
        if (result.main) return result;
        const size_t slot = inputs.size();
        if (readable.size() <= slot) readable.resize(slot + 1);
        auto& copy = readable[slot];
        const auto format = result.deep ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
        if (copy.width != surface.width || copy.height != surface.height || copy.format != format) {
            copy = {};
            copy.texture = d.texture(surface.width, surface.height, format, D3D11_BIND_SHADER_RESOURCE);
            copy.first = d.view(copy.texture.Get(), 0, result.deep ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM);
            copy.second = d.view(copy.texture.Get(), 0, result.deep ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM);
            copy.width = surface.width;
            copy.height = surface.height;
            copy.format = format;
        }
        d.context->CopySubresourceRegion(copy.texture.Get(), 0, 0, 0, 0, surface.texture.Get(), surface.slice, nullptr);
        result.main = copy.first.Get();
        result.chroma = copy.second.Get();
        result.texture = copy.texture.Get();
        result.slice = 0;
        return result;
    }

    void soften(Input& in, const Soft* soft, size_t count) {
        const auto same = std::find_if(done.begin(), done.end(), [&](const Blurred& other) {
            return other.from == in.main && other.count == count && !std::memcmp(other.soft, soft, count * sizeof(Soft));
        });
        size_t slot = done.size();
        if (same != done.end()) slot = same->slot;
        else {
            for (size_t i = 0; i < count; ++i) soft[i].check(in.width, in.height, in.chroma);
            if (!softener) softener = std::make_unique<Softener>(d);
            if (softened.size() <= slot) softened.resize(slot + 1);
            softener->soften(in.main, in.chroma, UINT(in.textureWidth), UINT(in.textureHeight), in.x, in.y, soft, soft + count, softened[slot]);
            done.push_back({in.main, soft, count, slot});
        }
        in.main = softened[slot].firstView.Get();
        in.chroma = softened[slot].chromaView.Get();
    }

    // A blend mode reads what is already there, and a shader cannot read the surface it draws on.
    void copyUnder(const Target& target, UINT width, UINT height) {
        release();
        D3D11_TEXTURE2D_DESC desc{};
        target.first->GetDesc(&desc);
        if (under.width != width || under.height != height || under.format != desc.Format) {
            under = {};
            under.texture = d.texture(width, height, desc.Format, D3D11_BIND_SHADER_RESOURCE);
            if (target.second) under.more = d.texture(width / 2, height / 2, DXGI_FORMAT_R8G8_UNORM, D3D11_BIND_SHADER_RESOURCE);
            under.first = d.view(under.texture.Get(), 0, target.rgb ? DXGI_FORMAT_B8G8R8A8_UNORM : DXGI_FORMAT_R8_UNORM);
            if (!target.rgb) under.second = d.view(target.second ? under.more.Get() : under.texture.Get(), 0, DXGI_FORMAT_R8G8_UNORM);
            under.width = width;
            under.height = height;
            under.format = desc.Format;
        }
        d.context->CopyResource(under.texture.Get(), target.first.Get());
        if (target.second) d.context->CopyResource(under.more.Get(), target.second.Get());
    }
};
