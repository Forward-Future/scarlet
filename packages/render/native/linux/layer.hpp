#pragma once
// What the kernels need to know about one layer. Shared with kernels.cu, so plain numbers only.

struct LayerValues {
    float x, y, w, h;                 // Position and size on the canvas before any turn, in pixels.
    float cropX, cropY, cropW, cropH; // The part of the source that is shown, in source pixels.
    int flipX, flipY, turned;         // Mirrored each way, and turned clockwise about the middle.
    float turnX, turnY;               // The turn's cosine and sine.
    float opacity, radius, border;
    float shadowX, shadowY, sigma, shadowOpacity; // The offset as the turned layer sees it. No shadow while the last one is zero.
    float borderColor[4];             // In the target's own codes, and its opacity.
    float tint[3];                    // The shadow's color, in the target's own codes.
    int masked;                       // 1 to see the finished layer only inside a rounded rectangle, -1 only outside.
    float maskX, maskY, maskW, maskH; // The middle and half the size of that rectangle.
    float maskRadius, maskFade;       // Its corner radius, and how much its edge fades in a pixel.
    float maskTurnX, maskTurnY;       // The cosine and sine of its turn.
    int kind;                         // 0 is an image, 1 a recording, 2 a graphic in the encoder's codes with opacity.
    int blend;                        // As in Blend.
    int most;                         // The most samples a side in a check, or zero.
    int shift;                        // Whether a check shifts the colors.
    unsigned long long main, chroma;  // Textures. Only a recording has the second.
    unsigned long long look;          // The texture of a color table, or zero.
    float from, shades, steps;        // Its first shade, how many there are, and how many fit between 0 and 1.
    float offset, scale, chromaScale, rv, gu, gv, bu; // As in LookFile.
    float codes;                      // What makes a recording's numbers codes from 0 to 1.
    int faded, rgb;                   // Whether the finished layer fades to a color, and whether the target's own codes are RGB.
    float fade[3], lumaLeft, colorLeft; // That color in the target's own codes, and how much of the layer's own is left.
};

// A part of a source to blur or pixelate before it is drawn.
struct SoftValues {
    unsigned long long main, chroma; // Its textures. Only a recording has the second.
    int left, top, width, height;    // The part, in pixels of the first.
    float keep[4];                   // How much of the average so far the next number leaves: along rows and columns of luma, then of color.
    int passes;                      // How often to average.
    float amount, corner;            // How much of the result to mix in, and the corner radius.
    int blocks[4];                   // How many across and down, of luma and then of color. Zero to blur.
};

// The part of the canvas that a layer can touch, in the kernel's own steps.
struct Region { int left, top, columns, rows; };

// A source in sixteen bits: rows of luma, and rows of color pairs at half the resolution. An image or a
// graphic is all in the first, with four numbers a pixel.
struct Deep { unsigned short *first, *chroma; int firstPitch, chromaPitch, width, height; };

// A canvas in the GPU's memory: rows of luma followed by rows of color, or rows of BGRA.
struct Canvas { unsigned char* data; int pitch, width, height; };
