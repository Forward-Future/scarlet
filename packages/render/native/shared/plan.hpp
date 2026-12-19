#pragma once
// One render request, read the same way by the Windows and Linux workers. No platform JSON
// library: a full 4,096-picture request parses in a few milliseconds, with each path stored once.

#include <array>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <limits>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

inline void require(bool valid, const char* reason) {
    if (!valid) throw std::runtime_error(reason);
}

// A small image can come with the request instead of in a file, as a "data:" address in base 64.
inline bool inlined(std::string_view path) { return path.substr(0, 5) == "data:"; }
inline std::vector<uint8_t> unpacked(std::string_view address) {
    const size_t comma = address.find(',');
    require(comma != std::string_view::npos && comma >= 7 && address.substr(comma - 7, 7) == ";base64", "unknown image address");
    std::vector<uint8_t> bytes;
    bytes.reserve((address.size() - comma) / 4 * 3);
    uint32_t bits = 0, count = 0;
    for (const char c : address.substr(comma + 1)) {
        if (c == '=') break;
        const int value = c >= 'A' && c <= 'Z' ? c - 'A' : c >= 'a' && c <= 'z' ? c - 'a' + 26 : c >= '0' && c <= '9' ? c - '0' + 52 : c == '+' ? 62 : c == '/' ? 63 : -1;
        require(value >= 0, "malformed image address");
        bits = bits << 6 | uint32_t(value);
        if ((count += 6) >= 8) bytes.push_back(uint8_t(bits >> (count -= 8)));
    }
    require(!bytes.empty(), "empty image address");
    return bytes;
}

struct LayerRect { float x, y, w, h; };

// A clockwise turn, as its cosine and sine. Quarter turns are exact.
struct Turn {
    float x = 1, y = 0;

    Turn() = default;
    explicit Turn(double degrees) {
        const double quarters = degrees / 90;
        if (quarters == std::floor(quarters)) {
            const int n = (int(std::fmod(quarters, 4)) + 4) % 4;
            x = float((n == 0) - (n == 2));
            y = float((n == 1) - (n == 3));
        } else {
            x = float(std::cos(degrees * 0.017453292519943295));
            y = float(std::sin(degrees * 0.017453292519943295));
        }
    }
    bool any() const { return x != 1 || y != 0; }
    // A direction on the canvas, as whatever was turned sees it.
    std::array<float, 2> back(float dx, float dy) const { return {dx * x + dy * y, dy * x - dx * y}; }
};

enum class Blend : uint32_t { Normal, Screen, Multiply, Overlay, Add };

// A part of a layer's own picture to blur or pixelate before anything else happens to it. FFmpeg's
// gblur keeps running averages instead of adding up a bell curve, so these are its settings.
struct Soft {
    float x, y, w, h;     // In the picture's pixels. Even in a recording, where four of them share a color.
    float across, down;   // How far luma is blurred each way, as a standard deviation in pixels.
    float spread;         // How much further color is, in pixels of luma: twice as far where FFmpeg blurs 4:2:0.
    float passes;         // How often the averages run.
    float amount;         // How much of the result to mix in, up to 1.
    float corner;         // The part's corner radius.
    float block;          // The size of the blocks to make instead, or zero.

    void check(float width, float height, bool shared) const {
        for (const float n : {x, y, w, h}) require(!shared || std::fmod(n, 2.f) == 0, "a blurred part cuts through a color");
        require(x + w <= width && y + h <= height, "a blurred part lies outside the picture");
    }
};

struct Layer {
    uint32_t file = 0;       // Index into Request::files.
    uint32_t occurrence = 0; // The same file can appear twice in one picture at unrelated times.
    uint32_t step = 0;
    uint32_t look = 0;       // Its color table, as an index into Request::looks plus one. Zero for none.
    uint32_t firstSoft = 0, softs = 0; // The parts to blur, in Request::softs.
    bool seek = false, shadow = false, styled = false, masked = false, faded = false;
    bool flipX = false, flipY = false; // Mirror the part that is shown, not where it goes.
    Turn turn;                         // About the middle of `dest`, which is where it lies before that.
    Blend blend = Blend::Normal;
    double time = 0, sourceStart = 0, sourceIn = 0;
    double sourceOut = std::numeric_limits<double>::infinity();
    LayerRect dest{}, crop{};
    float opacity = 0, radius = 0, border = 0;
    std::array<float, 4> borderRGBA{1, 1, 1, 1};
    std::array<float, 7> shadowStyle{}; // Offset x, y, sigma, opacity, then straight RGB.
    // A rounded rectangle on the canvas that the finished layer is seen through: its middle, half its
    // size, corner radius, turn in degrees, how many pixels its edge fades over, and 1 to see what is outside.
    std::array<float, 8> mask{};
    // The finished layer on its way to one color: how much of its luma and of its color is left, then that color in straight RGB.
    std::array<float, 5> fade{1, 1, 0, 0, 0};

