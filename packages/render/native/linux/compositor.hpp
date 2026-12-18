#pragma once
// Draw the layers of one picture, straight into the encoder's own planes for a movie, or in RGB for
// a still. Every call only asks the GPU. Nothing waits here.

#include "../shared/look.hpp"
#include "layer.hpp"
#include "media.hpp"
#include <array>

// Something to draw on: luma followed by color at half the resolution, or BGRA.
struct Target {
    Rows rows;
    bool rgb = false;
    Target() = default;
    Target(uint32_t width, uint32_t height, bool rgb) : rows(rgb ? size_t(width) * 4 : width, rgb ? height : height * 3 / 2), rgb(rgb) {}
};

// A color table on the GPU.
struct Look {
    explicit Look(const std::string& path) {
        const LookFile file(path);
        size = file.size;
        numbers = file.numbers;
        const size_t across = size_t(size) * size; // Red, then green. Each blue is a row.
        rows = Rows(across * 8, size);
        cuda::Copy copy;
        copy.fromKind = 1;
        copy.fromHost = file.colors();
        copy.fromPitch = copy.width = across * 8;
        copy.to = rows.data;
        copy.toPitch = rows.pitch;
        copy.height = size;
        checked(cuda::driver().copy(&copy), "upload a color table");
        texture = readable(rows.data, rows.pitch, 4, across, size, Numbers::Table);
    }
    Look(const Look&) = delete;
    ~Look() {
        cuda::driver().streamWait(nullptr); // It may still be being read.
        cuda::driver().textureDestroy(texture);
    }
    Rows rows;
    cuda::Texture texture = 0;
    uint32_t size = 0;
    LookFile::Numbers numbers;
};

// Blurs or pixelates parts of a source, before it is drawn.
class Softener {
public:
    // A copy in sixteen bits, so a smooth blur stays smooth. All of an image or a graphic is in the first part.
    struct Picture {
        Rows first, chroma;
        cuda::Texture firstTexture = 0, chromaTexture = 0;
        uint32_t width = 0, height = 0;

        Picture() = default;
        Picture(uint32_t width, uint32_t height, bool paired) : first(size_t(width) * (paired ? 2 : 8), height), width(width), height(height) {
            firstTexture = readable(first.data, first.pitch, paired ? 1 : 4, width, height, Numbers::Deep);
            if (!paired) return;
            chroma = Rows(size_t(width / 2) * 4, height / 2);
            chromaTexture = readable(chroma.data, chroma.pitch, 2, width / 2, height / 2, Numbers::Deep);
        }
        Picture(Picture&& other) noexcept { *this = std::move(other); }
        Picture& operator=(Picture&& other) noexcept {
            std::swap(first, other.first);
            std::swap(chroma, other.chroma);
            std::swap(firstTexture, other.firstTexture);
            std::swap(chromaTexture, other.chromaTexture);
            std::swap(width, other.width);
            std::swap(height, other.height);
            return *this;
        }
        ~Picture() {
            if (!width) return;
            cuda::driver().streamWait(nullptr); // It may still be being read.
            if (firstTexture) cuda::driver().textureDestroy(firstTexture);
            if (chromaTexture) cuda::driver().textureDestroy(chromaTexture);
        }
    };

    explicit Softener(Device& d) : rows(d.kernel("softRows")), columns(d.kernel("softColumns")), blocks(d.kernel("softBlocks")),
                                   whole(d.kernel("softCopy")), part(d.kernel("softMix")) {}

