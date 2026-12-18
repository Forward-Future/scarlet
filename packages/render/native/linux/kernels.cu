// One launch per layer. A movie's pictures stay in the encoder's own Rec. 709 studio codes from the
// recording to the encoder, so a camera's samples are never converted and rounded twice. Every color
// is premultiplied, and layers go over the canvas in 8 bits.
// The rules match picture() in ../mac/Frames.mm and ../windows/shaders.hlsl.

#include "layer.hpp"

using byte = unsigned char;
#define INLINE __device__ __forceinline__

INLINE float2 operator+(float2 a, float2 b) { return {a.x + b.x, a.y + b.y}; }
INLINE float2 operator*(float2 a, float b) { return {a.x * b, a.y * b}; }
INLINE float4 operator+(float4 a, float4 b) { return {a.x + b.x, a.y + b.y, a.z + b.z, a.w + b.w}; }
INLINE float4 operator*(float4 a, float b) { return {a.x * b, a.y * b, a.z * b, a.w * b}; }
INLINE float clamp(float v, float low, float high) { return fminf(fmaxf(v, low), high); }
INLINE float unit(float v) { return __saturatef(v); }

struct Area { float x, y, w, h; };

// ---- One plane of a source, at a position in its own pixels.

template <class T> INLINE T linear(cudaTextureObject_t from, float x, float y, const Area& a) {
    // Never blend hidden pixels back into a cropped picture.
    const float insetX = fminf(a.w * .5f, .5f), insetY = fminf(a.h * .5f, .5f);
    return tex2D<T>(from, clamp(x, a.x + insetX, a.x + a.w - insetX), clamp(y, a.y + insetY, a.y + a.h - insetY));
}

INLINE void weights(float t, float* w) {
    const float u = 1 - t;
    w[0] = -.6f * t * u * u;
    w[1] = 1 - 2.4f * t * t + 1.4f * t * t * t;
    w[2] = 1 - 2.4f * u * u + 1.4f * u * u * u;
    w[3] = -.6f * u * t * t;
}

template <class T> INLINE T cubic(cudaTextureObject_t from, float x, float y, const Area& a) {
    const float insetX = fminf(a.w * .5f, .5f), insetY = fminf(a.h * .5f, .5f);
    const float px = clamp(x, a.x + insetX, a.x + a.w - insetX) - .5f, py = clamp(y, a.y + insetY, a.y + a.h - insetY) - .5f;
    const float left = floorf(px), top = floorf(py);
    float wx[4], wy[4];
    weights(px - left, wx);
    weights(py - top, wy);
    const float firstX = rintf(a.x), firstY = rintf(a.y);
    const float lastX = fmaxf(firstX, rintf(a.x + a.w) - 1), lastY = fmaxf(firstY, rintf(a.y + a.h) - 1);
    T value{};
    for (int j = 0; j < 4; ++j) {
        const float row = clamp(top + float(j - 1), firstY, lastY) + .5f;
        T across{};
        for (int i = 0; i < 4; ++i) across = across + tex2D<T>(from, clamp(left + float(i - 1), firstX, lastX) + .5f, row) * wx[i];
        value = value + across * wy[j];
    }
    return value;
}

// How much of a stretch lies on a pair of pixels, and where between the two a sample weighs each by its own part.
struct Share { float size, at; };
INLINE Share share(float at, float pair, float from, float to) {
    const float begin = clamp(at, from, to), middle = clamp(at + pair * .5f, from, to), end = clamp(at + pair, from, to);
    return {end - begin, at + pair * .5f - .5f + (end - middle) / fmaxf(end - begin, 1e-6f)};
}