    bool plain() const {
        return opacity == 1 && radius == 0 && border == 0 && !shadow && !masked && blend == Blend::Normal;
    }
    // The box on the canvas around a part of the layer, given as it lies before the turn.
    LayerRect around(const LayerRect& part) const {
        if (!turn.any()) return part;
        const float w = std::abs(turn.x) * part.w + std::abs(turn.y) * part.h, h = std::abs(turn.y) * part.w + std::abs(turn.x) * part.h;
        const float middleX = dest.x + dest.w / 2, middleY = dest.y + dest.h / 2;
        const float x = part.x + part.w / 2 - middleX, y = part.y + part.h / 2 - middleY;
        return {middleX + x * turn.x - y * turn.y - w / 2, middleY + x * turn.y + y * turn.x - h / 2, w, h};
    }
    // Whether an opaque picture here hides everything under it.
    bool covers(float width, float height) const {
        if (!plain() || (turn.x != 0 && turn.y != 0)) return false;
        const auto box = around(dest);
        return box.x <= 0 && box.y <= 0 && box.x + box.w >= width && box.y + box.h >= height;
    }
    // The original picture at its original size: its samples can pass through untouched.
    bool unchanged(uint32_t width, uint32_t height) const {
        return plain() && !turn.any() && !flipX && !flipY && !look && !softs && !faded &&
               dest.x == 0 && dest.y == 0 && dest.w == float(width) && dest.h == float(height) &&
               crop.x == 0 && crop.y == 0 && crop.w == 1 && crop.h == 1;
    }
    std::array<float, 7> shadowOr(uint32_t height) const {
        if (styled) return shadowStyle;
        return {0, std::round(height * 10.f / 1080), std::fmax(.5f, height * 18.f / 1080), .45f, 0, 0, 0};
    }
};

// Settings for an encoder inside the worker. Without them, pictures leave uncompressed.
struct EncodeSettings {
    // Whose encoder to use, by the number that GPU maker has on the PCI bus. Zero takes any GPU's.
    static constexpr uint32_t nvidia = 0x10de, amd = 0x1002, intel = 0x8086, qualcomm = 0x4d4f4351;
    uint32_t maker = nvidia;
    bool driver = false;      // Through the driver's encoder instead of NVIDIA's own interface.
    uint32_t scale = 0, ticks = 0, interval = 0;
    uint32_t preset = 0;      // From 1, the fastest, to 7. These are NVENC's P1 to P7.
    bool lowLatency = false;  // Tuned for previews. Otherwise for the best picture.
    bool reorder = false;     // B pictures. Each packet then carries the number of the picture it shows.
    double quality = 0;       // NVENC's constant quality target, or a driver's quantizer.
    std::vector<uint32_t> boundaries; // Pictures that start an independent section.
};

namespace json {
// Reads one request in place. Unknown fields are skipped, so an older worker still understands a newer plan.
class Cursor {
    const char *p, *end;
    std::string unescaped;

    void space() { while (p < end && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) ++p; }
    bool take(char c) {
        space();
        if (p == end || *p != c) return false;
        ++p;
        return true;
    }
    void expect(char c) { require(take(c), "malformed request"); }
    bool word(const char* text) {
        const size_t n = std::strlen(text);
        if (size_t(end - p) < n || std::memcmp(p, text, n)) return false;
        p += n;
        return true;
    }
    unsigned hex4() {
        require(end - p >= 4, "malformed escape");
        unsigned value = 0;
        const auto result = std::from_chars(p, p + 4, value, 16);
        require(result.ec == std::errc() && result.ptr == p + 4, "malformed escape");
        p += 4;
        return value;
    }
    void utf8(unsigned code) {
        auto put = [this](unsigned byte) { unescaped.push_back(char(byte)); };
        if (code < 0x80) put(code);
        else if (code < 0x800) { put(0xc0 | code >> 6); put(0x80 | (code & 63)); }
        else if (code < 0x10000) { put(0xe0 | code >> 12); put(0x80 | (code >> 6 & 63)); put(0x80 | (code & 63)); }
        else { put(0xf0 | code >> 18); put(0x80 | (code >> 12 & 63)); put(0x80 | (code >> 6 & 63)); put(0x80 | (code & 63)); }
    }

public:
    explicit Cursor(std::string_view text) : p(text.data()), end(text.data() + text.size()) {}

