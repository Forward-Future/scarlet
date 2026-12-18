// Checks for the code both workers share. They need no codec and no GPU, so they run on any machine.
#include "library.hpp"
#include "prores.hpp"
#include <atomic>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <functional>
#include <random>

namespace {
int checks = 0;
#define CHECK(value) check(value, #value, __LINE__)
void check(bool valid, const char* text, int line) {
    ++checks;
    if (!valid) throw std::runtime_error("line " + std::to_string(line) + ": " + text);
}

void rejects(const char* expected, const std::function<void()>& run) {
    try { run(); }
    catch (const std::runtime_error& error) {
        ++checks;
        if (std::string(error.what()).find(expected) == std::string::npos)
            throw std::runtime_error("expected \"" + std::string(expected) + "\", got \"" + error.what() + "\"");
        return;
    }
    throw std::runtime_error("expected a rejection: " + std::string(expected));
}

// ---- A minimal movie writer -------------------------------------------------------------------

struct Bytes {
    Buffer data;
    Bytes& u8(unsigned v) { data.push_back(uint8_t(v)); return *this; }
    Bytes& u16(unsigned v) { return u8(v >> 8 & 255).u8(v & 255); }
    Bytes& u32(uint32_t v) { return u16(v >> 16).u16(v & 65535); }
    Bytes& u64(uint64_t v) { return u32(uint32_t(v >> 32)).u32(uint32_t(v)); }
    Bytes& zeros(size_t n) { data.insert(data.end(), n, 0); return *this; }
    Bytes& add(const Buffer& b) { data.insert(data.end(), b.begin(), b.end()); return *this; }
    Bytes& add(const Bytes& b) { return add(b.data); }
};
Bytes box(const char (&name)[5], const Bytes& body) {
    return Bytes().u32(uint32_t(body.data.size() + 8)).u32(fourcc(name)).add(body);
}

struct BitWriter {
    Buffer bytes;
    unsigned used = 8;
    void bits(uint32_t value, unsigned count) {
        while (count--) {
            if (used == 8) { bytes.push_back(0); used = 0; }
            bytes.back() |= uint8_t((value >> count & 1) << (7 - used++));
        }
    }
    void ue(uint32_t value) {
        unsigned length = 0;
        while ((value + 1) >> (length + 1)) ++length;
        bits(0, length);
        bits(value + 1, length + 1);
    }
    Buffer finish() {
        bits(1, 1);
        Buffer escaped;
        for (size_t i = 0, zeros = 0; i < bytes.size(); ++i) {
            if (zeros >= 2 && bytes[i] <= 3) { escaped.push_back(3); zeros = 0; }
            zeros = bytes[i] ? 0 : zeros + 1;
            escaped.push_back(bytes[i]);
        }
        return escaped;
    }
};

Buffer avcSequence(unsigned width, unsigned height) {
    BitWriter w;
    w.bits(0x67, 8);
    w.bits(100, 8); w.bits(0, 8); w.bits(51, 8);
    w.ue(0);                           // seq_parameter_set_id
    w.ue(1); w.ue(0); w.ue(0);         // 4:2:0, 8 bit
    w.bits(0, 2);
    w.ue(0); w.ue(2);                  // frame_num and picture order
    w.ue(4); w.bits(0, 1);
    const unsigned mbw = (width + 15) / 16, mbh = (height + 15) / 16;
    w.ue(mbw - 1); w.ue(mbh - 1);
    w.bits(1, 1); w.bits(1, 1);
    const unsigned right = (mbw * 16 - width) / 2, bottom = (mbh * 16 - height) / 2;
    w.bits(right || bottom, 1);
    if (right || bottom) { w.ue(0); w.ue(right); w.ue(0); w.ue(bottom); }
    w.bits(0, 1);
    return w.finish();
}

struct Picture { int64_t dts, pts; bool sync, reference = true; };

struct Spec {
    std::vector<Picture> pictures;
    uint32_t scale = 30000, movieScale = 1000, delta = 1001;
    unsigned width = 1920, height = 1080, lengthSize = 4, perChunk = 7;
    bool allSync = false, wideOffsets = false, mirrored = false, second = false;
    unsigned quarters = 0; // Clockwise quarter turns to show it upright.
    std::vector<std::pair<int64_t, int64_t>> edits; // Movie-clock duration, media time.
    unsigned fragment = 0;                          // Pictures per fragment, or zero for a plain movie.
};

Bytes coded(const Spec& spec, size_t i) {
    const auto& p = spec.pictures[i];
    const unsigned size = 9 + unsigned(i % 13);
    Bytes out;
    for (unsigned b = spec.lengthSize; b--;) out.u8(size >> (8 * b) & 255);
    out.u8(p.sync ? 0x65 : p.reference ? 0x41 : 0x01);
    for (unsigned k = 1; k < size; ++k) out.u8((unsigned(i * 7 + k) & 127) | 4);
    return out;
}

std::string write(const std::string& name, const Spec& spec) {
    const Buffer sps = avcSequence(spec.width, spec.height), pps{0x68, 0xee, 0x3c, 0x80};
    Bytes avcC;
    avcC.u8(1).u8(100).u8(0).u8(51).u8(0xfc | (spec.lengthSize - 1)).u8(0xe1).u16(unsigned(sps.size())).add(sps)
        .u8(1).u16(unsigned(pps.size())).add(pps);
    Bytes entry;
    entry.zeros(6).u16(1).zeros(16).u16(spec.width).u16(spec.height).u32(0x480000).u32(0x480000).u32(0).u16(1)
        .zeros(32).u16(24).u16(0xffff).add(box("avcC", avcC));
    const bool fragmented = spec.fragment > 0;
    const size_t count = fragmented ? 0 : spec.pictures.size();
    auto table = [&](uint64_t at) {
        Bytes stts, ctts, stss, stsz, stsc, stco, syncs;
        stts.u32(0).u32(count ? 1 : 0);
        if (count) stts.u32(uint32_t(count)).u32(spec.delta);
        ctts.u32(0).u32(uint32_t(count));
        stsz.u32(0).u32(0).u32(uint32_t(count));
        uint32_t syncCount = 0;
        for (size_t i = 0; i < count; ++i) {
            ctts.u32(1).u32(uint32_t(int32_t(spec.pictures[i].pts - spec.pictures[i].dts)));
            stsz.u32(uint32_t(coded(spec, i).data.size()));
            if (spec.pictures[i].sync) { ++syncCount; syncs.u32(uint32_t(i + 1)); }
        }
        stss.u32(0).u32(syncCount).add(syncs);
        const uint32_t chunks = uint32_t((count + spec.perChunk - 1) / spec.perChunk), tail = uint32_t(count % spec.perChunk);
        stsc.u32(0).u32(count ? 1 + (tail && chunks > 1) : 0);
        if (count) stsc.u32(1).u32(chunks == 1 && tail ? tail : spec.perChunk).u32(1);
        if (tail && chunks > 1) stsc.u32(chunks).u32(tail).u32(1);
        stco.u32(0).u32(chunks);
        for (size_t i = 0; i < count; ++i) {
            if (i % spec.perChunk == 0) spec.wideOffsets ? stco.u64(at) : stco.u32(uint32_t(at));
            at += coded(spec, i).data.size();
        }
        Bytes stbl;
        stbl.add(box("stsd", Bytes().u32(0).u32(1).add(box("avc1", entry)))).add(box("stts", stts)).add(box("ctts", ctts));
        if (!spec.allSync) stbl.add(box("stss", stss));
        stbl.add(box("stsc", stsc)).add(box("stsz", stsz));
        stbl.add(spec.wideOffsets ? box("co64", stco) : box("stco", stco));
        return stbl;
    };
    auto trak = [&](uint64_t at, uint32_t id) {
        Bytes tkhd;
        tkhd.u32(3).zeros(8).u32(id).zeros(4).u32(0).zeros(16);
        const Turn turn(spec.quarters * 90);
        auto fixed = [](float v) { return uint32_t(int32_t(v * 0x10000)); };
        tkhd.u32(fixed(turn.x)).u32(fixed(turn.y)).u32(0).u32(fixed(spec.mirrored ? turn.y : -turn.y)).u32(fixed(turn.x)).u32(0).u32(0).u32(0).u32(0x40000000);
        tkhd.u32(spec.width << 16).u32(spec.height << 16);
        Bytes body;
        body.add(box("tkhd", tkhd));
        if (!spec.edits.empty()) {
            Bytes elst;
            elst.u32(0).u32(uint32_t(spec.edits.size()));
            for (const auto& [duration, start] : spec.edits) elst.u32(uint32_t(duration)).u32(uint32_t(int32_t(start))).u32(0x10000);
            body.add(box("edts", box("elst", elst)));
        }
        const Bytes url = box("url ", Bytes().u32(1));
        const Bytes dinf = box("dinf", box("dref", Bytes().u32(0).u32(1).add(url)));
        const Bytes mdhd = Bytes().u32(0).zeros(8).u32(spec.scale).u32(0).u32(0);
        const Bytes hdlr = Bytes().u32(0).u32(0).u32(fourcc("vide")).zeros(13);
        body.add(box("mdia", Bytes().add(box("mdhd", mdhd)).add(box("hdlr", hdlr))
            .add(box("minf", Bytes().add(dinf).add(box("stbl", table(at)))))));
        return box("trak", body);
    };
    auto moov = [&](uint64_t at) {
        Bytes body;
        body.add(box("mvhd", Bytes().u32(0).zeros(8).u32(spec.movieScale).zeros(84)));
        body.add(trak(at, 1));
        if (spec.second) body.add(trak(at, 2));
        if (fragmented) body.add(box("mvex", box("trex", Bytes().u32(0).u32(1).u32(1).u32(spec.delta).u32(0).u32(0x10000))));
        return box("moov", body);
    };
    Bytes file = box("ftyp", Bytes().u32(fourcc("isom")).u32(0));
    const uint64_t header = file.data.size() + moov(0).data.size() + 8;
    file.add(moov(header));
    if (!fragmented) {
        Bytes mdat;
        for (size_t i = 0; i < count; ++i) mdat.add(coded(spec, i));
        file.add(box("mdat", mdat));
    } else for (size_t from = 0; from < spec.pictures.size(); from += spec.fragment) {
        const size_t to = std::min(spec.pictures.size(), from + spec.fragment);
        auto moof = [&](uint32_t offset) {
            Bytes trun;
            trun.u32(0x01000e01).u32(uint32_t(to - from)).u32(offset); // Version 1: sizes, flags and signed delays.
            for (size_t i = from; i < to; ++i) trun.u32(uint32_t(coded(spec, i).data.size()))
                .u32(spec.pictures[i].sync ? 0x2000000 : 0x1010000).u32(uint32_t(int32_t(spec.pictures[i].pts - spec.pictures[i].dts)));
            Bytes traf;
            traf.add(box("tfhd", Bytes().u32(0x020000).u32(1)));
            traf.add(box("tfdt", Bytes().u32(0x01000000).u64(uint64_t(spec.pictures[from].dts))));
            traf.add(box("trun", trun));
            return box("moof", Bytes().add(box("mfhd", Bytes().u32(0).u32(1))).add(box("traf", traf)));
        };
        const size_t size = moof(0).data.size();
        file.add(moof(uint32_t(size + 8)));
        Bytes mdat;
        for (size_t i = from; i < to; ++i) mdat.add(coded(spec, i));
        file.add(box("mdat", mdat));
    }
    const auto path = (std::filesystem::temp_directory_path() / name).string();
    std::ofstream(path, std::ios::binary).write(reinterpret_cast<const char*>(file.data.data()), std::streamsize(file.data.size()));
    return path;
}

struct Opened {
    std::string path;
    LocalFile file;
    Movie movie;
    explicit Opened(const Spec& spec, const char* name = "scarlet-shared-test.mp4") : path(write(name, spec)), file(path), movie(file) {}
    ~Opened() { std::error_code ignored; std::filesystem::remove(path, ignored); }
};

// I P B B P B B in decode order, with an independent picture every `group` pictures.
Spec camera(int count, int group, bool open = false) {
    Spec spec;
    std::vector<int> shown;
    for (int g = 0; g < count; g += group) {
        const int end = std::min(count, g + group);
        if (open && g) { shown.push_back(g + 2); shown.push_back(g); shown.push_back(g + 1); }
        else shown.push_back(g);
        for (int at = open && g ? g + 3 : g + 1; at < end; at += 3) {
            const int anchor = std::min(at + 2, end - 1);
            shown.push_back(anchor);
            for (int b = at; b < anchor; ++b) shown.push_back(b);
        }
    }
    for (size_t i = 0; i < shown.size(); ++i) {
        const int n = shown[i];
        const bool sync = open ? n == 0 || (n >= group && n % group == 2) : n % group == 0;
        const bool reference = sync || (i + 1 < shown.size() ? shown[i] > shown[i + 1] || shown[i] == int(i) : true);
        spec.pictures.push_back({int64_t(i) * spec.delta, int64_t(n + 1) * spec.delta, sync, reference});
    }
    spec.edits = {{0, spec.delta}};
    return spec;
}

Layer layerAt(double time, bool seek = false, uint32_t step = 0) {
    Layer layer;
    layer.time = time;
    layer.seek = seek;
    layer.step = step;
    layer.dest = {0, 0, 1920, 1080};
    layer.crop = {0, 0, 1, 1};
    layer.opacity = 1;
    return layer;
}

// ---- Tests --------------------------------------------------------------------------------------

const std::string geometry = R"("x":0,"y":0,"w":1920,"h":1080,"sx":0,"sy":0,"sw":1,"sh":1,"opacity":1,"radius":0,"shadow":false)";

void requests() {
    const Request r(R"({"width":1920,"height":1080,"fps":29.97,"format":"bgra","packing":"nv12","extra":{"a":[1,{"b":null}]},"frames":[[{"path":"C:\\clips\\caf\u00e9 \ud83c\udfac.mp4","time":1.5e0,"seek":true,"step":3,"sourceIn":1,"sourceOut":9.5,)" + geometry +
        R"(}],[],[{"path":"C:\\clips\\caf\u00e9 \ud83c\udfac.mp4","time":2,)" + geometry + R"(},{"path":"/b.png","time":0,"blend":"screen","border":2,"borderRGBA":[1,0,0,0.5],"shadowStyle":[1,2,3,0.4,0,0,0],)" + geometry +
        R"(},{"path":"C:\\clips\\caf\u00e9 \ud83c\udfac.mp4","time":4,)" + geometry + "}]]}\r");
    CHECK(r.size() == 3 && r.files.size() == 2 && r.output == Request::Output::Nv12);
    CHECK(r.files[0] == "C:\\clips\\caf\xc3\xa9 \xf0\x9f\x8e\xac.mp4");
    CHECK(r.begin(0)->seek && r.begin(0)->step == 3 && r.begin(0)->time == 1.5 && r.begin(0)->sourceOut == 9.5);
    CHECK(r.begin(1) == r.end(1) && r.end(2) - r.begin(2) == 3);
    CHECK(r.begin(2)[0].occurrence == 0 && r.begin(2)[1].occurrence == 0 && r.begin(2)[2].occurrence == 1);
    CHECK(r.begin(2)[1].blend == Blend::Screen && !r.begin(2)[1].plain() && r.begin(2)[1].styled);
    CHECK(r.begin(0)->unchanged(1920, 1080) && !r.begin(0)->unchanged(1280, 720));
    CHECK(!r.begin(0)->flipX && !r.begin(0)->flipY);

    auto one = [](const std::string& fields, const std::string& layer) {
        return R"({"width":1920,"height":1080,"fps":30,)" + fields + R"("frames":[[{)" + layer + "}]]}";
    };
    const std::string plain = R"("path":"/a.mp4","time":0,)" + geometry;
    const Request encoded(one(R"("format":"bgra","packing":"nv12","avc":{"scale":30000,"ticks":1001,"interval":15,"quality":28,"preset":2,"lowLatency":true},)", plain));
    CHECK(encoded.output == Request::Output::Avc && encoded.encode.lowLatency && encoded.encode.preset == 2);
    const Request mirrored(one(R"("format":"bgra",)", plain + R"(,"flipX":true)"));
    CHECK(mirrored.begin(0)->flipX && !mirrored.begin(0)->flipY && mirrored.begin(0)->plain() && !mirrored.begin(0)->unchanged(1920, 1080));
    const Request turned(one(R"("format":"bgra",)", plain + R"(,"rotation":-30,"mask":[960,540,200,100,8,45,12,1],"look":"/warm.look")"));
    {
        const Layer& layer = *turned.begin(0);
        CHECK(std::abs(layer.turn.x - .8660254f) < 1e-6f && std::abs(layer.turn.y + .5f) < 1e-6f && layer.turn.any());
        CHECK(layer.masked && layer.mask[0] == 960 && layer.mask[5] == 45 && layer.mask[7] == 1 && !layer.plain());
        CHECK(turned.looks.size() == 1 && turned.looks[0] == "/warm.look" && layer.look == 1 && turned.files.size() == 1);
    }
    CHECK(!mirrored.begin(0)->turn.any() && !mirrored.begin(0)->masked && !mirrored.begin(0)->look);
    CHECK(!Request(one(R"("format":"bgra",)", plain + R"(,"look":"/warm.look")")).begin(0)->unchanged(1920, 1080));
    rejects("invalid layer", [&] { Request(one(R"("format":"bgra",)", plain + R"(,"mask":[960,540,200,100,8,45,0,1])")); });
    rejects("invalid style size", [&] { Request(one(R"("format":"bgra",)", plain + R"(,"mask":[960,540,200,100,8,45,1])")); });
    CHECK(Request(one(R"("format":"jpeg","check":true,)", plain)).check);
    CHECK(!Request(one(R"("format":"bgra","check":true,)", plain)).check);
    rejects("invalid layer", [&] { Request(one(R"("format":"bgra",)", R"("path":"/a.mp4","time":0)")); });
    rejects("invalid layer", [&] { Request(one(R"("format":"bgra",)", plain + R"(,"step":2)")); });
    rejects("invalid number", [&] { Request(one(R"("format":"bgra",)", R"("path":"/a.mp4","time":1e99,)" + geometry)); });
    rejects("needs NV12", [&] { Request(one(R"("format":"bgra","avc":{"scale":30000,"ticks":1001,"interval":15,"quality":28,"preset":2},)", plain)); });
    rejects("unknown frame format", [&] { Request(one("", plain)); });
    rejects("section boundary", [&] { Request(one(R"("format":"bgra","packing":"nv12","avc":{"scale":30000,"ticks":1001,"interval":15,"quality":28,"preset":2,"boundaries":[1]},)", plain)); });
    rejects("unexpected text", [&] { Request(one(R"("format":"bgra",)", plain) + "x"); });
    rejects("malformed", [] { Request("[1]"); });
    rejects("deeply", [] { Request(R"({"x":)" + std::string(100, '[') + std::string(100, ']') + "}"); });
    rejects("media path", [&] { Request(one(R"("format":"bgra",)", R"("path":"a\u0000b","time":0,)" + geometry)); });
    rejects("surrogate", [&] { Request(one(R"("format":"bgra",)", R"("path":"\ud800x","time":0,)" + geometry)); });
}

// Every point of a turned layer has to lie in the box that says where it can show.
void turns() {
    auto same = [](float a, float b) { return std::abs(a - b) < 1e-3f; };
    CHECK(!Turn(0).any() && !Turn(360).any() && !Turn(-720).any() && Turn(.01).any());
    for (const int turns : {-3, 1, 5}) CHECK(Turn(turns * 90).x == 0 && Turn(turns * 90).y == 1);
    CHECK(Turn(180).x == -1 && Turn(180).y == 0 && Turn(270).x == 0 && Turn(270).y == -1);
    Layer layer = layerAt(0);
    for (const double degrees : {0., 17., 90., 135., 180., 251., 270., -33.}) {
        layer.dest = {100, 50, 640, 360};
        layer.turn = Turn(degrees);
        const LayerRect part{180, 90, 200, 120}, box = layer.around(part);
        float left = 1e9f, top = 1e9f, right = -1e9f, bottom = -1e9f;
        for (const float x : {part.x, part.x + part.w}) for (const float y : {part.y, part.y + part.h}) {
            const float dx = x - 420, dy = y - 230, angle = float(degrees * 3.14159265358979 / 180);
            const float onX = 420 + dx * std::cos(angle) - dy * std::sin(angle), onY = 230 + dx * std::sin(angle) + dy * std::cos(angle);
            left = std::min(left, onX); right = std::max(right, onX);
            top = std::min(top, onY); bottom = std::max(bottom, onY);
            // And back to where it was before.
            const auto back = layer.turn.back(onX - 420, onY - 230);
            CHECK(same(back[0], dx) && same(back[1], dy));
        }
        CHECK(same(box.x, left) && same(box.y, top) && same(box.x + box.w, right) && same(box.y + box.h, bottom));
    }
    // A phone's recording on its side fills an upright canvas once it is turned.
    layer.dest = {-420, 420, 1920, 1080};
    layer.turn = Turn(90);
    CHECK(layer.covers(1080, 1920) && !layer.covers(1082, 1920) && !layer.unchanged(1920, 1080));
    layer.turn = Turn(0);
    CHECK(!layer.covers(1080, 1920));
    layer.dest = {-4000, -4000, 9000, 9000};
    CHECK(layer.covers(1080, 1920));
    layer.turn = Turn(45);
    CHECK(!layer.covers(1080, 1920)); // It would, but nobody measured that.
    layer.turn = Turn(0);
    layer.masked = true;
    CHECK(!layer.covers(1080, 1920));
}

void indexes() {
    for (const bool open : {false, true}) for (const unsigned fragment : {0u, 11u}) for (const unsigned lengthSize : {4u, 2u}) {
        auto spec = camera(120, 30, open);
        spec.fragment = fragment;
        spec.lengthSize = lengthSize;
        spec.wideOffsets = lengthSize == 2;
        const Opened opened(spec);
        const auto& m = opened.movie;
        CHECK(m.pictures() == 120 && m.width == 1920 && m.height == 1080 && m.codedHeight == 1088);
        CHECK(std::abs(m.rate - 30000. / 1001) < 1e-9);
        for (uint32_t i = 0; i < 120; ++i) CHECK(std::abs(m.seconds(i) - i * 1001. / 30000) < 1e-12);
        Buffer packet;
        for (uint32_t i = 0; i < 120; ++i) {
            m.annexB(i, packet);
            CHECK(packet.size() == 4 + 9 + i % 13 && packet[3] == 1 && !packet[0] && !packet[1] && !packet[2]);
            CHECK(m.disposable(packet) == !spec.pictures[i].reference);
        }
        // Whatever we start from must be shown no later than the picture we want.
        for (uint32_t shown = 0; shown < 120; ++shown) {
            const uint32_t sample = m.order[shown], key = m.keyframe(sample);
            CHECK(m.samples[key].sync && key <= sample && m.samples[key].pts <= m.samples[sample].pts);
        }
        if (open) CHECK(m.keyframe(m.order[30]) == 0 && m.keyframe(m.order[32]) == m.order[32]);
    }
    auto spec = camera(60, 30);
    spec.edits = {{100, -1}, {0, 1001}};
    CHECK(std::abs(Opened(spec).movie.seconds(0) - .1) < 1e-9);
    // Between two pictures, after a gap and without one.
    spec.edits = {{100, -1}, {0, 1500}};
    CHECK(std::abs(Opened(spec).movie.seconds(0) - .1) < 1e-9 && Opened(spec).movie.pictures() == 59);
    spec.edits = {{0, 1500}};
    CHECK(Opened(spec).movie.seconds(0) == 0 && std::abs(Opened(spec).movie.seconds(1) - 1001. / 30000) < 1e-12);
    // An edit that starts inside a group hides the pictures before it but still decodes them.
    spec.edits = {{1000, 6006}};
    {
        const Opened trimmed(spec);
        CHECK(trimmed.movie.seconds(0) == 0 && trimmed.movie.order[0] != 0 && trimmed.movie.keyframe(trimmed.movie.order[0]) == 0);
        CHECK(trimmed.movie.pictures() == 30);
    }
    spec.edits = {{500, 1001}, {500, 20020}};
    rejects("edited recording", [&] { Opened{spec}; });
    spec = camera(60, 30);
    for (spec.quarters = 1; spec.quarters < 4; ++spec.quarters) CHECK(Opened(spec).movie.width == 1920 && Opened(spec).movie.pictures() == 60);
    spec.quarters = 1;
    spec.mirrored = true;
    rejects("mirrored", [&] { Opened{spec}; });
    spec.quarters = 0;
    spec.mirrored = false;
    spec.second = true;
    rejects("one video track", [&] { Opened{spec}; });
    spec.second = false;
    spec.pictures[7].pts = spec.pictures[8].pts;
    rejects("share one time", [&] { Opened{spec}; });
    spec = camera(60, 30);
    const auto path = write("scarlet-shared-short.mp4", spec);
    std::filesystem::resize_file(path, std::filesystem::file_size(path) - 40);
    rejects("truncated", [&] { const LocalFile file(path); Movie{file}; });
    std::filesystem::remove(path);
    rejects("absolute", [] { LocalFile("clip.mp4"); });
}

void picking() {
    const Opened opened(camera(400, 30));
    const auto& m = opened.movie;
    const double tick = 1001. / 30000;
    for (uint32_t i = 0; i < 400; ++i) {
        CHECK(pick(m, layerAt(i * tick)) == i);
        CHECK(pick(m, layerAt(std::max(0., i * tick - .4 * tick))) == i);
        CHECK(pick(m, layerAt(i * tick, true)) == i);
        // Six decimals is what a plan can carry.
        CHECK(pick(m, layerAt(std::round(i * tick * 1e6) / 1e6, true)) == i);
    }
    CHECK(pick(m, layerAt(10 * tick + .001)) == 10 && pick(m, layerAt(10 * tick + .001, true)) == 11);
    CHECK(pick(m, layerAt(10 * tick, true, 25)) == 35);
    auto shifted = layerAt(10 * tick, true);
    shifted.sourceStart = .1;
    rejects("another time", [&] { pick(m, shifted); });
    // The last whole picture covers a clip that ends a rounding error later. A longer gap does not.
    auto trimmed = [&](double in, double out, uint32_t step) {
        auto layer = layerAt(in, true, step);
        layer.sourceIn = in;
        layer.sourceOut = out;
        return pick(m, layer);
    };
    CHECK(trimmed(10 * tick, 20 * tick, 9) == 19 && trimmed(10 * tick, 20 * tick, 10) == 19);
    CHECK(trimmed(390 * tick, 400 * tick, 10) == 399);
    rejects("inside the clip", [&] { trimmed(390 * tick, 410 * tick, 15); });
    rejects("inside the clip", [&] { trimmed(10.2 * tick, 10.8 * tick, 0); });
    rejects("requested time", [&] { pick(m, layerAt(399 * tick, true, 1)); });

    auto gap = camera(60, 1);
    for (size_t i = 30; i < 60; ++i) gap.pictures[i].pts += 3003;
    const Opened broken(gap, "scarlet-shared-gap.mp4");
    CHECK(broken.movie.pictures() == 60);
    rejects("irregular", [&] { pick(broken.movie, layerAt(20 * tick, true, 15)); });
    rejects("near the requested", [&] { pick(broken.movie, layerAt(31 * tick)); });
}

// Stands in for a GPU decoder. It returns pictures in display order and insists on getting every
// picture that another one needs. Some keep a few back, as a codec's own rules do. An eager one
// goes by the index and hands each over as soon as nothing can come before it.
struct FakeDecoder {
    struct Surface { std::shared_ptr<uint32_t> picture; };
    static inline std::atomic<int> opened{0}, restarts{0}, fed{0}, out{0};
    static inline std::atomic<bool> eager{false};
    std::map<uint32_t, Surface> waiting;
    bool empty = true, ending = false;
    uint32_t settled = 0;