// Every source pixel counts by its area, or a small picture would shimmer.
template <class T> INLINE T averaged(cudaTextureObject_t from, float x, float y, float spanX, float spanY, const Area& a) {
    x = clamp(x, a.x + fminf(a.w * .5f, .5f), a.x + a.w - fminf(a.w * .5f, .5f));
    y = clamp(y, a.y + fminf(a.h * .5f, .5f), a.y + a.h - fminf(a.h * .5f, .5f));
    const float left = fmaxf(x - spanX * .5f, a.x), right = fminf(x + spanX * .5f, a.x + a.w);
    const float top = fmaxf(y - spanY * .5f, a.y), bottom = fminf(y + spanY * .5f, a.y + a.h);
    // A dot of a picture need not read all of it.
    const float pairX = fmaxf(ceilf((right - left) / 64), 2), pairY = fmaxf(ceilf((bottom - top) / 64), 2);
    T total{};
    for (float j = floorf(top); j < bottom; j += pairY) {
        const Share down = share(j, pairY, top, bottom);
        for (float i = floorf(left); i < right; i += pairX) {
            const Share across = share(i, pairX, left, right);
            total = total + linear<T>(from, across.at, down.at, a) * (across.size * down.size);
        }
    }
    return total * (1 / ((right - left) * (bottom - top)));
}

// `span` is how many source pixels one canvas pixel covers.
template <class T> INLINE T filtered(cudaTextureObject_t from, float x, float y, float spanX, float spanY, const Area& a) {
    if (spanX < .999f) return cubic<T>(from, x, y, a);
    if (fmaxf(spanX, spanY) > 4.01f) return averaged<T>(from, x, y, spanX, spanY, a);
    if (spanX <= 1.6f) return linear<T>(from, x, y, a);
    const float dx = spanX * .25f, dy = spanY * .25f;
    return (linear<T>(from, x + dx, y + dy, a) + linear<T>(from, x - dx, y - dy, a) +
            linear<T>(from, x + dx, y - dy, a) + linear<T>(from, x - dx, y + dy, a)) * .25f;
}

// A canvas pixel as the layer lay before its turn, from its corner. Everything below starts from there.
INLINE float2 upright(const LayerValues& l, float x, float y) {
    const float qx = x - l.x, qy = y - l.y;
    if (!l.turned) return {qx, qy};
    const float cx = qx - l.w * .5f, cy = qy - l.h * .5f;
    return {cx * l.turnX + cy * l.turnY + l.w * .5f, cy * l.turnX - cx * l.turnY + l.h * .5f};
}

// The source there.
struct Place {
    float spanX, spanY, startX, startY, stepX, stepY;
    Area whole, half;
    INLINE explicit Place(const LayerValues& l) : spanX(l.cropW / l.w), spanY(l.cropH / l.h),
        startX(l.flipX ? l.cropX + l.cropW : l.cropX), startY(l.flipY ? l.cropY + l.cropH : l.cropY),
        stepX(l.flipX ? -spanX : spanX), stepY(l.flipY ? -spanY : spanY),
        whole{l.cropX, l.cropY, l.cropW, l.cropH}, half{l.cropX * .5f, l.cropY * .5f, l.cropW * .5f, l.cropH * .5f} {}
    INLINE float x(float2 q) const { return startX + q.x * stepX; }
    INLINE float y(float2 q) const { return startY + q.y * stepY; }
};
template <class T> INLINE T first(const LayerValues& l, const Place& p, float2 q) {
    return filtered<T>(l.main, p.x(q), p.y(q), p.spanX, p.spanY, p.whole);
}
// Color has half the resolution. Both sides treat each sample as the middle of its 2x2 block. `size` is
// how many canvas pixels the result is for, each way.
INLINE float2 second(const LayerValues& l, const Place& p, float2 q, float size) {
    return filtered<float2>(l.chroma, p.x(q) * .5f, p.y(q) * .5f, p.spanX * size * .5f, p.spanY * size * .5f, p.half);
}

// ---- Codes and colors.

INLINE float luminance(float r, float g, float b) { return .2126f * r + .7152f * g + .0722f * b; }

// Premultiplied RGB into premultiplied codes. The offsets scale with opacity for "over" blending.
INLINE float4 coded(float4 c) {
    const float y = luminance(c.x, c.y, c.z);
    return {(16 * c.w + 219 * y) / 255, (128 * c.w + 224 * (c.z - y) / 1.8556f) / 255, (128 * c.w + 224 * (c.x - y) / 1.5748f) / 255, c.w};
}
INLINE float4 decoded(float y, float u, float v, float a) {
    const float l = (y * 255 - 16 * a) / 219, cb = (u * 255 - 128 * a) / 224, cr = (v * 255 - 128 * a) / 224;
    return {clamp(l + 1.5748f * cr, 0, a), clamp(l - .187324f * cb - .468124f * cr, 0, a), clamp(l + 1.8556f * cb, 0, a), a};
}

