// One draw per layer and plane. A movie's pictures stay in the encoder's own Rec. 709 studio codes
// from the recording to the encoder, so a camera's samples are never converted and rounded twice.
// Every color is premultiplied, and the target blends with "over".
// The rules match picture() in ../mac/Frames.mm.

cbuffer Layer : register(b0) {
    float4 dest;     // Position and size on the canvas before any turn, in pixels.
    float4 crop;     // The part of the source that is shown, in source pixels.
    float4 canvas;   // Width and height, 0 for an image, 1 for a recording, 2 for a graphic, blend mode.
    float4 style;    // Opacity, corner radius, border width, 1 with a shadow.
    float4 border;   // Color in the target's own codes, and opacity.
    float4 shadow;   // Offset as the turned layer sees it, sigma, opacity.
    float4 tint;     // The shadow's color in the target's own codes.
    float4 source;   // One over the texture's size, most samples a side in a check, 1 to shift a check's colors.
    float4 map;      // The source pixel at the corner of `dest`, and the step to the next canvas pixel. Negative when mirrored.
    float4 turn;     // Cosine and sine of the clockwise turn about the middle, 1 when there is one, 1 with a color table.
    float4 mask;     // The middle and half the size of a rounded rectangle that the finished layer is seen through.
    float4 window;   // Its corner radius, how much its edge fades in a pixel, and the cosine and sine of its turn.
    float4 shades;   // A color table's first shade, how many fit between 0 and 1, its last index, 1 to see inside the mask, -1 outside.
    float4 codes;    // Straight color from codes: what makes samples codes, black, and what stretches luma and color.
    float4 matrix709; // Red from Cr, green from Cb and Cr, blue from Cb.
    float4 fade;     // The color the finished layer fades to, in the target's own codes, and how much of its luma is left.
    float4 left;     // How much of its color is left, 1 when it fades, 1 when the target's own codes are RGB.
};
Texture2DArray<float4> picture : register(t0); // Luma of a recording, or a premultiplied image or graphic.
Texture2DArray<float4> chroma : register(t1);
Texture2D<float4> under : register(t2);        // What is already on the canvas, for a blend mode.
Texture2D<float4> underChroma : register(t3);
Texture3D<float4> table : register(t4);        // What every color of the layer becomes.
SamplerState smooth : register(s0);

static const float3 luminance = float3(.2126, .7152, .0722);

float4 vertexMain(uint id : SV_VertexID) : SV_Position {
    // One pixel past every edge, so a chroma block that is only partly covered still counts.
    float pad = 1 + style.z;
    if (style.w > 0) pad += 3 * shadow.z + length(shadow.xy);
    const float2 corner = float2(id & 1, id >> 1), box = abs(turn.x) * dest.zw + abs(turn.y) * dest.wz;
    const float2 at = dest.xy + dest.zw * .5 + (box + 2 * pad) * (corner - .5);
    return float4(at / canvas.xy * float2(2, -2) + float2(-1, 1), 0, 1);
}

float4 weights(float t) {
    const float u = 1 - t;
    return float4(-.6 * t * u * u, 1 - 2.4 * t * t + 1.4 * t * t * t, 1 - 2.4 * u * u + 1.4 * u * u * u, -.6 * u * t * t);
}

float4 linearAt(Texture2DArray<float4> from, float2 at, float2 texel, float4 area) {
    // Never blend hidden pixels back into a cropped picture.
    const float2 inset = min(area.zw * .5, .5);
    return from.SampleLevel(smooth, float3(clamp(at, area.xy + inset, area.xy + area.zw - inset) * texel, 0), 0);
}

float4 cubicAt(Texture2DArray<float4> from, float2 at, float4 area) {
    const float2 low = min(area.zw * .5, .5);
    const float2 p = clamp(at, area.xy + low, area.xy + area.zw - low) - .5, f = frac(p);
    const float4 wx = weights(f.x), wy = weights(f.y);
    const int2 base = int2(floor(p)) - 1, first = int2(round(area.xy));
    const int2 last = max(first, int2(round(area.xy + area.zw)) - 1);
    float4 value = 0;
    [unroll] for (int y = 0; y < 4; ++y) [unroll] for (int x = 0; x < 4; ++x)
        value += from.Load(int4(clamp(base + int2(x, y), first, last), 0, 0)) * (wx[x] * wy[y]);
    return value;
}