    explicit FakeDecoder(const Movie&) { ++opened; }
    Surface surface(uint32_t picture) {
        ++out;
        return {std::shared_ptr<uint32_t>(new uint32_t(picture), [](uint32_t* p) { --out; delete p; })};
    }
    void feed(uint32_t picture, const Buffer& packet, Hint hint) {
        ++fed;
        require(picture >= settled && hint.settled >= settled, "a picture came after it was ruled out");
        require(hint.shown ? picture != neverShown : true, "shown, but outside the edit");
        settled = hint.settled;
        if (eager && !hint.shown) { empty = false; return; }
        require(!packet.empty(), "empty packet");
        require(!ending, "fed after the end");
        empty = false;
        waiting.emplace(picture, surface(picture));
    }
    std::optional<std::pair<uint32_t, Surface>> next() {
        if (waiting.empty() || (!ending && (eager ? waiting.begin()->first >= settled : waiting.size() <= 4))) return {};
        require(out <= 40, "a reader kept surfaces it does not need");
        auto first = *waiting.begin();
        waiting.erase(waiting.begin());
        return first;
    }
    void drain() { ending = true; }
    void restart() { if (!empty) ++restarts; waiting.clear(); empty = true; ending = false; settled = 0; }
};
struct FakePlatform {
    using Decoder = FakeDecoder;
    using Still = std::string;
    uint64_t budget = 1ull << 40;
    uint64_t memory() { return budget; }
    std::unique_ptr<FakeDecoder> decoder(const Movie& movie, size_t) { return std::make_unique<FakeDecoder>(movie); }
    std::shared_ptr<const std::string> still(const std::string& path) { return std::make_shared<std::string>(path); }
};

std::string escaped(const std::string& path) {
    std::string out;
    for (char c : path) { if (c == '\\') out += c; out += c; }
    return out;
}

void decoding(bool eager) {
    FakeDecoder::eager = eager;
    FakeDecoder::opened = FakeDecoder::restarts = 0;
    const auto path = write("scarlet-shared-library.mp4", camera(900, 60));
    const auto image = (std::filesystem::temp_directory_path() / "scarlet-shared-still.png").string();
    std::ofstream(image) << "not read";
    const double tick = 1001. / 30000;
    // One number for each layer: a picture of the recording, or -1 for the image.
    auto ask = [&](const std::vector<std::vector<int>>& frames) {
        std::string text = "{\"width\":320,\"height\":180,\"fps\":29.97,\"format\":\"bgra\",\"frames\":[";
        for (size_t i = 0; i < frames.size(); ++i) {
            text += i ? ",[" : "[";
            for (size_t k = 0; k < frames[i].size(); ++k) {
                if (k) text += ',';
                const bool still = frames[i][k] < 0;
                text += "{\"path\":\"" + escaped(still ? image : path) + "\",\"time\":" +
                        std::to_string(still ? 0 : frames[i][k] * tick) + ",\"x\":0,\"y\":0,\"w\":320,\"h\":180,\"sx\":0,\"sy\":0,\"sw\":1,\"sh\":1,\"opacity\":1,\"radius\":0}";
            }
            text += ']';
        }
        return Request(text + "]}");
    };
    FakePlatform platform;
    auto shows = [&](Library<FakePlatform>& library, const std::vector<std::vector<int>>& frames) {
        const Request request = ask(frames);
        library.plan(request);
        for (uint32_t i = 0; i < request.size(); ++i) {
            library.advance(i);
            for (size_t k = 0; k < frames[i].size(); ++k) {
                const size_t layer = request.starts[i] + k;
                if (frames[i][k] < 0) CHECK(library.still(layer) && *library.still(layer) == image);
                else CHECK(!library.still(layer) && int(*library.surface(layer).picture) == frames[i][k]);
            }
        }
    };
    auto run = [](int from, int count, int by = 1) {
        std::vector<std::vector<int>> frames;
        for (int i = 0; i < count; ++i) frames.push_back({from + i * by});
        return frames;
    };
    auto joined = [](std::vector<std::vector<int>> a, const std::vector<std::vector<int>>& b) {
        a.insert(a.end(), b.begin(), b.end());
        return a;
    };
    {
        Library<FakePlatform> library(platform);
        shows(library, run(100, 90));
        CHECK(FakeDecoder::opened == 1 && FakeDecoder::restarts == 0);
        // The next section, a hold on its first picture and a single picture all go on from there.
        shows(library, run(190, 60));
        shows(library, joined({{249}, {249}, {249}}, run(250, 5)));
        CHECK(FakeDecoder::opened == 1 && FakeDecoder::restarts == 0);
        // Two later takes start while the first still plays, and the fourth reuses its decoder.
        shows(library, joined(joined(run(255, 40), run(700, 40)), joined(run(20, 40), run(500, 40))));
        CHECK(FakeDecoder::opened == 3);
        // Faster than real time, then the very last pictures.
        shows(library, joined(run(0, 200, 4), run(880, 20)));
        shows(library, run(899, 1));
        shows(library, run(3, 1));
        // An independent picture needs no other one. Finding that out must not take any either.
        FakeDecoder::fed = 0;
        shows(library, run(480, 1));
        CHECK(!eager || FakeDecoder::fed == 1);
    }
    CHECK(FakeDecoder::out == 0);
    {
        // The same recording twice in every picture, at unrelated times, under an image.
        Library<FakePlatform> library(platform);
        std::vector<std::vector<int>> frames;
        for (int i = 0; i < 80; ++i) frames.push_back({600 + i, 40 + i / 2, -1});
        shows(library, frames);
    }
    {
        // Too little memory for a second decoder still gives the right pictures.
        FakePlatform small;
        small.budget = 1;
        FakeDecoder::opened = 0;
        Library<FakePlatform> library(small);
        shows(library, joined(joined(run(255, 40), run(700, 40)), run(20, 40)));
        CHECK(FakeDecoder::opened == 1);
        // Stopping half way must not hang.
        const Request request = ask(run(100, 60));
        library.plan(request);
        library.advance(0);
        library.surface(0);
    }
    CHECK(FakeDecoder::out == 0);
    std::filesystem::remove(path);
    std::filesystem::remove(image);
}

// ---- Graphics ----------------------------------------------------------------------------------

// Writes ProRes 4444 with content that follows from one number a slice, so a change to one number is
// a change to one slice. Zero is a clear slice.
struct Graphic {
    uint32_t width, height;
    unsigned opacity, slice, index; // Bits of opacity, slice width in doublings of 16, and quantizer.
    std::vector<uint32_t> seeds;
    uint8_t luma[64], chroma[64];