    // The picture with its parts done, in `to`. It starts at `left` and `top` in what the decoder made.
    void soften(cuda::Texture main, cuda::Texture chroma, uint32_t width, uint32_t height, float left, float top, const Soft* soft, const Soft* end, Picture& to) {
        if (to.width != width || to.height != height || !to.chromaTexture != !chroma) to = Picture(width, height, chroma);
        Deep deep{reinterpret_cast<unsigned short*>(to.first.data), reinterpret_cast<unsigned short*>(to.chroma.data),
                  int(to.first.pitch / 2), int(to.chroma.pitch / 2), int(width), int(height)};
        SoftValues v{};
        v.main = main;
        v.chroma = chroma;
        void* copy[]{&v, &deep};
        launch(whole, width, height, 16, 8, copy);
        for (; soft != end; ++soft) {
            v.left = int(left + soft->x);
            v.top = int(top + soft->y);
            v.width = int(soft->w);
            v.height = int(soft->h);
            v.passes = int(soft->passes);
            v.amount = soft->amount;
            v.corner = soft->corner;
            const float sigmas[]{soft->across, soft->down, soft->across * soft->spread / 2, soft->down * soft->spread / 2};
            for (size_t i = 0; i < 4; ++i) v.keep[i] = soft->block ? 0 : kept(sigmas[i], soft->passes);
            for (int& n : v.blocks) n = 0;
            if (soft->block) {
                v.blocks[0] = std::max(2, int(soft->w / soft->block));
                v.blocks[1] = std::max(2, int(soft->h / soft->block));
                v.blocks[2] = (v.blocks[0] + 1) / 2;
                v.blocks[3] = (v.blocks[1] + 1) / 2;
            }
            const size_t numbers = chroma ? size_t(v.width) * size_t(v.height) * 3 / 2 + 8 : size_t(v.width) * size_t(v.height) * 4;
            const unsigned sheets = chroma ? 3 : 4;
            if (room < numbers) {
                checked(cuda::driver().streamWait(nullptr), "GPU");
                work = Rows(numbers * 4, 1);
                room = numbers;
            }
            void* values[]{&v, &work.data};
            if (soft->block) launch(blocks, unsigned(v.blocks[0] * v.blocks[1]), sheets, 64, 1, values);
            else {
                launch(rows, unsigned(v.height), sheets, 64, 1, values);
                launch(columns, unsigned(v.width), sheets, 64, 1, values);
            }
            void* finish[]{&v, &deep, &work.data};
            launch(part, unsigned(v.width), unsigned(v.height), 16, 8, finish);
            // The next part starts from what this one left.
            v.main = to.firstTexture;
            v.chroma = to.chromaTexture;
        }
    }

private:
    const cuda::Function rows, columns, blocks, whole, part;
    Rows work;
    size_t room = 0;

    // FFmpeg's own sum, for how much of the last average the next number leaves.
    static float kept(float sigma, float passes) {
        const double spread = double(sigma) * sigma / (2 * passes);
        return spread > 1e-6 ? float((1 + 2 * spread - std::sqrt(1 + 4 * spread)) / (2 * spread)) : 0;
    }
    static void launch(cuda::Function kernel, unsigned across, unsigned down, unsigned side, unsigned lines, void** values) {
        checked(cuda::driver().launch(kernel, (across + side - 1) / side, (down + lines - 1) / lines, 1, side, lines, 1, 0, nullptr, values, nullptr), "blur a layer");
    }
};

class Compositor {
public:
    explicit Compositor(Device& device) : d(device), paint(d.kernel("paint")), mix(d.kernel("mix")), still(d.kernel("still")) {}
    ~Compositor() {
        api.streamWait(nullptr);
        if (below) api.textureDestroy(below);
    }

    // Loads the color tables of a request, so one that is missing stops it before the first picture.
    void prepare(const Request& request) {
        looks.clear();
        for (const auto& path : request.looks) {
            auto found = std::find_if(recent.begin(), recent.end(), [&](const auto& look) { return look.first == path; });
            if (found == recent.end()) found = recent.insert(found, {path, std::make_shared<Look>(path)});
            std::rotate(recent.begin(), found, found + 1);
            looks.push_back(recent.front().second);
        }
        if (recent.size() > 16) recent.resize(16);
    }