    double number() {
        space();
        double value = 0;
        const auto result = std::from_chars(p, end, value);
        require(result.ec == std::errc() && std::isfinite(value) && std::abs(value) <= 1e8, "invalid number");
        p = result.ptr;
        return value;
    }
    uint32_t whole(uint32_t max, const char* reason) {
        const double value = number();
        require(value >= 0 && value <= max && value == std::floor(value), reason);
        return uint32_t(value);
    }
    bool boolean() {
        space();
        if (word("true")) return true;
        require(word("false"), "expected true or false");
        return false;
    }
    // Valid until the next string is read. Most paths have no escapes on Linux; every Windows path does.
    std::string_view string() {
        expect('"');
        const char* start = p;
        while (p < end && *p != '"' && *p != '\\') {
            require(static_cast<unsigned char>(*p) >= 0x20, "malformed string");
            ++p;
        }
        require(p < end, "unterminated string");
        if (*p == '"') return {start, size_t(p++ - start)};
        unescaped.assign(start, p);
        for (;;) {
            require(p < end, "unterminated string");
            const char c = *p++;
            if (c == '"') return unescaped;
            if (c != '\\') {
                require(static_cast<unsigned char>(c) >= 0x20, "malformed string");
                unescaped.push_back(c);
                continue;
            }
            require(p < end, "malformed escape");
            switch (*p++) {
                case '"': unescaped.push_back('"'); break;
                case '\\': unescaped.push_back('\\'); break;
                case '/': unescaped.push_back('/'); break;
                case 'b': unescaped.push_back('\b'); break;
                case 'f': unescaped.push_back('\f'); break;
                case 'n': unescaped.push_back('\n'); break;
                case 'r': unescaped.push_back('\r'); break;
                case 't': unescaped.push_back('\t'); break;
                case 'u': {
                    unsigned code = hex4();
                    if (code >= 0xd800 && code < 0xdc00) {
                        require(word("\\u"), "malformed surrogate pair");
                        const unsigned low = hex4();
                        require(low >= 0xdc00 && low < 0xe000, "malformed surrogate pair");
                        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                    } else require(code < 0xdc00 || code >= 0xe000, "malformed surrogate pair");
                    utf8(code);
                    break;
                }
                default: require(false, "malformed escape");
            }
        }
    }
    template <class Visit> void object(Visit visit) {
        expect('{');
        if (take('}')) return;
        do {
            // Keys are plain names. Copy one that was escaped before its value reuses the buffer.
            std::string_view key = string();
            std::string copy;
            if (key.data() == unescaped.data()) key = copy = std::string(key);
            expect(':');
            visit(key);
        } while (take(','));
        expect('}');
    }
    template <class Visit> void array(Visit visit) {
        expect('[');
        if (take(']')) return;
        do visit(); while (take(','));
        expect(']');
    }
    template <size_t N> void floats(std::array<float, N>& out) {
        size_t n = 0;
        array([&] {
            const double value = number();
            require(n < N && std::abs(value) <= 1e5, "invalid style");
            out[n++] = float(value);
        });
        require(n == N, "invalid style size");
    }
    void skip(unsigned depth = 0) {
        require(depth < 32, "request nested too deeply");
        space();
        require(p < end, "malformed request");
        if (*p == '{') object([&](std::string_view) { skip(depth + 1); });
        else if (*p == '[') array([&] { skip(depth + 1); });
        else if (*p == '"') string();
        else if (!word("true") && !word("false") && !word("null")) number();
    }
    void finish() {
        space();
        require(p == end, "unexpected text after the request");
    }
};
} // namespace json

struct Request {
    enum class Output { Bgra, Nv12, Jpeg, Avc };

    uint32_t width = 0, height = 0;
    double fps = 0;
    Output output = Output::Bgra;
    bool check = false;             // A picture for a model to look at. See the compositors.
    EncodeSettings encode;
    std::vector<std::string> files; // UTF-8, each path once.
    std::vector<std::string> looks; // The same, for the color tables.
    std::vector<Layer> layers;      // Every picture's layers in drawing order.
    std::vector<Soft> softs;        // What they blur, each layer's together.
    std::vector<uint32_t> starts;   // Where each picture's layers begin, plus the end.