// What a layer's table makes of a straight color, in codes. The table is a cube of colors: this mixes
// the four corners around the color, which keeps every grey a grey.
INLINE float4 looked(const LayerValues& l, float r, float g, float b) {
    const float last = l.shades - 1;
    const float x = clamp((r - l.from) * l.steps, 0, last), y = clamp((g - l.from) * l.steps, 0, last), z = clamp((b - l.from) * l.steps, 0, last);
    const float x0 = fminf(floorf(x), last - 1), y0 = fminf(floorf(y), last - 1), z0 = fminf(floorf(z), last - 1);
    const float fx = x - x0, fy = y - y0, fz = z - z0;
    const float big = fmaxf(fmaxf(fx, fy), fz), small = fminf(fminf(fx, fy), fz), middle = fx + fy + fz - big - small;
    auto entry = [&](bool right, bool down, bool deep) {
        return tex2D<float4>(l.look, x0 + right + (y0 + down) * l.shades + .5f, z0 + deep + .5f);
    };
    return entry(false, false, false) * (1 - big) + entry(fx == big, fy == big, fz == big) * (big - middle) +
           entry(fx > small, fy > small, fz > small) * (middle - small) + entry(true, true, true) * small;
}
// The same for a sample of the layer, premultiplied. A recording and a graphic hold codes, an image RGB.
INLINE float4 looked(const LayerValues& l, float4 c) {
    const float a = fmaxf(c.w, 1e-4f), y = (c.x / a * l.codes - l.offset) * l.scale;
    const float u = (c.y / a * l.codes - 128.f / 255) * l.chromaScale, v = (c.z / a * l.codes - 128.f / 255) * l.chromaScale;
    const float4 color = l.kind ? looked(l, y + l.rv * v, y - l.gu * u - l.gv * v, y + l.bu * u) : looked(l, c.x / a, c.y / a, c.z / a);
    return {color.x * c.w, color.y * c.w, color.z * c.w, c.w};
}

// The layer's own color at one canvas pixel, in RGB.
INLINE float4 straight(const LayerValues& l, const Place& p, float2 q) {
    float4 c{};
    if (l.kind == 1) {
        const float2 uv = second(l, p, q, 1);
        c = {first<float>(l, p, q), uv.x, uv.y, 1};
    } else c = first<float4>(l, p, q);
    if (l.look) c = looked(l, c);
    return l.kind || l.look ? decoded(c.x, c.y, c.z, c.w) : c;
}

// ---- Corners, border, opacity, shadow and mask.

// How far a point is from the edge of a rounded rectangle around zero. Negative inside.
INLINE float rounded(float x, float y, float w, float h, float radius) {
    const float dx = fabsf(x) - w + radius, dy = fabsf(y) - h + radius, outX = fmaxf(dx, 0), outY = fmaxf(dy, 0);
    return sqrtf(outX * outX + outY * outY) + fminf(fmaxf(dx, dy), 0) - radius;
}

// The same for the outside of a layer's border, which is round only around a rounded picture.
INLINE float outer(const LayerValues& l, float x, float y) {
    const float w = l.w * .5f, h = l.h * .5f;
    return l.radius > 0 ? rounded(x, y, w, h, l.radius) - l.border : rounded(x, y, w + l.border, h + l.border, 0);
}

// The normal distribution's integral, approximated, for the soft edge of a shape's shadow.
INLINE float fallen(const LayerValues& l, float edge) { return 1 / (1 + expf(clamp(1.702f * edge / l.sigma, -20, 20))); }

