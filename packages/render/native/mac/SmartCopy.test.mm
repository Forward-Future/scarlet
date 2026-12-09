// Run with node packages/render/native/mac/test-smart-copy.mjs.
// Synthetic headers and a stub CABAC payload. No movies, decoder or GPU are needed.
#import <AVFoundation/AVFoundation.h>
#include <sys/stat.h>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include "SmartCopy.h"

using namespace SmartCopy;

// Synthetic High 5.1, 3840x2160, 4-bit frame_num and POC. The source is
// BT.709 with one reference. The encoder leaves primaries and transfer
// unspecified and can retain four references.
static const Bytes source = {0x67, 0x64, 0, 0x33, 0xac, 0xe8, 3, 0xc0, 4, 0x3e, 0x9a, 0x80, 0x80, 0x80, 0x81};
static const Bytes encoder = {0x67, 0x64, 0, 0x33, 0xac, 0xe5, 0, 0xf0, 1, 0x0f, 0xa6, 0xa0, 0x40, 0x40, 0x20, 0x40};
static const Bytes pps = {0x68, 0xee, 0x3c, 0x80};
// Prefixes through dec_ref_pic_marking, then a zero QP delta and enabled
// deblocking with zero offsets. P pictures also have cabac_init_idc = 0.
static const std::string iPrefix = "10111" "0000" "1" "0000" "00";
static const std::string pPrefix = "111" "0001" "0001" "000";

static Bytes slice(uint8_t nal, std::string bits) {
    while (bits.size() % 8) bits += '1';
    Bytes bytes{nal};
    for (size_t i = 0; i < bits.size(); i += 8)
        bytes.push_back(static_cast<uint8_t>(std::stoi(bits.substr(i, 8), nullptr, 2)));
    bytes.insert(bytes.end(), {0x42, 0x40, 0x80});
    return bytes;
}

static const Bytes idr = slice(0x65, iPrefix + "1111");
static const Bytes p1 = slice(0x41, pPrefix + "11111");
static const Bytes p2 = slice(0x41, "111" "0010" "0010" "000" "11111");

static void expect(bool ok, const char *name) {
    if (!ok) {
        std::fprintf(stderr, "SmartCopy failed: %s\n", name);
        std::exit(1);
    }
}

template <typename Test> static void expectSkip(const char *name, Test parse) {
    try {
        parse();
    } catch (Skip) {
        return;
    }
    expect(false, name);
}

static Config parse(const Bytes &s, const Bytes &p = pps) {
    Config config{};
    config.parse(s.data(), s.size(), p.data(), p.size());
    return config;
}

static Bytes avcc(std::initializer_list<Bytes> units) {
    Bytes packet;
    for (const auto &unit : units) {
        // Each of these tiny test units fits in the low byte of the big-endian length.
        packet.insert(packet.end(), {0, 0, 0, static_cast<uint8_t>(unit.size())});
        packet.insert(packet.end(), unit.begin(), unit.end());
    }
    return packet;
}

static void headers() {
    const Config src = parse(source), dst = parse(encoder);
    expect(src.width == 3840 && src.height == 2160 && src.frameBits == 4 && src.pocBits == 4, "SPS fields");
    expect(src.initialQP == 26 && src.deblocking, "PPS slice defaults");
    expect(src.accepts(src) && dst.accepts(src), "compatible source");
    expect(!dst.accepts(dst), "source with multiple references");
    expect(!src.accepts(parse({0x67, 0x64, 0, 0x33, 0xac, 0xe8, 3, 0xc0, 4, 0x3e, 0x9a, 0x81, 1, 0, 0x81})),
           "unspecified source cannot claim BT.709");
    expect(!dst.accepts(parse(source, {0x68, 0xee, 0x38, 0x80})), "different PPS deblocking flag");
    Config other = src;
    ++other.frameBits;
    expect(!dst.accepts(other), "different frame number width");
    other = src;
    ++other.pocBits;
    expect(!dst.accepts(other), "different POC width");
    expectSkip("truncated SPS", [] { parse(Bytes(source.begin(), source.end() - 1)); });
    expectSkip("truncated PPS", [] { parse(source, {0x68, 0xee}); });
    expectSkip("wrong profile", [] {
        Bytes s = source;
        s[1] = 77;
        parse(s);
    });
    const uint8_t escaped[] = {0x41, 0, 0, 3, 2};
    Bits valid(escaped, sizeof(escaped));
    expect(valid.read(24) == 2, "emulation prevention byte removed");
    expectSkip("truncated escape", [&] { Bits malformed(escaped, sizeof(escaped) - 1); });
    expectSkip("invalid escape", [] {
        const uint8_t bad[] = {0x41, 0, 0, 3, 4};
        Bits malformed(bad, sizeof(bad));
    });
}