    uint32_t size() const { return uint32_t(starts.size() - 1); }
    const Layer* begin(uint32_t i) const { return layers.data() + starts[i]; }
    const Layer* end(uint32_t i) const { return layers.data() + starts[i + 1]; }

    explicit Request(std::string_view line) {
        require(!line.empty() && line.size() <= 32u << 20, "invalid request size");
        starts.push_back(0);
        bool format = false, jpeg = false, nv12 = false, avc = false;
        json::Cursor in(line);
        in.object([&](std::string_view key) {
            if (key == "width") width = in.whole(8192, "invalid output size");
            else if (key == "height") height = in.whole(8192, "invalid output size");
            else if (key == "fps") fps = in.number();
            else if (key == "check") check = in.boolean();
            else if (key == "format") {
                const auto name = in.string();
                jpeg = name == "jpeg";
                format = jpeg || name == "bgra";
            } else if (key == "packing") {
                require(in.string() == "nv12", "invalid output packing");
                nv12 = true;
            } else if (key == "avc") {
                readEncode(in);
                avc = true;
            } else if (key == "frames") {
                in.array([&] {
                    require(starts.size() <= 4096, "too many pictures");
                    readFrame(in);
                });
            } else in.skip();
        });
        in.finish();
        require(format, "unknown frame format");
        require(width && height && uint64_t(width) * height <= 36'000'000, "invalid output size");
        require(fps > 0 && size() > 0, "invalid frame rate or count");
        require(!nv12 || (!jpeg && width % 2 == 0 && height % 2 == 0), "invalid output packing");
        require(!avc || nv12, "an encoder needs NV12 pictures");
        check = check && jpeg;
        output = avc ? Output::Avc : nv12 ? Output::Nv12 : jpeg ? Output::Jpeg : Output::Bgra;
        uint32_t previous = 0;
        for (const uint32_t cut : encode.boundaries) {
            require(cut > previous && cut < size(), "invalid section boundary");
            previous = cut;
        }
    }

private:
    void readEncode(json::Cursor& in) {
        in.object([&](std::string_view key) {
            if (key == "encoder") {
                const auto name = in.string();
                encode.driver = name != "nvidia";
                encode.maker = name == "nvidia" ? EncodeSettings::nvidia : name == "amd" ? EncodeSettings::amd :
                               name == "intel" ? EncodeSettings::intel : name == "qualcomm" ? EncodeSettings::qualcomm : 0;
                require(encode.maker || name == "driver", "unknown encoder");
            } else if (key == "scale") encode.scale = in.whole(100'000'000, "invalid video clock");
            else if (key == "ticks") encode.ticks = in.whole(100'000'000, "invalid video clock");
            else if (key == "interval") encode.interval = in.whole(100'000, "invalid keyframe interval");
            else if (key == "quality") encode.quality = in.number();
            else if (key == "preset") encode.preset = in.whole(7, "invalid encoder preset");
            else if (key == "lowLatency") encode.lowLatency = in.boolean();
            else if (key == "reorder") encode.reorder = in.boolean();
            else if (key == "boundaries") in.array([&] {
                require(encode.boundaries.size() < 4096, "too many section boundaries");
                encode.boundaries.push_back(in.whole(4096, "invalid section boundary"));
            });
            else in.skip();
        });
        require(encode.scale && encode.ticks && encode.interval && encode.preset &&
                encode.quality >= 0 && encode.quality <= 51 && !(encode.driver && encode.reorder), "invalid encoder settings");
    }

    static uint32_t index(std::vector<std::string>& paths, std::string_view path) {
        require(!path.empty() && path.find('\0') == std::string_view::npos, "invalid media path");
        // Playback repeats the same few files, so the latest ones are the likely match.
        for (size_t i = paths.size(); i--;) if (paths[i] == path) return uint32_t(i);
        paths.emplace_back(path);
        return uint32_t(paths.size() - 1);
    }

    static Blend blendMode(std::string_view name) {
        if (name == "normal") return Blend::Normal;
        if (name == "screen") return Blend::Screen;
        if (name == "multiply") return Blend::Multiply;
        if (name == "overlay") return Blend::Overlay;
        require(name == "add", "unknown blend mode");
        return Blend::Add;
    }

    static Soft soft(json::Cursor& in) {
        std::array<float, 11> v{};
        in.floats(v);
        const Soft s{v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8], v[9], v[10]};
        for (size_t i = 0; i < 4; ++i) require(v[i] >= 0 && v[i] <= 16384 && v[i] == std::floor(v[i]), "invalid blurred part");
        require(s.w > 0 && s.h > 0 && s.across >= 0 && s.down >= 0 && s.spread > 0 && s.spread <= 4 && s.amount >= 0 && s.amount <= 1 && s.corner >= 0 &&
                (s.block ? s.block >= 2 : s.passes >= 1 && s.passes <= 4 && s.passes == std::floor(s.passes)), "invalid blur");
        return s;
    }