// How much of the layer, its border and its shadow one canvas pixel shows. `q` is that pixel upright.
struct Cover {
    float layer, border, shadow = 0, seen = 1;
    INLINE Cover(const LayerValues& l, float x, float y, float2 q) {
        const float w = l.w * .5f, h = l.h * .5f, edge = rounded(q.x - w, q.y - h, w, h, l.radius);
        const float inside = l.radius > 0 || l.turned ? unit(.5f - edge) : float(edge <= 0);
        layer = inside * l.opacity;
        border = l.border > 0 ? unit(.5f - outer(l, q.x - w, q.y - h)) * (1 - inside) * l.borderColor[3] * l.opacity : 0;
        if (l.shadowOpacity > 0) {
            const float dx = q.x - w - l.shadowX, dy = q.y - h - l.shadowY;
            shadow = fallen(l, rounded(dx, dy, w, h, l.radius));
            // A border casts one too, as far as it can't be seen through.
            if (l.border > 0) shadow += (fallen(l, outer(l, dx, dy)) - shadow) * l.borderColor[3];
            shadow *= l.shadowOpacity;
        }
        if (l.masked) {
            const float dx = x - l.maskX, dy = y - l.maskY;
            seen = unit(.5f - l.maskFade * rounded(dx * l.maskTurnX + dy * l.maskTurnY, dy * l.maskTurnX - dx * l.maskTurnY, l.maskW, l.maskH, l.maskRadius));
            if (l.masked < 0) seen = 1 - seen;
        }
    }
    INLINE bool any() const { return (layer + border + shadow) * seen > 0; } // A layer without any opacity isn't drawn at all.
    INLINE float4 dress(const LayerValues& l, float4 color) const {
        // The layer hides its own shadow, also while both can be seen through.
        const float a = color.w * layer + border, under = (l.opacity - a) * shadow;
        float4 c{color.x * layer + l.borderColor[0] * border + l.tint[0] * under,
                 color.y * layer + l.borderColor[1] * border + l.tint[1] * under,
                 color.z * layer + l.borderColor[2] * border + l.tint[2] * under, a + under};
        if (l.faded) {
            const float to[3]{l.fade[0] * c.w, l.fade[1] * c.w, l.fade[2] * c.w}, luma = l.lumaLeft, left = l.colorLeft;
            if (l.rgb) {
                const float y = luminance(c.x, c.y, c.z), end = luminance(to[0], to[1], to[2]), light = end + (y - end) * luma;
                auto mixed = [&](float v, float t) { return light + (t - end) + (v - y - (t - end)) * left; };
                c = {mixed(c.x, to[0]), mixed(c.y, to[1]), mixed(c.z, to[2]), c.w};
            } else c = {to[0] + (c.x - to[0]) * luma, to[1] + (c.y - to[1]) * left, to[2] + (c.z - to[2]) * left, c.w};
        }
        return c * seen;
    }
};

INLINE void over(byte& canvas, float color, float a) {
    canvas = byte(clamp(color * 255 + float(canvas) * (1 - a), 0, 255) + .5f);
}

// Straight colors of a layer and the canvas, combined in RGB as FFmpeg does. Premultiplied.
INLINE float blended(int mode, float below, float premultiplied, float a) {
    const float c = unit(premultiplied / fmaxf(a, 1e-4f)), b = below;
    float r = b + c;                                                          // Add.
    if (mode == 1) r = b + c - b * c;                                         // Screen.
    else if (mode == 2) r = b * c;                                            // Multiply.
    else if (mode == 3) r = b < .5f ? 2 * b * c : 1 - 2 * (1 - b) * (1 - c);  // Overlay.
    return unit(r) * a;
}

#define EACH(region) \
    const int column = int(blockIdx.x * blockDim.x + threadIdx.x), row = int(blockIdx.y * blockDim.y + threadIdx.y); \
    if (column >= region.columns || row >= region.rows) return;

// ---- Movies. Each thread draws four pixels of luma and the color they share.