static void samples() {
    Run run{};
    run.src = parse(source);
    run.sps = source;
    const auto sync = avcc({source, pps, idr});
    expectSkip("IDR prefix only", [&] { run.sample(avcc({source, pps, {0x65, 0xb8, 0x40, 0x80}}), true); });
    expectSkip("IDR header without data", [&] {
        run.sample(avcc({source, pps, Bytes(idr.begin(), idr.end() - 3)}), true);
    });
    expectSkip("missing PPS", [&] { run.sample(avcc({source, idr}), true); });
    expectSkip("changed SPS", [&] { run.sample(avcc({encoder, pps, idr}), true); });
    expectSkip("reordered parameter sets", [&] { run.sample(avcc({pps, source, idr}), true); });
    expectSkip("recovery SEI", [&] { run.sample(avcc({source, pps, {6, 6, 1, 0x80, 0x80}, idr}), true); });
    Bytes flagged = idr;
    flagged[2] |= 2;
    expectSkip("discard earlier output", [&] { run.sample(avcc({source, pps, flagged}), true); });
    flagged[2] ^= 3;
    expectSkip("long-term IDR", [&] { run.sample(avcc({source, pps, flagged}), true); });
    expectSkip("truncated length", [&] { run.sample({0, 0, 0}, true); });
    expectSkip("oversized length", [&] { run.sample({0xff, 0xff, 0xff, 0xff, 0x65}, true); });
    expectSkip("empty NAL", [&] { run.sample({0, 0, 0, 0, 0x65}, true); });

    Bytes userData{6, 5, 16};
    userData.insert(userData.end(), 16, 0x11);
    userData.push_back(0x80);
    run.sample(avcc({source, pps, userData, idr}), true);
    expect(run.frames.size() == 1 && run.frames[0].sync &&
               run.frames[0].vcl == Bytes({0, 0, 0, 1, 0x65, 0xb8, 0x40, 0xff, 0x42, 0x40, 0x80}),
           "only Annex B IDR retained");

    // A late failure must reject the candidate before publishing a partial sample.
    auto reject = [&](const char *name, const Bytes &data) {
        Run candidate = run;
        expectSkip(name, [&] { candidate.sample(data, false); });
        expect(candidate.frames.size() == 1, "rejected sample was appended");
    };
    reject("missing slice", {});
    reject("partial slice header", avcc({{0x41, 0xe2}}));
    reject("P prefix only", avcc({{0x41, 0xe2, 0x22}}));
    reject("P header without data", avcc({Bytes(p1.begin(), p1.end() - 3)}));
    reject("short CABAC initialization", avcc({Bytes(p1.begin(), p1.end() - 2)}));
    Bytes bad = p1;
    bad[bad.size() - 4] &= 0xfe;
    reject("zero CABAC alignment bit", avcc({bad}));
    bad = p1;
    bad[bad.size() - 3] = 0xff;
    reject("reserved CABAC initial offset", avcc({bad}));
    reject("invalid CABAC mode", avcc({slice(0x41, pPrefix + "00100" "1111")}));
    reject("QP above 51", avcc({slice(0x41, pPrefix + "1" "00000110100" "111")}));
    reject("QP below 0", avcc({slice(0x41, pPrefix + "1" "00000110111" "111")}));
    reject("invalid deblocking mode", avcc({slice(0x41, pPrefix + "11" "00100" "11")}));
    reject("alpha above 6", avcc({slice(0x41, pPrefix + "111" "0001110" "1")}));
    reject("beta below -6", avcc({slice(0x41, pPrefix + "1111" "0001111")}));
    reject("sync flag mismatch", avcc({idr}));
    reject("non-reference P", avcc({slice(0x01, pPrefix + "11111")}));
    reject("skipped frame number", avcc({p2}));
    reject("wrong POC", avcc({slice(0x41, "111" "0001" "0010" "000" "11111")}));
    reject("second active reference", avcc({slice(0x41, "111" "0001" "0001" "101000" "11111")}));
    reject("reference list modification", avcc({slice(0x41, "111" "0001" "0001" "010" "11111")}));
    reject("adaptive reference marking", avcc({slice(0x41, "111" "0001" "0001" "001" "11111")}));
    reject("second slice", avcc({p1, p2}));

    // Exercise each optional header shape, including a header that ends
    // exactly on a byte boundary with no alignment bits or filter fields.
    Run noFilter{};
    noFilter.sps = source;
    noFilter.src = parse(source, {0x68, 0xee, 0x38, 0x80});
    noFilter.sample(avcc({source, noFilter.src.pps, slice(0x65, iPrefix + "1")}), true);
    noFilter.sample(avcc({slice(0x41, pPrefix + "11")}), false);
    Run higherQP{};
    higherQP.sps = source;
    higherQP.src = parse(source, {0x68, 0xee, 0x17, 0x20});
    expect(higherQP.src.initialQP == 27 && higherQP.src.deblocking, "nonzero PPS QP delta");
    higherQP.sample(avcc({source, higherQP.src.pps, idr}), true);
    expectSkip("slice delta added to PPS QP", [&] {
        higherQP.sample(avcc({slice(0x41, pPrefix + "1" "00000110010" "111")}), false); // 27 + 25
    });
    Run disabled = run;
    disabled.sample(avcc({slice(0x41, pPrefix + "010" "011" "010")}), false); // init 1, QP -1, no offsets
    Run offsets = run;
    offsets.sample(avcc({slice(0x41, pPrefix + "011" "00000110101" "011" "0001100" "0001101")}), false);
    expect(!noFilter.src.deblocking && noFilter.frames.size() == 2 && disabled.frames.size() == 2 &&
               offsets.frames.size() == 2, "valid deblocking modes and signed offsets");

    run.sample(avcc({p1}), false);
    run.sample(avcc({p2}), false);
    run.sample(sync, true);
    // Explicit single-reference override.
    run.sample(avcc({slice(0x41, "111" "0001" "0001" "1100" "11111")}), false);
    expect(run.frames.size() == 5 && run.frames[3].sync && !run.frames[4].sync &&
               run.frames[1].vcl == Bytes({0, 0, 0, 1, 0x41, 0xe2, 0x23, 0xff, 0x42, 0x40, 0x80}),
           "ordered P slices and IDR reset");

    run.first = 11;
    const Bytes prior = run.frames[3].vcl, tail = run.frames[4].vcl;
    expect(run.advanceToNextSync() && run.first == 14 && run.frames.size() == 2 &&
               run.frames.front().sync && run.frames.front().vcl == prior && run.frames.back().vcl == tail,
           "retry from the next verified IDR, retaining the original end");
    expect(!run.advanceToNextSync(), "no valid restart remains");
    run.sample(sync, true);
    expect(!run.advanceToNextSync(), "do not copy an isolated final IDR");
    run.sample(avcc({p1}), false);
    expect(run.advanceToNextSync() && run.first == 16 && run.frames.size() == 2, "repeated blocked starts");
}

int main() {
    try {
        headers();
        samples();
    } catch (Skip) {
        expect(false, "unexpected fallback for compatible data");
    }
    std::puts("SmartCopy synthetic header and slice tests passed");
}