// How much of a stretch lies on a pair of pixels, and where between the two a sample weighs each by its own part.
float2 share(float at, float pair, float from, float to) {
    const float begin = clamp(at, from, to), middle = clamp(at + pair * .5, from, to), end = clamp(at + pair, from, to);
    return float2(end - begin, at + pair * .5 - .5 + (end - middle) / max(end - begin, 1e-6));
}

// Every source pixel counts by its area, or a small picture would shimmer.
float4 averagedAt(Texture2DArray<float4> from, float2 at, float2 span, float2 texel, float4 area) {
    const float2 inset = min(area.zw * .5, .5), middle = clamp(at, area.xy + inset, area.xy + area.zw - inset);
    const float2 low = max(middle - span * .5, area.xy), high = min(middle + span * .5, area.xy + area.zw), start = floor(low);
    const float2 pair = max(ceil((high - low) / 64), 2); // A dot of a picture need not read all of it.
    const uint2 count = uint2(ceil((high - start) / pair));
    float4 total = 0;
    [loop] for (uint y = 0; y < count.y; ++y) {
        const float2 down = share(start.y + y * pair.y, pair.y, low.y, high.y);
        [loop] for (uint x = 0; x < count.x; ++x) {
            const float2 across = share(start.x + x * pair.x, pair.x, low.x, high.x);
            total += linearAt(from, float2(across.y, down.y), texel, area) * (across.x * down.x);
        }
    }
    return total / ((high.x - low.x) * (high.y - low.y));
}

// One plane of the source at a position in its own pixels. `span` is how many of them one target pixel covers.
float4 filtered(Texture2DArray<float4> from, float2 at, float2 span, float2 texel, float4 area) {
    float4 value;
    [branch] if (span.x < .999) value = cubicAt(from, at, area);
    else [branch] if (max(span.x, span.y) > 4.01) value = averagedAt(from, at, span, texel, area);
    else [branch] if (span.x > 1.6) {
        const float2 a = span * .25, b = a * float2(1, -1);
        value = (linearAt(from, at + a, texel, area) + linearAt(from, at - a, texel, area) +
                 linearAt(from, at + b, texel, area) + linearAt(from, at - b, texel, area)) * .25;
    } else value = linearAt(from, at, texel, area);
    return value;
}

// A canvas pixel as the layer lay before its turn, from its corner. Everything below starts from there.
float2 upright(float2 at) {
    const float2 q = at - dest.xy, c = q - dest.zw * .5;
    return turn.z > 0 ? float2(dot(c, turn.xy), dot(c, float2(-turn.y, turn.x))) + dest.zw * .5 : q;
}

// The source there, in pixels of its first plane.
float2 place(float2 q) { return map.xy + q * map.zw; }
float4 first(float2 q) { return filtered(picture, place(q), abs(map.zw), source.xy, crop); }
// Color has half the resolution. Both sides treat each sample as the middle of its 2x2 block. `size` is
// how many canvas pixels the result is for, each way.
float2 second(float2 q, float size) { return filtered(chroma, place(q) * .5, abs(map.zw) * size * .5, source.xy * 2, crop * .5).rg; }

// Premultiplied RGB into premultiplied codes. The offsets scale with opacity for "over" blending.
float4 code(float4 color) {
    const float y = dot(color.rgb, luminance);
    return float4((float3(16, 128, 128) * color.a + float3(219 * y, 224 * (color.b - y) / 1.8556, 224 * (color.r - y) / 1.5748)) / 255, color.a);
}
// And back.
float4 decoded(float4 color) {
    const float l = (color.x * 255 - 16 * color.a) / 219;
    const float2 c = (color.yz * 255 - 128 * color.a) / 224;
    return float4(clamp(l + float3(1.5748 * c.y, -.187324 * c.x - .468124 * c.y, 1.8556 * c.x), 0, color.a), color.a);
}