    static void number(BitWriter& w, prores::Code code, uint32_t value) {
        const uint32_t simple = uint32_t(code.last + 1) << code.rice;
        if (value < simple) {
            w.bits(0, value >> code.rice);
            w.bits(1, 1);
            w.bits(value & ((1u << code.rice) - 1), code.rice);
            return;
        }
        const uint32_t rest = value - simple + (1u << code.exp);
        unsigned more = 0;
        while (rest >> (more + 1)) ++more;
        w.bits(0, code.last + 1 + more - code.exp);
        w.bits(1, 1);
        w.bits(rest & ((1u << more) - 1), more);
    }

    // Blocks of 64 coefficients in the order they are stored.
    static std::vector<int> coefficients(std::mt19937& random, uint32_t blocks, unsigned index) {
        std::vector<int> c(blocks * 64);
        const int range = index > 100 ? 9 : 1500 / int(index);
        for (uint32_t b = 0; b < blocks; ++b) {
            c[b * 64] = random() % 4 ? int(random() % uint32_t(2 * range)) - range : 0;
            const uint32_t kind = random() % 4; // Flat, coarse, detailed, or full.
            for (uint32_t n = kind == 0 ? 0 : kind == 3 ? 64 : random() % 12; n--;) {
                const uint32_t at = 1 + random() % (kind == 1 ? 15 : 63);
                const int size = int(random() % 8 ? 1 + random() % 6 : 1 + random() % uint32_t(range));
                c[b * 64 + at] = random() % 2 ? size : -size;
            }
        }
        return c;
    }
    static Buffer plane(const std::vector<int>& c) {
        const uint32_t blocks = uint32_t(c.size() / 64);
        BitWriter w;
        number(w, prores::firstCode, c[0] < 0 ? uint32_t(-2 * c[0] - 1) : uint32_t(2 * c[0]));
        uint32_t step = 3;
        bool negative = false;
        for (uint32_t b = 1; b < blocks; ++b) {
            const int d = c[b * 64] - c[b * 64 - 64];
            const uint32_t value = d ? uint32_t(2 * std::abs(d)) - ((d < 0) != negative) : 0;
            number(w, prores::differenceCodes[std::min(step, 3u)], value);
            step = uint32_t(std::abs(d));
            negative = d < 0;
        }
        uint32_t run = 0, lastRun = 4, lastLevel = 2;
        for (uint32_t at = blocks; at < c.size(); ++at) {
            const int value = c[at % blocks * 64 + at / blocks];
            if (!value) { ++run; continue; }
            const uint32_t level = uint32_t(std::abs(value));
            number(w, prores::runCodes[prores::afterRun(lastRun)], run);
            number(w, prores::levelCodes[prores::afterLevel(lastLevel)], level - 1);
            w.bits(value < 0, 1);
            lastRun = run;
            lastLevel = level;
            run = 0;
        }
        return w.bytes;
    }
    std::vector<uint32_t> opacities(std::mt19937& random, uint32_t count, bool clear) const {
        const uint32_t most = opacity == 8 ? 255 : 65535;
        std::vector<uint32_t> a;
        while (a.size() < count) {
            const uint32_t kind = random() % 5, last = a.empty() ? most : a.back();
            const uint32_t value = clear || kind == 0 ? 0 : kind == 1 ? most : kind == 2 ? random() & most : (last + random() % 9 - 4) & most;
            for (uint32_t n = clear ? count : random() % 3 ? 1 : 1 + random() % 700; n-- && a.size() < count;) a.push_back(value);
        }
        if (!clear && random() % 2) a.back() = (a.back() + 1 + random() % 9) & most; // Nothing follows a last value that is on its own.
        return a;
    }
    Buffer opacities(const std::vector<uint32_t>& a) const {
        BitWriter w;
        const uint32_t most = opacity == 8 ? 255 : 65535, small = opacity == 8 ? 8 : 64;
        uint32_t last = most;
        for (size_t at = 0; at < a.size();) {
            const uint32_t up = (a[at] - last) & most, down = (last - a[at]) & most;
            if (up && up <= small) { w.bits(0, 1); w.bits((up - 1) * 2, opacity == 8 ? 4 : 7); }
            else if (down && down <= small) { w.bits(0, 1); w.bits((down - 1) * 2 + 1, opacity == 8 ? 4 : 7); }
            else { w.bits(1, 1); w.bits(up, opacity); }
            last = a[at++];
            if (at == a.size()) break;
            uint32_t run = 0;
            while (at + run < a.size() && run < 2047 && a[at + run] == last) ++run;
            w.bits(!run, 1);
            if (!run) continue;
            if (run < 16) w.bits(run, 4);
            else { w.bits(0, 4); w.bits(run, 11); }
            at += run;
        }
        return w.bytes;
    }