    void draw(const Target& target, const Request& request, uint32_t frame, Library<Media>& library) {
        const Layer* const layers = request.begin(frame);
        const size_t count = size_t(request.end(frame) - layers), offset = size_t(layers - request.layers.data());
        const float width = float(request.width), height = float(request.height);
        // Every recording moves on by one picture, whether or not its layer turns out to matter.
        inputs.clear();
        for (size_t i = 0; i < count; ++i) inputs.push_back(layers[i].opacity == 0 ? Input{} : input(library, offset + i));
        auto untouched = [&](size_t i) {
            return inputs[i].kind == 1 && !target.rgb && layers[i].unchanged(request.width, request.height) &&
                   inputs[i].width == width && inputs[i].height == height;
        };
        // What lies under an opaque recording over the whole canvas never shows.
        auto covers = [&](size_t i) { return inputs[i].kind == 1 && layers[i].covers(width, height); };
        size_t first = count;
        while (first && !covers(first - 1)) --first;
        if (first) --first;
        else clear(target, request);
        done.clear();
        bool recorded = false; // A check shifts the colors of a recording and everything over it.
        for (size_t i = 0; i < first; ++i) recorded |= request.check && inputs[i].kind;
        for (size_t i = first; i < count; ++i) {
            const auto& layer = layers[i];
            auto& from = inputs[i];
            if (!from.main) continue;
            recorded |= request.check && from.kind;
            if (layer.softs) soften(from, request.softs.data() + layer.firstSoft, layer.softs);
            if (untouched(i)) copy(target, request, *from.surface, from);
            else launch(target, request, layer, from, recorded);
        }
    }

private:
    // A layer's source, wherever it came from.
    struct Input {
        cuda::Texture main = 0, chroma = 0;
        int kind = 0; // As in LayerValues.
        float x = 0, y = 0, width = 0, height = 0;
        const Surface* surface = nullptr;
    };

    const cuda::Driver& api = cuda::driver();
    Device& d;
    const cuda::Function paint, mix, still;
    std::vector<Input> inputs;
    // What is blurred of this picture. The same source can be in it more than once.
    struct Blurred { cuda::Texture from; const Soft* soft; size_t count, slot; };
    std::unique_ptr<Softener> softener; // Few requests need it.
    std::vector<Softener::Picture> softened;
    std::vector<Blurred> done;
    std::vector<std::shared_ptr<const Look>> looks;                          // Those of this request.
    std::vector<std::pair<std::string, std::shared_ptr<const Look>>> recent; // The latest first.
    Rows under; // A copy of the canvas's color plane, for a blend mode.
    cuda::Texture below = 0;
    uint32_t belowWidth = 0, belowHeight = 0;