// What the layer's table makes of a straight color, in codes. The table is a cube of colors: this mixes
// the four corners around the color, which keeps every grey a grey.
float3 looked(float3 color) {
    const float3 at = clamp((color - shades.x) * shades.y, 0, shades.z), base = min(floor(at), shades.z - 1), f = at - base;
    const float big = max(max(f.x, f.y), f.z), small = min(min(f.x, f.y), f.z), middle = f.x + f.y + f.z - big - small;
    const int3 from = int3(base);
    return table.Load(int4(from, 0)).rgb * (1 - big) + table.Load(int4(from + int3(f == big), 0)).rgb * (big - middle) +
           table.Load(int4(from + int3(f > small), 0)).rgb * (middle - small) + table.Load(int4(from + 1, 0)).rgb * small;
}
// The same for a premultiplied sample. A recording and a graphic hold codes, an image RGB.
float4 graded(float4 color) {
    float3 c = color.rgb / max(color.a, 1e-4);
    if (canvas.z > 0) {
        c = (c * codes.x - float3(codes.y, 128. / 255, 128. / 255)) * codes.zww;
        c = c.x + float3(matrix709.x * c.z, -matrix709.y * c.y - matrix709.z * c.z, matrix709.w * c.y);
    }
    return float4(looked(c) * color.a, color.a);
}

// The layer's own codes at one canvas pixel, by itself.
float4 coded(float2 q) {
    float4 color = first(q);
    [branch] if (canvas.z == 1) color = float4(color.r, second(q, 1), 1);
    [branch] if (turn.w > 0) color = graded(color);
    else [branch] if (canvas.z == 0) color = code(color);
    return color;
}

// How far a point is from the edge of a rounded rectangle around zero. Negative inside.
float rounded(float2 p, float2 size, float radius) {
    const float2 d = abs(p) - size + radius;
    return length(max(d, 0)) + min(max(d.x, d.y), 0) - radius;
}

// The same for the outside of its border, which is round only around a rounded picture.
float outer(float2 p, float2 size) { return style.y > 0 ? rounded(p, size, style.y) - style.z : rounded(p, size + style.z, 0); }

// The normal distribution's integral, approximated, for the soft edge of a shape's shadow.
float fallen(float edge) { return 1 / (1 + exp(clamp(1.702 * edge / shadow.z, -20, 20))); }

// Corners, border, opacity, shadow and mask of a layer at one canvas pixel.
float4 dress(float4 color, float2 at, float2 q) {
    const float2 size = dest.zw * .5;
    const float edge = rounded(q - size, size, style.y);
    const float inside = style.y > 0 || turn.z > 0 ? saturate(.5 - edge) : float(edge <= 0);
    color *= inside;
    [branch] if (style.z > 0) color += float4(border.rgb, 1) * (saturate(.5 - outer(q - size, size)) * (1 - inside) * border.a);
    color *= style.x;
    [branch] if (style.w > 0) {
        const float2 p = q - size - shadow.xy;
        float cast = fallen(rounded(p, size, style.y));
        // A border casts one too, as far as it can't be seen through.
        [branch] if (style.z > 0) cast = lerp(cast, fallen(outer(p, size)), border.a);
        // The layer hides its own shadow, also while both can be seen through.
        color += float4(tint.rgb, 1) * ((style.x - color.a) * cast * shadow.w);
    }
    [branch] if (left.y > 0) {
        const float3 to = fade.rgb * color.a;
        if (left.z > 0) {
            const float y = dot(color.rgb, luminance), end = dot(to, luminance);
            color.rgb = lerp(end, y, fade.w) + lerp(to - end, color.rgb - y, left.x);
        } else color.rgb = lerp(to, color.rgb, float3(fade.w, left.xx));
    }
    [branch] if (shades.w != 0) {
        const float2 p = at - mask.xy;
        const float seen = saturate(.5 - window.y * rounded(float2(dot(p, window.zw), dot(p, float2(-window.w, window.z))), mask.zw, window.x));
        color *= shades.w > 0 ? seen : 1 - seen;
    }
    return color;
}