    // Each slice's place and content, and what it should look like.
    template <class Use> void each(const Use& use) const {
        size_t i = 0;
        for (uint32_t y = 0; y < (height + 15) / 16; ++y)
            for (uint32_t x = 0, size = 1u << slice, across = (width + 15) / 16; x < across; x += size) {
                while (size > across - x) size /= 2;
                std::mt19937 random(seeds[i]);
                std::array<std::vector<int>, 3> planes;
                for (auto& p : planes) p = coefficients(random, size * 4, index);
                use(i, x * 16, y * 16, size, planes, opacity ? opacities(random, size * 256, !seeds[i]) : std::vector<uint32_t>());
                ++i;
            }
    }
    size_t count() const {
        size_t n = 0;
        for (uint32_t left = (width + 15) / 16, size = 1u << slice; left; left -= size, ++n) while (size > left) size /= 2;
        return n * ((height + 15) / 16);
    }

    Buffer packet() const {
        Bytes sizes, body;
        each([&](size_t, uint32_t, uint32_t, uint32_t, const auto& planes, const auto& a) {
            const Buffer y = plane(planes[0]), cb = plane(planes[1]), cr = plane(planes[2]);
            Bytes one;
            one.u8((opacity ? 8 : 6) << 3).u8(index).u16(unsigned(y.size())).u16(unsigned(cb.size()));
            if (opacity) one.u16(unsigned(cr.size()));
            one.add(y).add(cb).add(cr);
            if (opacity) one.add(opacities(a));
            sizes.u16(unsigned(one.data.size()));
            body.add(one);
        });
        Bytes frame;
        frame.u32(fourcc("icpf")).u16(148).u16(1).u32(0).u16(width).u16(height).u8(0xc2).u8(0).u8(1).u8(1).u8(1).u8(opacity / 8).u8(0).u8(3);
        for (const uint8_t w : luma) frame.u8(w);
        for (const uint8_t w : chroma) frame.u8(w);
        frame.u8(8 << 3).u32(uint32_t(8 + sizes.data.size() + body.data.size())).u16(unsigned(count() & 65535)).u8(slice << 4).add(sizes).add(body);
        return Bytes().u32(uint32_t(frame.data.size() + 4)).add(frame).data;
    }