extern "C" __global__ void paint(LayerValues l, Canvas canvas, Region region) {
    EACH(region)
    const int x = (region.left + column) * 2, y = (region.top + row) * 2;
    const float2 at[4]{upright(l, x + .5f, y + .5f), upright(l, x + 1.5f, y + .5f), upright(l, x + .5f, y + 1.5f), upright(l, x + 1.5f, y + 1.5f)};
    const Cover covers[4]{{l, x + .5f, y + .5f, at[0]}, {l, x + 1.5f, y + .5f, at[1]}, {l, x + .5f, y + 1.5f, at[2]}, {l, x + 1.5f, y + 1.5f, at[3]}};
    if (!covers[0].any() && !covers[1].any() && !covers[2].any() && !covers[3].any()) return;
    const Place place(l);
    float2 uv{};
    if (l.kind == 1 && !l.look) uv = second(l, place, upright(l, x + 1.f, y + 1.f), 2);
    float u = 0, v = 0, opacity = 0;
    for (int i = 0; i < 4; ++i) {
        float4 color{};
        if (covers[i].layer > 0) {
            // A table needs the color of each pixel by itself.
            if (l.kind == 1 && l.look) uv = second(l, place, at[i], 1);
            if (l.kind == 1) color = {first<float>(l, place, at[i]), uv.x, uv.y, 1};
            else color = first<float4>(l, place, at[i]);
            if (l.look) color = looked(l, color);
            else if (!l.kind) color = coded(color);
        }
        color = covers[i].dress(l, color);
        if (color.w > 0) over(canvas.data[(y + (i >> 1)) * canvas.pitch + x + (i & 1)], color.x, color.w);
        u += color.y;
        v += color.z;
        opacity += color.w;
    }
    if (opacity <= 0) return;
    byte* const color = canvas.data + (canvas.height + y / 2) * canvas.pitch + x;
    over(color[0], u * .25f, opacity * .25f);
    over(color[1], v * .25f, opacity * .25f);
}

// The same for a blend mode, which also reads the canvas. `below` is a copy of its color plane.
extern "C" __global__ void mix(LayerValues l, Canvas canvas, Region region, cudaTextureObject_t below) {
    EACH(region)
    const int x = (region.left + column) * 2, y = (region.top + row) * 2;
    const Place place(l);
    float u = 0, v = 0, opacity = 0;
    for (int i = 0; i < 4; ++i) {
        const float atX = float(x + (i & 1)) + .5f, atY = float(y + (i >> 1)) + .5f;
        const float2 q = upright(l, atX, atY);
        const Cover cover(l, atX, atY, q);
        if (!cover.any()) continue;
        const float4 top = cover.dress(l, cover.layer > 0 ? straight(l, place, q) : float4{});
        byte& luma = canvas.data[(y + (i >> 1)) * canvas.pitch + x + (i & 1)];
        const float2 uv = tex2D<float2>(below, atX * .5f, atY * .5f);
        const float4 b = decoded(float(luma) / 255, uv.x, uv.y, 1);
        const float4 color = coded({blended(l.blend, b.x, top.x, top.w), blended(l.blend, b.y, top.y, top.w), blended(l.blend, b.z, top.z, top.w), top.w});
        over(luma, color.x, color.w);
        u += color.y;
        v += color.z;
        opacity += color.w;
    }
    if (opacity <= 0) return;
    byte* const color = canvas.data + (canvas.height + y / 2) * canvas.pitch + x;
    over(color[0], u * .25f, opacity * .25f);
    over(color[1], v * .25f, opacity * .25f);
}

// ---- Blurring or pixelating part of a source, before it is drawn. FFmpeg's gblur runs an average
// along every row and column that keeps some of what came before, forwards and then back. That is
// followed exactly here, one thread for each. A recording's luma and two colors are three sheets of
// numbers. An image or a graphic has four, all of the same size.

// Whether a sheet is one of a recording's colors, at half the resolution.
INLINE bool paired(const SoftValues& s, int index) { return index && s.chroma; }
struct Sheet {
    int width, height, start;
    // Of numbers for every pixel, or for every block.
    INLINE Sheet(const SoftValues& s, int index, bool blocks) {
        const int w = blocks ? s.blocks[0] : s.width, h = blocks ? s.blocks[1] : s.height;
        width = !paired(s, index) ? w : blocks ? s.blocks[2] : w / 2;
        height = !paired(s, index) ? h : blocks ? s.blocks[3] : h / 2;
        start = index ? w * h + (index - 1) * width * height : 0;
    }
};
INLINE float number(const SoftValues& s, int index, int x, int y) {
    if (!s.chroma) {
        const float4 color = tex2D<float4>(s.main, float(s.left + x) + .5f, float(s.top + y) + .5f);
        return index == 0 ? color.x : index == 1 ? color.y : index == 2 ? color.z : color.w;
    }
    if (!index) return tex2D<float>(s.main, float(s.left + x) + .5f, float(s.top + y) + .5f);
    const float2 color = tex2D<float2>(s.chroma, float(s.left / 2 + x) + .5f, float(s.top / 2 + y) + .5f);
    return index == 1 ? color.x : color.y;
}
INLINE float lerp(float a, float b, float t) { return a + (b - a) * t; }