float4 lumaMain(float4 at : SV_Position) : SV_Target {
    const float2 q = upright(at.xy);
    float4 color;
    [branch] if (canvas.z == 1 && turn.w == 0) color = float4(first(q).r, 0, 0, 1);
    else color = coded(q);
    return dress(color, at.xy, q).xxxw;
}

float4 chromaMain(float4 at : SV_Position) : SV_Target {
    const float2 middle = at.xy * 2;
    const bool together = canvas.z == 1 && turn.w == 0; // A table needs the color of each pixel by itself.
    float4 color = 0, total = 0;
    [branch] if (together) color = float4(0, second(upright(middle), 2), 1);
    [unroll] for (int i = 0; i < 4; ++i) {
        const float2 one = middle + float2(i & 1, i >> 1) - .5, q = upright(one);
        [branch] if (!together) color = coded(q);
        total += dress(color, one, q);
    }
    return total.yzzw * .25;
}

// A picture that is already the right size and place.
float4 lumaCopy(float4 at : SV_Position) : SV_Target { return picture.Load(int4(int2(at.xy + crop.xy), 0, 0)).r; }
float4 chromaCopy(float4 at : SV_Position) : SV_Target { return chroma.Load(int4(int2(at.xy + crop.xy * .5), 0, 0)).rgrg; }

// ---- Blurring or pixelating part of a source, before it is drawn. FFmpeg's gblur runs an average
// along every row and column that keeps some of what came before, forwards and then back. That is
// followed exactly here, one thread for each. A recording's luma and two colors are three sheets of
// numbers. An image or a graphic has four, all of the same size.

cbuffer Part : register(b1) {
    float4 part;   // Position and size in the source's texture, in pixels of its first plane.
    float4 keep;   // How much of the average so far the next number leaves: along rows and columns of luma, then of color.
    float4 use;    // How often to average, how much of the result to mix in, the corner radius, 1 for four sheets.
    float4 blocks; // How many across and down, of luma and then of color. Zero to blur.
};
RWStructuredBuffer<float> work : register(u0);
StructuredBuffer<float> made : register(t5);

struct Sheet { uint2 size; uint start; };
// Whether a sheet is one of a recording's colors, at half the resolution.
bool paired(uint index) { return index > 0 && use.w == 0; }
Sheet sheet(uint index, float2 luma, float2 color) {
    Sheet s;
    s.size = uint2(paired(index) ? color : luma);
    s.start = index ? uint(luma.x) * uint(luma.y) + (index - 1) * s.size.x * s.size.y : 0;
    return s;
}
float number(uint index, uint2 at) {
    float value;
    [branch] if (paired(index)) value = chroma.Load(int4(uint2(part.xy) / 2 + at, 0, 0))[index - 1];
    else value = picture.Load(int4(uint2(part.xy) + at, 0, 0))[index];
    return value;
}

// Each number needs the one before it, but reading them takes the time. So read a few at once.
#define FEW 16
void onward(uint start, uint step, uint count, float kept) {
    float on = work[start];
    [loop] for (uint i = 0; i < count; i += FEW) {
        float few[FEW];
        uint n;
        [unroll] for (n = 0; n < FEW; ++n) few[n] = work[start + min(i + n, count - 1) * step];
        [unroll] for (n = 0; n < FEW; ++n) few[n] = on = lerp(few[n], on, kept);
        [unroll] for (n = 0; n < FEW; ++n) if (i + n < count) work[start + (i + n) * step] = few[n];
    }
}
void backward(uint start, uint step, uint count, float kept) {
    const uint last = start + (count - 1) * step;
    float back = work[last];
    [loop] for (uint i = 0; i < count; i += FEW) {
        float few[FEW];
        uint n;
        [unroll] for (n = 0; n < FEW; ++n) few[n] = work[last - min(i + n, count - 1) * step];
        [unroll] for (n = 0; n < FEW; ++n) few[n] = back = lerp(few[n], back, kept);
        [unroll] for (n = 0; n < FEW; ++n) if (i + n < count) work[last - (i + n) * step] = few[n];
    }
}
// Back along a line, then as often again as asked, each way.
void settle(uint start, uint step, uint count, float kept) {
    [loop] for (uint again = 0;; ++again) {
        backward(start, step, count, kept);
        if (again + 1 >= uint(use.x)) break;
        onward(start, step, count, kept);
    }
}