    // The same by the textbook: every sample is the sum of 64 waves.
    std::vector<uint8_t> picture() const {
        std::vector<uint8_t> out(size_t(width) * height * 4);
        double wave[8][8];
        for (int x = 0; x < 8; ++x) for (int k = 0; k < 8; ++k)
            wave[x][k] = std::cos((2 * x + 1) * k * 3.14159265358979323846 / 16) * (k ? .5 : std::sqrt(.125));
        const int level = int(index > 128 ? 128 + (index - 128) * 4 : index);
        each([&](size_t, uint32_t left, uint32_t top, uint32_t size, const auto& planes, const auto& a) {
            for (int c = 0; c < 4; ++c) for (uint32_t b = 0; b < size * 4; ++b) {
                const uint32_t right = c ? b >> 1 & 1 : b & 1, below = c ? b & 1 : b >> 1 & 1;
                for (uint32_t y = 0; y < 8; ++y) for (uint32_t x = 0; x < 8; ++x) {
                    const uint32_t px = left + b / 4 * 16 + right * 8 + x, py = top + below * 8 + y;
                    if (px >= width || py >= height) continue;
                    const double seen = opacity ? double(a[(py - top) * size * 16 + px - left]) / (opacity == 8 ? 255 : 65535) : 1;
                    double value = 255;
                    if (c < 3) {
                        value = 0;
                        for (int k = 0; k < 64; ++k) if (const int v = planes[size_t(c)][b * 64 + size_t(k)]) {
                            const int at = prores::scan[k];
                            value += double(v) * level * (c ? chroma : luma)[at] * wave[y][at / 8] * wave[x][at % 8];
                        }
                        value = std::clamp(128 + value / 16, 0., 255.);
                    }
                    out[(size_t(py) * width + px) * 4 + size_t(c)] = uint8_t(std::lround(value * seen));
                }
            }
        });
        return out;
    }
};

void graphics() {
    Crew alone(1), crew(4);
    {
        // The writer above shares these with the decoder, so hold them against the standard's.
        std::string tables;
        auto list = [&](const auto& codes) { for (const prores::Code& c : codes) for (const unsigned n : {c.last, c.rice, c.exp}) tables += char('0' + n); };
        list(std::array{prores::firstCode});
        list(prores::differenceCodes);
        list(prores::runCodes);
        list(prores::levelCodes);
        for (uint32_t run = 0; run < 17; ++run) tables += char('0' + prores::afterRun(run));
        for (uint32_t level = 1; level < 11; ++level) tables += char('0' + prores::afterLevel(level));
        CHECK(tables == "056" "001012123034" "201101001112012023" "202101201001012023" "00112333344444455" "0123444455");
        // Then two pictures from another encoder.
        uint8_t out[16 * 16 * 4];
        ProRes decoder(16, 16, alone);
        auto read = [&](const std::string& text) {
            Buffer packet;
            for (size_t i = 0; i < text.size(); i += 2) packet.push_back(uint8_t(std::stoul(text.substr(i, 2), nullptr, 16)));
            CHECK(decoder.read(packet));
            decoder.write(out, 64);
        };
        // Noise. These are another decoder's results.
        read(
            "0000015f696370660094000061706c3000100010c000020202410003040404040404040404040404040404040404040404040404040404"
            "04040404050404040404040505040404040405050604040404050506070404040405060707040404040404040404040404040404040404"
            "0404040404040404040404040405040404040404050504040404040505060404040405050607040404040506070740000000c300013000"
            "b9400600350027002d1cd06b05506a6024e25c26e25c678cf19e338c5f42fa2ca2c8104636db4099e930e66021b70109b058116461268c"
            "fd69fac02bb3fc942141a90ab818627c4789f369b4da6c32552821ec2a907a8aa80988ad45d98dd05867255147002a87204546f86a4512"
            "2244964b25928f6739ff02645207ccff0274a0a65f4ae8864a0bd8e031c6dcf80b885f000042d0042d0042d0042d0042d0042d0042d004"
            "2d0042d0042d0042d0042d0042d0042d0042d0042d");
        double sums[4]{};
        for (int i = 0; i < 1024; ++i) sums[i % 4] += out[i];
        const double all[]{29201.9, 30893.7, 30614.5, 57120};
        for (int c = 0; c < 4; ++c) CHECK(std::abs(sums[c] - all[c]) < 40);
        const double some[][4]{{5, 67.06, 134.81, 133.75}, {42, 116.88, 154.31, 129.63}, {79, 137.06, 157.44, 97}, {116, 97.75, 120.63, 143.81},
                               {153, 142.13, 137.13, 143.63}, {190, 166.5, 147.88, 154.94}, {227, 167.38, 108.81, 157.81}};
        for (const auto& [at, y, cb, cr] : some) {
            const auto* p = out + int(at) * 4;
            CHECK(std::abs(p[0] - y) < 1 && std::abs(p[1] - cb) < 1 && std::abs(p[2] - cr) < 1 && p[3] == 255);
        }
        // Every value of this one is a formula, and hardly anything was lost.
        read(
            "00000160696370660094000061706c3000100010c000020202420003040404040404040404040404040404040404040404040404040404"
            "04040404050404040404040505040404040405050604040404050506070404040405060707040404040404040404040404040404040404"
            "0404040404040404040404040405040404040404050504040404040505060404040405050607040404040506070740000000c400013000"
            "ba40010037003a00350351c02820058700a07802d7816fc0b7e05bf053e0a7c14f829e1c538538a714c1e530a6532902eec76edd07ec39"
            "cc0563c6db6817b3fc3fc0281c0120700a07802458126c0936049b02de816f40b7a05bc1c4384388710c1e29414a2945202ecc66cd907d"
            "c77602b0a472e5c02f51550004c0010200281c0407806ca0dd41ba837504a6094c12982521cd2349a4d01e4b0964b2502ea42121200f92"
            "d80562613264817e7f8000003fcb12802fda768017c0");
        for (int y = 0; y < 16; ++y) for (int x = 0; x < 16; ++x) {
            const double seen = y < 4 ? 0 : y < 10 ? 600 / 1023. : 1;
            const double want[]{(200 + 20 * x + 9 * y) / 4. * seen, (512 + 16 * x - 20 * y) / 4. * seen, (600 - 12 * x + 8 * y) / 4. * seen, 255 * seen};
            for (int c = 0; c < 4; ++c) CHECK(std::abs(out[(y * 16 + x) * 4 + c] - want[c]) <= 1);
        }
    }
    std::mt19937 random(7);
    auto alike = [](const std::vector<uint8_t>& a, const std::vector<uint8_t>& b) {
        return std::equal(a.begin(), a.end(), b.begin(), b.end(), [](int x, int y) { return std::abs(x - y) <= 1; });
    };
    for (const auto& [width, height] : {std::pair(334u, 50u), std::pair(16u, 16u), std::pair(129u, 17u), std::pair(1000u, 200u)})
        for (const unsigned opacity : {0u, 8u, 16u}) for (const unsigned slice : {0u, 3u}) for (const unsigned index : {1u, 13u, 200u}) {
            Graphic g{width, height, opacity, slice, index, {}, {}, {}};
            for (auto& w : g.luma) w = uint8_t(2 + random() % 8);
            for (auto& w : g.chroma) w = uint8_t(2 + random() % 8);
            for (size_t i = 0; i < g.count(); ++i) g.seeds.push_back(random() % 3);
            ProRes decoder(width, height, slice ? alone : crew);
            std::vector<uint8_t> out(size_t(width) * height * 4);
            Buffer packet = g.packet();
            CHECK(decoder.read(packet));
            CHECK(decoder.changed().size() == 1 && decoder.changed()[0].width == width && decoder.changed()[0].height == height);
            decoder.write(out.data(), size_t(width) * 4);
            CHECK(alike(out, g.picture()));
            packet = g.packet();
            CHECK(!decoder.read(packet) && decoder.changed().empty());

            // Change a few slices. Only those may be written, and exactly those are reported.
            auto expected = std::vector<uint8_t>(out.size(), 99);
            std::vector<uint32_t> before = g.seeds;
            for (size_t n = 1 + random() % 5; n--;) g.seeds[random() % g.seeds.size()] = 3 + random() % 100;
            const auto after = g.picture();
            uint32_t left = width, top = height, right = 0, bottom = 0;
            size_t area = 0;
            g.each([&](size_t i, uint32_t x, uint32_t y, uint32_t size, const auto&, const auto& a) {
                const uint32_t w = std::min(size * 16, width - x), h = std::min(16u, height - y);
                if (g.seeds[i] != before[i]) {
                    area += size_t(w) * h;
                    for (uint32_t row = y; row < y + h; ++row)
                        std::copy_n(after.begin() + ptrdiff_t((size_t(row) * width + x) * 4), w * 4, expected.begin() + ptrdiff_t((size_t(row) * width + x) * 4));
                }
                if (opacity && std::all_of(a.begin(), a.end(), [](uint32_t v) { return !v; })) return;
                left = std::min(left, x); right = std::max(right, x + w);
                top = std::min(top, y); bottom = std::max(bottom, y + h);
            });
            packet = g.packet();
            CHECK(decoder.read(packet));
            std::fill(out.begin(), out.end(), uint8_t(99));
            decoder.write(out.data(), size_t(width) * 4);
            CHECK(alike(out, expected));
            size_t listed = 0;
            for (const auto& a : decoder.changed()) {
                listed += size_t(a.width) * a.height;
                for (uint32_t y = a.y; y < a.y + a.height; ++y) for (uint32_t x = a.x; x < a.x + a.width; ++x)
                    for (int c = 0; c < 4; ++c) { auto& byte = expected[(size_t(y) * width + x) * 4 + size_t(c)]; byte = 99; }
            }
            CHECK(listed == area && std::all_of(expected.begin(), expected.end(), [](uint8_t v) { return v == 99; }));
            const auto seen = decoder.visible();
            CHECK(right ? seen.x == left && seen.y == top && seen.x + seen.width == right && seen.y + seen.height == bottom : !seen.width);

            // Damage must be reported or drawn, never worse. The next good picture is right again.
            for (int n = width > 500 ? 4 : 0; n < 4; ++n) {
                for (auto& seed : g.seeds) seed = 200 + random() % 1000;
                Buffer damaged = g.packet();
                std::fill(out.begin(), out.end(), uint8_t(99));
                if (n % 4 == 0) damaged.resize(random() % damaged.size());
                else for (int k = 0; k < 3; ++k) damaged[(n % 4 == 1 ? 0 : 164) + random() % (damaged.size() - 164)] = uint8_t(random());
                try { if (decoder.read(damaged)) decoder.write(out.data(), size_t(width) * 4); } catch (const std::runtime_error&) {}
                packet = g.packet();
                if (decoder.read(packet)) decoder.write(out.data(), size_t(width) * 4);
                CHECK(alike(out, g.picture()));
            }
        }
}
} // namespace

int main(int argc, char** argv) {
    try {
        // Print a recording's picture times, to compare with another reader.
        if (argc == 3 && std::string(argv[1]) == "--times") {
            const LocalFile file(argv[2]);
            const Movie m(file);
            std::printf("%u %u %u %u %.9f\n", m.width, m.height, m.codedWidth, m.codedHeight, m.rate);
            for (uint32_t i = 0; i < m.pictures(); ++i)
                std::printf("%.6f %d %u\n", m.seconds(i), int(m.samples[m.order[i]].sync), m.samples[m.order[i]].size);
            return 0;
        }
        requests();
        turns();
        indexes();
        picking();
        decoding(false);
        decoding(true);
        graphics();
        std::printf("Shared request, movie, picture and graphic checks passed (%d)\n", checks);
    } catch (const std::exception& error) {
        std::fprintf(stderr, "%s\n", error.what());
        return 1;
    }
}