// Back along a line, then as often again as asked, each way.
INLINE void settle(float* line, int step, int count, float kept, int passes) {
    for (int again = 0;; ++again) {
        float back = line[(count - 1) * step];
        for (int i = count; i-- > 0;) line[i * step] = back = lerp(line[i * step], back, kept);
        if (again + 1 >= passes) break;
        float on = line[0];
        for (int i = 0; i < count; ++i) line[i * step] = on = lerp(line[i * step], on, kept);
    }
}

#define LINE const int line = int(blockIdx.x * blockDim.x + threadIdx.x), index = int(blockIdx.y);

extern "C" __global__ void softRows(SoftValues s, float* work) {
    LINE
    const Sheet sheet(s, index, false);
    if (line >= sheet.height) return;
    float* const row = work + sheet.start + line * sheet.width;
    const float kept = s.keep[paired(s, index) ? 2 : 0];
    float on = number(s, index, 0, line);
    for (int i = 0; i < sheet.width; ++i) row[i] = on = lerp(number(s, index, i, line), on, kept);
    settle(row, 1, sheet.width, kept, s.passes);
}
extern "C" __global__ void softColumns(SoftValues s, float* work) {
    LINE
    const Sheet sheet(s, index, false);
    if (line >= sheet.width) return;
    float* const column = work + sheet.start + line;
    const float kept = s.keep[paired(s, index) ? 3 : 1];
    float on = column[0];
    for (int i = 0; i < sheet.height; ++i) column[i * sheet.width] = on = lerp(column[i * sheet.width], on, kept);
    settle(column, sheet.width, sheet.height, kept, s.passes);
}
// The average of everything in one block.
extern "C" __global__ void softBlocks(SoftValues s, float* work) {
    LINE
    const Sheet sheet(s, index, true);
    if (line >= sheet.width * sheet.height) return;
    const int half = paired(s, index) ? 2 : 1;
    const float w = float(s.width / half) / float(sheet.width), h = float(s.height / half) / float(sheet.height);
    const float left = float(line % sheet.width) * w, top = float(line / sheet.width) * h, right = left + w, bottom = top + h;
    float total = 0;
    for (float y = floorf(top); y < bottom; ++y) for (float x = floorf(left); x < right; ++x)
        total += number(s, index, int(x), int(y)) * fmaxf(fminf(x + 1, right) - fmaxf(x, left), 0) * fmaxf(fminf(y + 1, bottom) - fmaxf(y, top), 0);
    work[sheet.start + line] = total / (w * h);
}

INLINE unsigned short deep(float v) { return (unsigned short)(unit(v) * 65535 + .5f); }

// The whole picture, as it is.
extern "C" __global__ void softCopy(SoftValues s, Deep to) {
    const int x = int(blockIdx.x * blockDim.x + threadIdx.x), y = int(blockIdx.y * blockDim.y + threadIdx.y);
    if (x < to.width && y < to.height) {
        if (s.chroma) to.first[y * to.firstPitch + x] = deep(tex2D<float>(s.main, float(x) + .5f, float(y) + .5f));
        else {
            const float4 color = tex2D<float4>(s.main, float(x) + .5f, float(y) + .5f);
            unsigned short* const four = to.first + y * to.firstPitch + x * 4;
            four[0] = deep(color.x);
            four[1] = deep(color.y);
            four[2] = deep(color.z);
            four[3] = deep(color.w);
        }
    }
    if (!s.chroma || x >= to.width / 2 || y >= to.height / 2) return;
    const float2 color = tex2D<float2>(s.chroma, float(x) + .5f, float(y) + .5f);
    to.chroma[y * to.chromaPitch + x * 2] = deep(color.x);
    to.chroma[y * to.chromaPitch + x * 2 + 1] = deep(color.y);
}