[numthreads(64, 1, 1)] void softRows(uint3 id : SV_DispatchThreadID) {
    const Sheet s = sheet(id.z, part.zw, part.zw / 2);
    if (id.x >= s.size.y) return;
    const uint start = s.start + id.x * s.size.x;
    const float kept = paired(id.z) ? keep.z : keep.x;
    float on = number(id.z, uint2(0, id.x));
    [loop] for (uint i = 0; i < s.size.x; i += FEW) {
        float few[FEW];
        uint n;
        [unroll] for (n = 0; n < FEW; ++n) few[n] = number(id.z, uint2(min(i + n, s.size.x - 1), id.x));
        [unroll] for (n = 0; n < FEW; ++n) few[n] = on = lerp(few[n], on, kept);
        [unroll] for (n = 0; n < FEW; ++n) if (i + n < s.size.x) work[start + i + n] = few[n];
    }
    settle(start, 1, s.size.x, kept);
}
[numthreads(64, 1, 1)] void softColumns(uint3 id : SV_DispatchThreadID) {
    const Sheet s = sheet(id.z, part.zw, part.zw / 2);
    if (id.x >= s.size.x) return;
    const float kept = paired(id.z) ? keep.w : keep.y;
    onward(s.start + id.x, s.size.x, s.size.y, kept);
    settle(s.start + id.x, s.size.x, s.size.y, kept);
}
// The average of everything in one block.
[numthreads(8, 8, 1)] void softBlocks(uint3 id : SV_DispatchThreadID) {
    const Sheet s = sheet(id.z, blocks.xy, blocks.zw);
    if (any(id.xy >= s.size)) return;
    const float2 size = (paired(id.z) ? part.zw / 2 : part.zw) / s.size, low = id.xy * size, high = low + size;
    float total = 0;
    [loop] for (float y = floor(low.y); y < high.y; ++y) [loop] for (float x = floor(low.x); x < high.x; ++x) {
        const float2 share = min(float2(x, y) + 1, high) - max(float2(x, y), low);
        total += number(id.z, uint2(x, y)) * max(share.x, 0) * max(share.y, 0);
    }
    work[s.start + id.y * s.size.x + id.x] = total / (size.x * size.y);
}

float4 wholeMain(uint id : SV_VertexID) : SV_Position { return float4(id == 1 ? 3 : -1, id == 2 ? -3 : 1, 0, 1); }
float4 wholeFirst(float4 at : SV_Position) : SV_Target { return picture.Load(int4(int2(at.xy), 0, 0)); }
float4 wholeChroma(float4 at : SV_Position) : SV_Target { return chroma.Load(int4(int2(at.xy), 0, 0)).rgrg; }

float result(uint index, float2 at) {
    const bool pixelated = blocks.x > 0;
    const float2 size = paired(index) ? part.zw / 2 : part.zw;
    const Sheet s = sheet(index, pixelated ? blocks.xy : part.zw, pixelated ? blocks.zw : part.zw / 2);
    const uint2 one = min(uint2(pixelated ? at * s.size / size - .001 : at), s.size - 1); // Halfway belongs to the block before.
    return made[s.start + one.y * s.size.x + one.x];
}
// The second color is how much of the first to use.
struct Mixed { float4 color : SV_Target0, share : SV_Target1; };
Mixed mixed(float4 color, float2 at) {
    Mixed m;
    m.color = color;
    m.share = use.y * (use.z > 0 ? saturate(.5 - rounded(at - part.zw / 2, part.zw / 2, use.z)) : 1);
    return m;
}
Mixed softFirst(float4 at : SV_Position) {
    const float2 p = at.xy - part.xy;
    float4 color = result(0, p);
    [branch] if (use.w > 0) color.gba = float3(result(1, p), result(2, p), result(3, p));
    return mixed(color, p);
}
Mixed softChroma(float4 at : SV_Position) {
    const float2 p = at.xy - part.xy / 2;
    return mixed(float4(result(1, p), result(2, p), 0, 0), p * 2);
}