    void readFrame(json::Cursor& in) {
        const size_t first = layers.size();
        in.array([&] {
            require(layers.size() - first < 64, "too many layers");
            Layer layer;
            bool path = false;
            unsigned geometry = 0;
            auto number = [&](float& out, unsigned bit) { out = float(in.number()); geometry |= 1u << bit; };
            in.object([&](std::string_view key) {
                if (key == "path") { layer.file = index(files, in.string()); path = true; }
                else if (key == "time") { layer.time = in.number(); geometry |= 1; }
                else if (key == "x") number(layer.dest.x, 1);
                else if (key == "y") number(layer.dest.y, 2);
                else if (key == "w") number(layer.dest.w, 3);
                else if (key == "h") number(layer.dest.h, 4);
                else if (key == "sx") number(layer.crop.x, 5);
                else if (key == "sy") number(layer.crop.y, 6);
                else if (key == "sw") number(layer.crop.w, 7);
                else if (key == "sh") number(layer.crop.h, 8);
                else if (key == "opacity") number(layer.opacity, 9);
                else if (key == "radius") number(layer.radius, 10);
                else if (key == "shadow") layer.shadow = in.boolean();
                else if (key == "seek") layer.seek = in.boolean();
                else if (key == "flipX") layer.flipX = in.boolean();
                else if (key == "flipY") layer.flipY = in.boolean();
                else if (key == "rotation") layer.turn = Turn(in.number());
                else if (key == "mask") { in.floats(layer.mask); layer.masked = true; }
                else if (key == "fade") { in.floats(layer.fade); layer.faded = true; }
                else if (key == "step") layer.step = in.whole(4096, "invalid step");
                else if (key == "sourceStart") layer.sourceStart = in.number();
                else if (key == "sourceIn") layer.sourceIn = in.number();
                else if (key == "sourceOut") layer.sourceOut = in.number();
                else if (key == "border") layer.border = float(in.number());
                else if (key == "borderRGBA") in.floats(layer.borderRGBA);
                else if (key == "shadowStyle") { in.floats(layer.shadowStyle); layer.styled = true; }
                else if (key == "blend") layer.blend = blendMode(in.string());
                else if (key == "look") layer.look = index(looks, in.string()) + 1;
                else if (key == "blur") {
                    layer.firstSoft = uint32_t(softs.size());
                    in.array([&] { softs.push_back(soft(in)); });
                    layer.softs = uint32_t(softs.size()) - layer.firstSoft;
                    require(layer.softs <= 32, "too many blurred parts");
                }
                else in.skip();
            });
            const auto& c = layer.crop;
            require(path && geometry == 0x7ff && (layer.seek || !layer.step) && layer.time >= 0 &&
                    layer.sourceStart >= 0 && layer.sourceIn >= 0 && layer.sourceIn < layer.sourceOut &&
                    layer.dest.w > 0 && layer.dest.h > 0 && layer.border >= 0 && layer.radius >= 0 &&
                    c.x >= 0 && c.y >= 0 && c.w > 0 && c.h > 0 && c.x + c.w <= 1.00001f && c.y + c.h <= 1.00001f &&
                    layer.opacity >= 0 && layer.opacity <= 1 && (!layer.masked || layer.mask[6] > 0) &&
                    layer.fade[0] >= 0 && layer.fade[0] <= 1 && layer.fade[1] >= 0 && layer.fade[1] <= 1, "invalid layer");
            for (size_t i = first; i < layers.size(); ++i) layer.occurrence += layers[i].file == layer.file;
            layers.push_back(layer);
        });
        starts.push_back(uint32_t(layers.size()));
    }
};