// What was made of the part, over what is there.
extern "C" __global__ void softMix(SoftValues s, Deep to, const float* made) {
    const int x = int(blockIdx.x * blockDim.x + threadIdx.x), y = int(blockIdx.y * blockDim.y + threadIdx.y);
    auto result = [&](int index) {
        const int half = paired(s, index) ? 2 : 1;
        const Sheet sheet(s, index, s.blocks[0] > 0);
        if (!s.blocks[0]) return made[sheet.start + y * sheet.width + x];
        // Halfway belongs to the block before.
        const int across = int((float(x) + .5f) * float(sheet.width) / float(s.width / half) - .001f), down = int((float(y) + .5f) * float(sheet.height) / float(s.height / half) - .001f);
        return made[sheet.start + min(down, sheet.height - 1) * sheet.width + min(across, sheet.width - 1)];
    };
    auto used = [&](float atX, float atY) {
        const float w = float(s.width) * .5f, h = float(s.height) * .5f;
        return s.amount * (s.corner > 0 ? unit(.5f - rounded(atX - w, atY - h, w, h, s.corner)) : 1);
    };
    auto put = [&](unsigned short& number, int index, float share) { number = deep(lerp(float(number) / 65535, result(index), share)); };
    if (x < s.width && y < s.height) {
        const float share = used(float(x) + .5f, float(y) + .5f);
        if (s.chroma) put(to.first[(s.top + y) * to.firstPitch + s.left + x], 0, share);
        else for (int i = 0; i < 4; ++i) put(to.first[(s.top + y) * to.firstPitch + (s.left + x) * 4 + i], i, share);
    }
    if (!s.chroma || x >= s.width / 2 || y >= s.height / 2) return;
    unsigned short* const color = to.chroma + (s.top / 2 + y) * to.chromaPitch + (s.left / 2 + x) * 2;
    const float share = used(float(x) * 2 + 1, float(y) * 2 + 1);
    put(color[0], 1, share);
    put(color[1], 2, share);
}

// ---- Stills. These draw in RGB, for a JPEG.

extern "C" __global__ void still(LayerValues l, Canvas canvas, Region region) {
    EACH(region)
    const int x = region.left + column, y = region.top + row;
    const float atX = float(x) + .5f, atY = float(y) + .5f;
    const float2 q = upright(l, atX, atY);
    const Cover cover(l, atX, atY, q);
    if (!cover.any()) return;
    const Place place(l);
    float4 color{};
    if (cover.layer > 0) {
        // A check is a small picture of a large one, and a few samples skip whole lines of it. Average
        // every source pixel instead: a thin line on a clear ground stays as bright.
        if (place.spanX > 1.6f && l.most > 0) {
            const float across = clamp(ceilf(place.spanX), 1, float(l.most)), down = clamp(ceilf(place.spanY), 1, float(l.most));
            const float middleX = place.x(q), middleY = place.y(q);
            float2 uv{};
            for (float j = .5f; j < down; ++j) for (float i = .5f; i < across; ++i) {
                const float oneX = middleX + (i / across - .5f) * place.spanX, oneY = middleY + (j / down - .5f) * place.spanY;
                if (l.kind == 1) {
                    color.x += linear<float>(l.main, oneX, oneY, place.whole);
                    uv = uv + linear<float2>(l.chroma, oneX * .5f, oneY * .5f, place.half);
                } else color = color + linear<float4>(l.main, oneX, oneY, place.whole);
            }
            const float each = 1 / (across * down);
            color = color * each;
            if (l.kind == 1) color = {color.x, uv.x * each, uv.y * each, 1};
            if (l.look) color = looked(l, color);
            if (l.kind || l.look) color = decoded(color.x, color.y, color.z, color.w);
        } else color = straight(l, place, q);
    }
    color = cover.dress(l, color);
    byte* const target = canvas.data + y * canvas.pitch + x * 4;
    if (l.blend) {
        color.x = blended(l.blend, float(target[2]) / 255, color.x, color.w);
        color.y = blended(l.blend, float(target[1]) / 255, color.y, color.w);
        color.z = blended(l.blend, float(target[0]) / 255, color.z, color.w);
    } else if (l.shift) {
        // FFmpeg's check pictures hold Rec. 709 samples in a JPEG, which is read as Rec. 601. A model
        // compares them with these, so these come out the same.
        const float grey = luminance(color.x, color.y, color.z), r = color.x - grey, b = color.z - grey;
        color.x = grey + .8903f * r;
        color.y = grey - .4535f * r - .1855f * b;
        color.z = grey + .9549f * b;
    }
    over(target[2], color.x, color.w);
    over(target[1], color.y, color.w);
    over(target[0], color.z, color.w);
    target[3] = 255; // Nothing cleared the canvas when its first layer covers it.
}