// ---- Blend modes. The layer's straight color is combined with the canvas in RGB, as FFmpeg does.

float4 straight(float2 q) {
    float4 color;
    [branch] if (canvas.z > 0 || turn.w > 0) color = decoded(coded(q));
    else color = first(q);
    return color;
}
float3 blended(float3 b, float4 top) {
    const float3 c = saturate(top.rgb / max(top.a, 1e-4));
    float3 r = b + c;                                                         // Add.
    if (canvas.w == 1) r = b + c - b * c;                                     // Screen.
    else if (canvas.w == 2) r = b * c;                                        // Multiply.
    else if (canvas.w == 3) r = b < .5 ? 2 * b * c : 1 - 2 * (1 - b) * (1 - c); // Overlay.
    return saturate(r) * top.a;
}
float4 mixed(float2 at) {
    const float2 q = upright(at);
    const float4 top = dress(straight(q), at, q);
    const float4 b = decoded(float4(under.Load(int3(int2(at), 0)).r, underChroma.SampleLevel(smooth, at / canvas.xy, 0).rg, 1));
    return code(float4(blended(b.rgb, top), top.a));
}
float4 lumaBlend(float4 at : SV_Position) : SV_Target { return mixed(at.xy).xxxw; }
float4 chromaBlend(float4 at : SV_Position) : SV_Target {
    const float2 middle = at.xy * 2;
    return ((mixed(middle + float2(-.5, -.5)) + mixed(middle + float2(.5, -.5)) +
             mixed(middle + float2(-.5, .5)) + mixed(middle + float2(.5, .5))) * .25).yzzw;
}

// ---- Stills. These draw in RGB, for a JPEG.

float4 colorMain(float4 at : SV_Position) : SV_Target {
    const float2 span = abs(map.zw), q = upright(at.xy);
    float4 color;
    // A check is a small picture of a large one, and a few samples skip whole lines of it. Average
    // every source pixel instead: a thin line on a clear ground stays as bright.
    [branch] if (span.x > 1.6 && source.z > 0) {
        const float2 count = clamp(ceil(span), 1, source.z), middle = place(q);
        float2 uv = 0;
        color = 0;
        [loop] for (float y = .5; y < count.y; ++y) [loop] for (float x = .5; x < count.x; ++x) {
            const float2 one = middle + (float2(x, y) / count - .5) * span;
            color += linearAt(picture, one, source.xy, crop);
            [branch] if (canvas.z == 1) uv += linearAt(chroma, one * .5, source.xy * 2, crop * .5).rg;
        }
        color /= count.x * count.y;
        [branch] if (canvas.z == 1) color = float4(color.r, uv / (count.x * count.y), 1);
        [branch] if (turn.w > 0) color = graded(color);
        [branch] if (canvas.z > 0 || turn.w > 0) color = decoded(color);
    } else color = straight(q);
    color = dress(color, at.xy, q);
    [branch] if (source.w > 0) {
        // FFmpeg's check pictures hold Rec. 709 samples in a JPEG, which is read as Rec. 601. A model
        // compares them with these, so these come out the same.
        const float y = dot(color.rgb, luminance);
        const float2 rb = color.rb - y;
        color.rgb = y + float3(.8903 * rb.x, -.4535 * rb.x - .1855 * rb.y, .9549 * rb.y);
    }
    return color;
}
float4 colorBlend(float4 at : SV_Position) : SV_Target {
    const float2 q = upright(at.xy);
    const float4 top = dress(straight(q), at.xy, q);
    return float4(blended(under.Load(int3(int2(at.xy), 0)).rgb, top), top.a);
}