    Input input(Library<Media>& library, size_t layer) {
        if (const Still* image = library.still(layer))
            return {image->texture, 0, 0, 0, 0, float(image->width), float(image->height), nullptr};
        const Movie& movie = library.movie(layer);
        const Surface& surface = library.surface(layer);
        return {surface.main, surface.chroma, surface.chroma ? 1 : 2, float(movie.cropX), float(movie.cropY),
                float(movie.width), float(movie.height), &surface};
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
            softener->soften(in.main, in.chroma, in.surface ? in.surface->width : uint32_t(in.width), in.surface ? in.surface->height : uint32_t(in.height),
                             in.x, in.y, soft, soft + count, softened[slot]);
            done.push_back({in.main, soft, count, slot});
        }
        in.main = softened[slot].firstTexture;
        in.chroma = softened[slot].chromaTexture;
    }

    void clear(const Target& target, const Request& request) {
        const auto [data, pitch] = std::pair(target.rows.data, target.rows.pitch);
        if (target.rgb) return checked(api.fill32(data, pitch, 0xff000000, request.width, request.height, nullptr), "clear the canvas");
        checked(api.fill8(data, pitch, 16, request.width, request.height, nullptr), "clear the canvas");
        checked(api.fill8(data + pitch * request.height, pitch, 128, request.width, request.height / 2, nullptr), "clear the canvas");
    }

    // The recording's own samples, exactly.
    void copy(const Target& target, const Request& request, const Surface& from, const Input& at) {
        cuda::Copy rows;
        rows.from = from.data;
        rows.fromPitch = from.pitch;
        rows.fromX = size_t(at.x);
        rows.fromY = size_t(at.y);
        rows.to = target.rows.data;
        rows.toPitch = target.rows.pitch;
        rows.width = request.width;
        rows.height = request.height;
        checked(api.copyLater(&rows, nullptr), "copy a picture");
        rows.fromY = from.height + size_t(at.y) / 2;
        rows.toY = request.height;
        rows.height = request.height / 2;
        checked(api.copyLater(&rows, nullptr), "copy a picture");
    }

    void launch(const Target& target, const Request& request, const Layer& layer, const Input& from, bool recorded) {
        const bool mixes = layer.blend != Blend::Normal, coded = !target.rgb && !mixes;
        const auto shadow = layer.shadowOr(request.height);
        LayerValues v{};
        v.x = layer.dest.x;
        v.y = layer.dest.y;
        v.w = layer.dest.w;
        v.h = layer.dest.h;
        v.cropX = from.x + layer.crop.x * from.width;
        v.cropY = from.y + layer.crop.y * from.height;
        v.cropW = layer.crop.w * from.width;
        v.cropH = layer.crop.h * from.height;
        v.flipX = layer.flipX;
        v.flipY = layer.flipY;
        v.turned = layer.turn.any();
        v.turnX = layer.turn.x;
        v.turnY = layer.turn.y;
        v.opacity = layer.opacity;
        v.radius = layer.radius;
        v.border = layer.border;
        v.borderColor[3] = layer.borderRGBA[3];
        color(v.borderColor, layer.borderRGBA[0], layer.borderRGBA[1], layer.borderRGBA[2], coded);
        if (layer.shadow) {
            const auto fall = layer.turn.back(shadow[0], shadow[1]);
            v.shadowX = fall[0];
            v.shadowY = fall[1];
            v.sigma = shadow[2];
            v.shadowOpacity = shadow[3];
            color(v.tint, shadow[4], shadow[5], shadow[6], coded);
        }
        if (layer.masked) {
            const auto& m = layer.mask;
            const Turn turn(m[5]);
            v.masked = m[7] > 0 ? -1 : 1;
            v.maskX = m[0];
            v.maskY = m[1];
            v.maskW = m[2];
            v.maskH = m[3];
            v.maskRadius = m[4];
            v.maskFade = 1 / m[6];
            v.maskTurnX = turn.x;
            v.maskTurnY = turn.y;
        }
        if (layer.faded) {
            v.faded = 1;
            v.rgb = !coded;
            v.lumaLeft = layer.fade[0];
            v.colorLeft = layer.fade[1];
            color(v.fade, layer.fade[2], layer.fade[3], layer.fade[4], coded);
        }
        v.kind = from.kind;
        v.blend = int(layer.blend);
        v.most = request.check ? 64 : 0;
        v.shift = recorded;
        v.main = from.main;
        v.chroma = from.chroma;
        const bool deep = from.surface && from.surface->deep;
        if (layer.look) {
            const Look& look = *looks[layer.look - 1];
            const auto& n = look.numbers;
            v.look = look.texture;
            v.from = n.from;
            v.shades = float(look.size);
            v.steps = (v.shades - 1) / (n.to - n.from);
            v.offset = n.offset;
            v.scale = n.scale;
            v.chromaScale = n.chroma;
            v.rv = n.rv;
            v.gu = n.gu;
            v.gv = n.gv;
            v.bu = n.bu;
            v.codes = deep ? 65535.f / 65280 : 1; // 255 in eight bits is 65280 in sixteen.
        }

        // One pixel past every edge, so a block of color that is only partly covered still counts.
        const float pad = 1 + v.border + (layer.shadow ? 3 * v.sigma + std::hypot(v.shadowX, v.shadowY) : 0);
        float left = v.x - pad, top = v.y - pad, right = v.x + v.w + pad, bottom = v.y + v.h + pad;
        if (from.kind == 2 && !layer.shadow && v.border <= 0 && !layer.softs) {
            // Most of a graphic is clear. Leave that out, but not the pixels that a filter spreads into it.
            const auto& seen = from.surface->seen;
            const float scaleX = v.w / v.cropW, scaleY = v.h / v.cropH, alongX = 1 + 2 * std::max(1.f, scaleX), alongY = 1 + 2 * std::max(1.f, scaleY);
            const float seenX = float(seen.x) - v.cropX, seenY = float(seen.y) - v.cropY;
            const float startX = v.x + (layer.flipX ? v.cropW - seenX - float(seen.width) : seenX) * scaleX;
            const float startY = v.y + (layer.flipY ? v.cropH - seenY - float(seen.height) : seenY) * scaleY;
            left = std::max(left, startX - alongX);
            top = std::max(top, startY - alongY);
            right = std::min(right, startX + float(seen.width) * scaleX + alongX);
            bottom = std::min(bottom, startY + float(seen.height) * scaleY + alongY);
            if (!seen.width || left >= right || top >= bottom) return;
        }
        const auto box = layer.around({left, top, right - left, bottom - top});
        left = box.x;
        top = box.y;
        right = box.x + box.w;
        bottom = box.y + box.h;
        const float step = target.rgb ? 1 : 2;
        auto within = [step](float at, uint32_t size) { return int(std::clamp(at, 0.f, float(size / uint32_t(step)))); };
        Region region{within(std::floor(left / step), request.width), within(std::floor(top / step), request.height), 0, 0};
        region.columns = within(std::ceil(right / step), request.width) - region.left;
        region.rows = within(std::ceil(bottom / step), request.height) - region.top;
        if (region.columns <= 0 || region.rows <= 0) return;
        Canvas canvas{reinterpret_cast<unsigned char*>(target.rows.data), int(target.rows.pitch), int(request.width), int(request.height)};
        if (mixes && !target.rgb) copyUnder(target, request);
        void* values[]{&v, &canvas, &region, &below};
        constexpr unsigned side = 16, lines = 8;
        checked(api.launch(target.rgb ? still : mixes ? mix : paint, (unsigned(region.columns) + side - 1) / side, (unsigned(region.rows) + lines - 1) / lines, 1,
                           side, lines, 1, 0, nullptr, values, nullptr), "draw a layer");
    }

    static void color(float* out, float r, float g, float b, bool coded) {
        const float y = .2126f * r + .7152f * g + .0722f * b;
        out[0] = coded ? (16 + 219 * y) / 255 : r;
        out[1] = coded ? (128 + 224 * (b - y) / 1.8556f) / 255 : g;
        out[2] = coded ? (128 + 224 * (r - y) / 1.5748f) / 255 : b;
    }

    // A blend mode reads the color around each pixel, which its neighbours are about to change.
    void copyUnder(const Target& target, const Request& request) {
        if (belowWidth != request.width || belowHeight != request.height) {
            checked(api.streamWait(nullptr), "GPU");
            if (below) api.textureDestroy(std::exchange(below, 0));
            under = Rows(request.width, request.height / 2);
            below = readable(under.data, under.pitch, 2, request.width / 2, request.height / 2);
            belowWidth = request.width;
            belowHeight = request.height;
        }
        cuda::Copy rows;
        rows.from = target.rows.data;
        rows.fromPitch = target.rows.pitch;
        rows.fromY = request.height;
        rows.to = under.data;
        rows.toPitch = under.pitch;
        rows.width = request.width;
        rows.height = request.height / 2;
        checked(api.copyLater(&rows, nullptr), "copy a picture");
    }
};