// ---- JPEG. The part that is the same for every pixel happens here, and leaves whole blocks of
// small numbers for the processor to pack. Each thread makes one block of 8x8.

__constant__ byte order[64]{0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63};
__constant__ float wave[8]{.5f, .49039264f, .46193977f, .41573481f, .35355339f, .27778512f, .19134172f, .09754516f};

INLINE void transform(float* v, int step) {
    const float a0 = v[0] + v[7 * step], a7 = v[0] - v[7 * step], a1 = v[step] + v[6 * step], a6 = v[step] - v[6 * step];
    const float a2 = v[2 * step] + v[5 * step], a5 = v[2 * step] - v[5 * step], a3 = v[3 * step] + v[4 * step], a4 = v[3 * step] - v[4 * step];
    const float b0 = a0 + a3, b3 = a0 - a3, b1 = a1 + a2, b2 = a1 - a2;
    v[0] = (b0 + b1) * wave[4];
    v[4 * step] = (b0 - b1) * wave[4];
    v[2 * step] = b3 * wave[2] + b2 * wave[6];
    v[6 * step] = b3 * wave[6] - b2 * wave[2];
    v[step] = a7 * wave[1] + a6 * wave[3] + a5 * wave[5] + a4 * wave[7];
    v[3 * step] = a7 * wave[3] - a6 * wave[7] - a5 * wave[1] - a4 * wave[5];
    v[5 * step] = a7 * wave[5] - a6 * wave[1] + a5 * wave[7] + a4 * wave[3];
    v[7 * step] = a7 * wave[7] - a6 * wave[5] + a5 * wave[3] - a4 * wave[1];
}

// Six blocks for every 16x16 pixels: four of luma, then the two colors at half the resolution. `used`
// has one bit for each number that is not zero.
extern "C" __global__ void squeeze(Canvas canvas, Region region, const float* steps, short* blocks, unsigned long long* used) {
    EACH(region)
    const int part = column % 6, left = column / 6 * 16, top = row * 16;
    const int color = part < 4 ? 0 : part - 3, size = color ? 2 : 1;
    const int startX = left + (part < 4 ? (part & 1) * 8 : 0), startY = top + (part < 4 ? (part >> 1) * 8 : 0);
    float v[64];
    for (int i = 0; i < 64; ++i) {
        float sum = 0;
        for (int n = 0; n < size * size; ++n) {
            const int x = min(startX + (i & 7) * size + (n & 1), canvas.width - 1), y = min(startY + (i >> 3) * size + (n >> 1), canvas.height - 1);
            const byte* const p = canvas.data + y * canvas.pitch + x * 4;
            const float b = p[0], g = p[1], r = p[2];
            sum += color == 0 ? .299f * r + .587f * g + .114f * b - 128 : color == 1 ? -.168736f * r - .331264f * g + .5f * b : .5f * r - .418688f * g - .081312f * b;
        }
        v[i] = sum / float(size * size);
    }
    for (int i = 0; i < 8; ++i) transform(v + i * 8, 1);
    for (int i = 0; i < 8; ++i) transform(v + i, 8);
    const int index = row * region.columns + column;
    short* const block = blocks + index * 64;
    const float* const step = steps + (color ? 64 : 0);
    unsigned long long bits = 0;
    for (int i = 0; i < 64; ++i) {
        const int value = int(rintf(clamp(v[order[i]] * step[order[i]], -1023, 1023)));
        block[i] = short(value);
        if (value) bits |= 1ull << i;
    }
    used[index] = bits;
}
