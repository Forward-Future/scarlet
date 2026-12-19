// node test-drawing.mjs [engine]. Blend modes, color tables, recordings on their side, blurs, fades, soft edges and borders must
// show what FFmpeg shows, in each kind of output. ../shared has more tests for tables, turns and blurs, for all engines.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const scratch = mkdtempSync(join(tmpdir(), "scarlet-drawing-"));
try {
  const worker = process.argv[2] ?? join(scratch, "scarlet-frames");
  if (!process.argv[2]) execFileSync(process.execPath, [fileURLToPath(new URL("./build.mjs", import.meta.url)), worker], { stdio: "inherit" });
  const W = 320, H = 180;
  const ff = (args, input) => execFileSync(process.env.SCARLET_FFMPEG ?? "ffmpeg", ["-v", "error", ...args], { input, maxBuffer: 1 << 26 });
  // Smooth colors: a picture keeps half as much color detail as light, and each side fills that in its own way.
  const below = join(scratch, "below.mp4"), over = join(scratch, "over.mp4"), title = join(scratch, "title.png");
  const movie = ["-frames:v", "4", "-c:v", "libx264", "-crf", "2", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"];
  const picture = (r, g, b, codes = "out_color_matrix=bt709:out_range=tv") => ["-f", "lavfi", "-i", `nullsrc=s=${W}x${H}:r=30,format=gbrp,geq=r='${r}':g='${g}':b='${b}',scale=${codes}`];
  ff([...picture("X*255/W", "Y*255/H", "128+90*sin(X/40)"), ...movie, below]);
  ff([...picture("230-Y", "60+X/2", "255*Y/H"), ...movie, over]);
  ff(["-f", "lavfi", "-i", `nullsrc=s=160x90,format=rgba,geq=r='255-X':g='90+Y':b='40+X':a='255*clip(min(min(X,159-X),min(Y,89-Y))/20,0,1)'`, "-frames:v", "1", title]);

  const layer = (path, more) => ({ path, time: 0, x: 0, y: 0, w: W, h: H, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false, ...more });
  const run = request => spawnSync(worker, [], { input: JSON.stringify({ width: W, height: H, fps: 30, format: "bgra", ...request }) + "\n", maxBuffer: 1 << 26 }).stdout;
  const outputs = {
    rgb: (layers, size) => run({ frames: [layers], ...size }).subarray(4),
    raw: (layers, size) => run({ packing: "nv12", frames: [layers], ...size }).subarray(4),
    preview: (layers, size) => packets(layers, {}, size),
    export: (layers, size) => packets(layers, { planar: true }, size),
  };
  /** The encoder's packets, decoded. */
  const packets = (layers, avc, size) => {
    const sent = run({ packing: "nv12", frames: [layers], avc: { scale: 15360, ticks: 512, interval: 15, quality: 1, ...avc }, ...size });
    return sent.length > 8 ? ff(["-f", "h264", "-i", "-", "-pix_fmt", "nv12", "-f", "rawvideo", "-"], sent.subarray(4, 4 + sent.readUInt32LE())) : sent;
  };
  /** How far two pictures are apart. */
  const check = (what, actual, expected, limit) => {
    assert.equal(actual.length, expected.length, `${what} was refused`);
    let sum = 0, most = 0;
    for (let i = 0; i < expected.length; i++) {
      const off = Math.abs(expected[i] - actual[i]);
      sum += off;
      most = Math.max(most, off);
    }
    if (process.env.SHOW) console.log(what.padEnd(28), "mean", (sum / expected.length).toFixed(2), "most", most);
    assert(sum / expected.length < limit[0] && most <= limit[1], `${what}: off by ${(sum / expected.length).toFixed(2)} on average, at most ${most}`);
  };
  const modes = { screen: "screen", multiply: "multiply", overlay: "overlay", add: "addition" };
  const tops = {
    recording: { layer: layer(over, { opacity: .8 }), input: ["-i", over], place: "format=yuva420p,colorchannelmixer=aa=0.8", at: [0, 0] },
    title: { layer: layer(title, { x: 80, y: 44, w: 160, h: 90 }), input: ["-i", title], place: "format=rgba", at: [80, 44] },
  };
  /** As graph.ts writes it. */
  const reference = (mode, { input, place, at: [x, y] }, format) => ff(["-i", below, ...input, "-filter_complex",
    `[0:v]format=yuv420p[stack];[1:v]${place}[top];color=c=black@0:s=${W}x${H}:r=30:d=1,format=rgba[bt];[bt][top]overlay=x=${x}:y=${y}:eof_action=pass:format=auto,split=2[blr][bla];` +
    `[blr]format=gbrp[blc];[bla]alphaextract[blm];[stack]split=2[bo][bc0];[bc0]format=gbrp[bc];[bc][blc]blend=all_mode=${modes[mode]},format=yuva420p[bm];[bm][blm]alphamerge[bma];` +
    `[bo][bma]overlay=0:0:eof_action=pass,format=${format}`, "-frames:v", "1", "-f", "rawvideo", "-"]);
  for (const mode of Object.keys(modes)) for (const [name, top] of Object.entries(tops)) {
    for (const [kind, draw] of Object.entries(outputs)) {
      // FFmpeg's canvas keeps half the color detail, so its RGB picture was rounded once more.
      const rgb = kind === "rgb";
      check(`${kind} ${mode} ${name}`, draw([layer(below), { ...top.layer, blend: mode }]), reference(mode, top, rgb ? "bgra" : "nv12"), rgb ? [1.2, 8] : [.8, 4]);
    }
  }
  // A single layer blends with the black canvas, and its samples can no longer pass untouched.
  const alone = blend => outputs.export([layer(over, { ...(blend && { blend }) })]).subarray(0, W * H);
  assert(alone("multiply").every(y => Math.abs(y - 16) <= 1), "A lone layer was not blended with the canvas");
  assert(alone("normal").equals(alone()));
  assert.equal(run({ frames: [[layer(below), layer(over, { blend: "dodge" })]] }).readUInt32LE(), 0, "An unknown mode was not refused");
  assert.equal(run({ packing: "p010", hevc: { scale: 15360, ticks: 512, transfer: "hlg", bitrate: 1e6, interval: 30 }, frames: [[layer(over, { blend: "screen" })]] }).readUInt32LE(), 0,
    "HDR blends are left to FFmpeg");

  /** The canvas for a recording on its side, and where it lies there before its turn. */
  const upright = degrees => degrees % 180 ? { width: H, height: W } : { width: W, height: H };
  const lying = (path, degrees, more) => layer(path, { x: (upright(degrees).width - W) / 2, y: (upright(degrees).height - H) / 2, rotation: degrees, ...more });

  // A table of the eight corners of RGB changes no color. So whatever codes a recording holds, the picture is what
  // FFmpeg's conversion to ordinary ones gives.
  const deep = ["-c:v", "libx265", "-x265-params", "log-level=none", "-tag:v", "hvc1"], plain = ["-c:v", "libx264"];
  const tags = (matrix, primaries, transfer) => ["-colorspace", matrix, "-color_primaries", primaries, "-color_trc", transfer];
  for (const [name, more, codes, [kr, kb, offset, scale, chroma], encoder] of [
    ["ten bits", { tenBit: true }, "color_matrix=bt2020nc:X_range=tv", [.2627, .0593, 16 / 255, 255 / 219, 255 / 224], [...deep, ...tags("bt2020nc", "bt2020", "arib-std-b67")]],
    ["full range", {}, "color_matrix=bt709:X_range=pc", [.2126, .0722, 0, 1, 1], [...plain, ...tags("bt709", "bt709", "bt709")]],
    ["full range without a note", {}, "color_matrix=bt709:X_range=pc", [.2126, .0722, 0, 1, 1], plain],
    ["full range in ten bits", { tenBit: true }, "color_matrix=bt709:X_range=pc", [.2126, .0722, 0, 1020 / 1023, 1020 / 1023], [...deep, ...tags("bt709", "bt709", "bt709")]],
  ]) {
    const file = join(scratch, `${name}.mp4`), look = join(scratch, `${name}.look`), kg = 1 - kr - kb;
    const named = side => `${side}_${codes.replace("X_", side + "_")}`;
    ff([...picture("X*255/W", "Y*255/H", "128+90*sin(X/40)", `${named("out")},format=yuv420p${more.tenBit ? "10le" : ""}`), "-frames:v", "4", "-crf", "2", ...encoder, "-color_range", codes.slice(-2), file]);
    const table = Buffer.alloc(128);
    table.writeUInt32LE(0x6b6f6f6c, 0);
    table.writeUInt32LE(2, 4);
    [0, 1, offset, scale, chroma, 2 * (1 - kr), 2 * (1 - kb) * kb / kg, 2 * (1 - kr) * kr / kg, 2 * (1 - kb)].forEach((n, i) => table.writeFloatLE(n, 8 + 4 * i));
    for (let i = 0; i < 8; i++) {
      const r = i & 1, g = i >> 1 & 1, b = i >> 2, y = .2126 * r + .7152 * g + .0722 * b;
      [16 + 219 * y, 128 + 224 * (b - y) / 1.8556, 128 + 224 * (r - y) / 1.5748, 255].forEach((code, n) => table.writeUInt16LE(Math.round(code * 257), 64 + 8 * i + 2 * n));
    }
    writeFileSync(look, table);
    for (const [kind, draw] of Object.entries(outputs)) {
      const rgb = kind === "rgb", to = rgb ? "format=bgra" : "format=nv12";
      check(`${kind} ${name}`, draw([layer(file, { ...more, look })]),
        ff(["-i", file, "-vf", `scale=${named("in")}:${rgb ? "" : "out_color_matrix=bt709:out_range=tv:"}flags=accurate_rnd+full_chroma_int+full_chroma_inp,${to}`, "-frames:v", "1", "-f", "rawvideo", "-"]), rgb ? [1.2, 8] : [.8, 4]);
    }
    check(`raw ${name}, turned`, outputs.raw([lying(file, 90, { ...more, look })], upright(90)),
      ff(["-i", file, "-vf", `transpose=clock,scale=${named("in")}:out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int+full_chroma_inp,format=nv12`, "-frames:v", "1", "-f", "rawvideo", "-"]), [.8, 4]);
    check(`raw ${name}, blurred`, outputs.raw([layer(file, { ...more, look, blur: [[0, 0, W, H, 8, 8, 2, 2, 1, 0, 0]] })]),
      ff(["-i", file, "-vf", `gblur=sigma=8:steps=2,scale=${named("in")}:out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int+full_chroma_inp,format=nv12`, "-frames:v", "1", "-f", "rawvideo", "-"]), [.8, 4]);
    if (more.tenBit) assert.equal(outputs.raw([layer(file, more)]).length, 0, "Ten bits without a table were not refused");
  }

  // A phone held upright records on its side, and notes how to turn that. The plan sends the turn, the engine must take
  // the pictures as they are stored. A lone recording reaches the encoder without a canvas, also turned or mirrored.
  const shows = (what, layers, degrees, path, filter = "null") => {
    for (const [kind, draw] of Object.entries(outputs)) {
      const to = kind === "rgb" ? "scale=flags=accurate_rnd+full_chroma_int+full_chroma_inp,format=bgra" : "format=nv12";
      const actual = draw(layers, upright(degrees)), expected = ff(["-i", path, "-vf", `${filter},${to}`, "-frames:v", "1", "-f", "rawvideo", "-"]);
      if (kind === "raw") assert(actual.equals(expected), `${what} lost samples`);
      else check(`${kind} ${what}`, actual, expected, kind === "rgb" ? [1.2, 8] : [.8, 4]);
    }
  };
  for (const degrees of [90, 180, 270]) {
    const phone = join(scratch, `phone${degrees}.mp4`);
    ff(["-display_rotation", String(360 - degrees), "-i", over, "-c", "copy", phone]); // FFmpeg counts the other way round.
    shows(`turned ${degrees}`, [lying(phone, degrees)], degrees, phone);
    shows(`turned ${degrees} and mirrored`, [lying(phone, degrees, { flipX: true })], degrees, phone, degrees % 180 ? "vflip" : "hflip");
    assert.equal(outputs.raw([layer(phone)]).length, 0, "A recording on its side was shown without its turn");
  }
  shows("mirrored", [layer(over, { flipX: true })], 0, over, "hflip");
  const mirrored = join(scratch, "mirrored.mp4");
  ff(["-display_hflip", "-i", over, "-c", "copy", mirrored]);
  assert.equal(outputs.raw([lying(mirrored, 180)]).length, 0, "A mirrored track was not refused");
  // A whole turn is none: the same hard edges between two pixels, and the same samples.
  for (const place of [{}, { x: 40.3, y: 20.6, w: 201.7, h: 113.2 }]) for (const kind of ["rgb", "raw", "export"]) {
    const straight = outputs[kind]([layer(over, place)]);
    for (const rotation of [360, -360, 720]) assert(outputs[kind]([layer(over, { ...place, rotation })]).equals(straight), `${kind}: ${rotation} degrees changed a picture`);
  }
  for (const mask of [[160, 90, 50, 50, 0, 0, 1], [160, 90, 50, 50, 0, 0, 0, 0]]) assert.equal(outputs.raw([layer(over, { mask })]).length, 0, "A mask without a soft edge was not refused");

  // What is drawn on top leaves the recording around it alone, also colors and highlights that RGB has no place for.
  const vivid = join(scratch, "vivid.mp4"), above = picture => Buffer.concat([picture.subarray(0, W * 88), picture.subarray(W * H, W * (H + 44))]);
  ff(["-f", "lavfi", "-i", `nullsrc=s=${4 * W}x${4 * H}:r=30,format=yuv420p,geq=lum='255*X/W':cb='255*random(1)':cr='255*random(2)'`, ...movie, vivid]);
  for (const [name, part, filter] of [["", { sw: .25, sh: .25 }, `crop=${W}:${H}:0:0`], [", made smaller", {}, `scale=${W}:${H}:flags=area`]]) {
    const expected = ff(["-i", vivid, "-frames:v", "1", "-vf", `${filter},format=nv12`, "-f", "rawvideo", "-"]);
    for (const kind of ["raw", "preview", "export"]) {
      const actual = outputs[kind]([layer(vivid, part), layer(title, { x: 80, y: 90, w: 160, h: 90 })]);
      check(`${kind} vivid colors${name}`, above(actual), above(expected), kind === "raw" ? [.1, name ? 1 : 0] : [1, 6]);
    }
  }
  // What a photo says about its colors changes nothing: FFmpeg shows the numbers it holds.
  const profile = name => readFileSync(`/System/Library/ColorSync/Profiles/${name}.icc`), four = n => Buffer.from([n >>> 24, n >>> 16, n >>> 8, n]);
  const png = (name, data) => (body => [33, Buffer.concat([four(data.length), body, four(crc32(body))])])(Buffer.concat([Buffer.from(name), data]));
  const inPNG = name => png("iCCP", Buffer.concat([Buffer.from("colors\0\0"), deflateSync(profile(name))]));
  const inJPEG = name => (body => [2, Buffer.concat([Buffer.from([255, 226]), four(body.length + 2).subarray(2), body])])(Buffer.concat([Buffer.from("ICC_PROFILE\0\x01\x01"), profile(name)]));
  for (const [kind, pixels, ending, notes] of [
    ["colored", "rgb24", "png", { profile: inPNG("Display P3"), gamma: png("gAMA", four(100000)) }],
    ["palette", "pal8", "png", { profile: inPNG("Display P3"), gamma: png("gAMA", four(100000)) }],
    ["gray", "gray", "png", { profile: inPNG("Generic Gray Profile"), gamma: png("gAMA", four(100000)) }],
    ["camera", "yuvj444p", "jpg", { profile: inJPEG("AdobeRGB1998") }],
  ]) {
    const file = join(scratch, `${kind}.${ending}`), noted = join(scratch, `${kind}-noted.${ending}`);
    ff([...picture("255*X/W", "255*Y/H", "128+90*sin(X/40)"), "-pix_fmt", pixels, "-frames:v", "1", ...(ending === "jpg" ? ["-q:v", "1"] : []), file]);
    const plain = outputs.rgb([layer(file)]), bytes = readFileSync(file);
    check(`${kind} photo`, plain, ff(["-i", file, "-pix_fmt", "bgra", "-f", "rawvideo", "-"]), ending === "jpg" ? [.6, 4] : [.01, 1]);
    for (const [note, [at, data]] of Object.entries(notes)) {
      writeFileSync(noted, Buffer.concat([bytes.subarray(0, at), data, bytes.subarray(at)]));
      check(`${kind} photo with a ${note}`, outputs.rgb([layer(noted)]), plain, [.001, 0]);
    }
  }

  // Parts are blurred or put in blocks before the recording is drawn. Pictures that are under way at once share the memory for it.
  const part = [64, 36, 192, 108], blurs = [[[...part, 9, 9, 2, 2, 1, 0, 0]], [[...part, 0, 0, 2, 0, 1, 0, 12]]], cut = `split[a][b];[b]crop=${part[2]}:${part[3]}:${part[0]}:${part[1]}`;
  const [softened, softenedRGB] = ["format=nv12", "scale=flags=accurate_rnd+full_chroma_int+full_chroma_inp,format=bgra"].map(to =>
    ["gblur=sigma=9:steps=2", `scale=${part[2] / 12}:${part[3] / 12}:flags=area,scale=${part[2]}:${part[3]}:flags=neighbor`]
      .map(filter => ff(["-i", over, "-filter_complex", `${cut},${filter}[c];[a][c]overlay=${part[0]}:${part[1]},${to}`, "-frames:v", "1", "-f", "rawvideo", "-"])));
  for (const [name, below, planar] of [["alone", [], false], ["below a layer", [layer(over, { opacity: 0 })], true]]) {
    const sent = run({ packing: "nv12", avc: { scale: 15360, ticks: 512, interval: 15, quality: 1, planar },
      frames: Array.from({ length: 12 }, (_, i) => [layer(over, { seek: true, step: 0, blur: blurs[i % 2] }), ...below]) });
    const film = [];
    for (let at = 0; at + 4 < sent.length; at += 4 + sent.readUInt32LE(at)) film.push(sent.subarray(at + 4, at + 4 + sent.readUInt32LE(at)));
    const shown = ff(["-f", "h264", "-i", "-", "-pix_fmt", "nv12", "-f", "rawvideo", "-"], Buffer.concat(film)), size = W * H * 1.5;
    assert.equal(shown.length, 12 * size, `Blurred pictures ${name} were refused`);
    for (let i = 0; i < 12; i++) check(`blur ${name} ${i}`, shown.subarray(i * size, (i + 1) * size), softened[i % 2], [.5, 4]);
  }
  blurs.forEach((blur, i) => check(`rgb blur ${i}`, outputs.rgb([layer(over, { blur })]), softenedRGB[i], [1.2, 8]));
  check("two blurred layers", outputs.raw([layer(over, { w: W / 2, sw: .5, blur: blurs[0] }), layer(over, { x: W / 2, w: W / 2, sx: .5, sw: .5, blur: blurs[1] })]),
    softened[0].map((code, i) => i % W < W / 2 ? code : softened[1][i]), [.1, 1]);

  // The same for a photo and a graphic, whose parts can begin and end anywhere. A graphic's clear pixels have no color to give.
  const photo = join(scratch, "photo.png"), graphic = join(scratch, "graphic.mov"), white = join(scratch, "white.png"), odd = [61, 33, 201, 107];
  ff([...picture("230-Y", "60+X/2", "255*Y/H", "flags=accurate_rnd").slice(0, 4), "-frames:v", "1", "-pix_fmt", "rgb24", photo]);
  ff(["-f", "lavfi", "-i", "nullsrc=s=1280x720:r=30,format=yuva444p10le,geq=lum='if(gt(hypot(X-640,Y-360),250),64,900)':cb=512:cr=512:a='1023*clip((250-hypot(X-640,Y-360))/2,0,1)'",
    "-frames:v", "1", "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", "-colorspace", "bt709", graphic]);
  ff(["-f", "lavfi", "-i", `color=white:s=${W}x${H}`, "-frames:v", "1", white]);
  for (const [kind, draw] of Object.entries(outputs)) {
    const rgb = kind === "rgb";
    check(`${kind} blurred photo`, draw([layer(photo, { blur: [[...odd, 9, 5, 1, 2, 1, 0, 0]] })]), ff(["-i", photo, "-filter_complex",
      `format=gbrp,split[a][b];[b]crop=${odd[2]}:${odd[3]}:${odd[0]}:${odd[1]}:exact=1,gblur=sigma=9:sigmaV=5:steps=2[c];[a][c]overlay=${odd[0]}:${odd[1]}:format=gbrp,` +
      (rgb ? "format=bgra" : "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=nv12"), "-f", "rawvideo", "-"]), rgb ? [.1, 1] : [.8, 4]);
  }
  const still = join(scratch, "graphic.png");
  ff(["-i", graphic, "-frames:v", "1", "-vf", "scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgba", still]);
  for (const blur of [undefined, [[0, 0, 1280, 720, 40, 40, 1, 2, 1, 0, 0]], [[331, 101, 501, 333, 20, 20, 1, 1, .7, 30, 0], [301, 301, 299, 299, 0, 0, 1, 0, 1, 0, 24]]])
    check(`graphic with ${blur?.length ?? 0} blurs`, ...[graphic, still].map(path => outputs.rgb([layer(white), layer(path, { opacity: .8, ...(blur && { blur }) })])), [.4, 2]);

  // On the way to a color, light and color each go as far as FFmpeg's fade takes them. This one ends below black.
  const code = (rgb, i) => [16 + 219 * light(rgb), 128 + 224 * (rgb[2] - light(rgb)) / 1.8556, 128 + 224 * (rgb[0] - light(rgb)) / 1.5748][i], light = ([r, g, b]) => .2126 * r + .7152 * g + .0722 * b;
  for (const [name, [brightness, color, ...to]] of [["color", [.35, .35, 1, .4, .1]], ["black", [.4, .8, -16 / 219, -16 / 219, -16 / 219]]])
    for (const [kind, draw] of Object.entries(outputs)) {
      const plain = draw([layer(over)]), near = v => Math.max(0, Math.min(255, Math.round(v)));
      const expected = Buffer.from(plain.map((v, i) => {
        if (kind !== "rgb") return near(i < W * H ? code(to, 0) + (v - code(to, 0)) * brightness : code(to, 1 + i % 2) + (v - code(to, 1 + i % 2)) * color);
        if (i % 4 === 3) return 255;
        const own = [2, 1, 0].map(n => plain[i - i % 4 + n] / 255), end = light(to), at = 2 - i % 4;
        return near(255 * (end + (light(own) - end) * brightness + (to[at] - end) + (own[at] - light(own) - to[at] + end) * color));
      }));
      check(`${kind} fade to ${name}`, draw([layer(over, { fade: [brightness, color, ...to] })]), expected, kind === "rgb" || kind === "raw" ? [.4, 1] : [1, 6]);
    }
  // What is clear stays clear.
  const green = outputs.rgb([layer(white), layer(title, { w: 160, h: 90, fade: [0, 0, 0, 1, 0] })]);
  check("a title on its way", green, Buffer.from(green.map((_, i) => {
    const x = i % (4 * W) >> 2, y = Math.floor(i / 4 / W), alpha = x < 160 && y < 90 ? Math.max(0, Math.min(1, Math.min(x, 159 - x, y, 89 - y) / 20)) : 0;
    return i % 4 === 1 || i % 4 === 3 ? 255 : Math.round(255 * (1 - alpha));
  })), [.5, 2]);
  assert.equal(run({ packing: "p010", hevc: { scale: 15360, ticks: 512, transfer: "hlg", bitrate: 1e6, interval: 30 }, frames: [[layer(over, { fade: [.5, .5, 0, 0, 0] })]] }).readUInt32LE(), 0,
    "HDR fades are left to FFmpeg");
  for (const fade of [[1.1, 1, 0, 0, 0], [1, -.1, 0, 0, 0], [1, 1, 0, 0]]) assert.equal(outputs.raw([layer(over, { fade })]).length, 0, `A fade of ${fade} was not refused`);

  // A layer hides its own shadow, also when both are half clear.
  for (const [kind, draw] of Object.entries(outputs)) {
    const card = draw([layer(white), layer(white, { x: 80, y: 40, w: 160, h: 90, opacity: .5, shadow: true, shadowStyle: [0, 0, 8, .8, 0, 0, 0] })]), wide = kind === "rgb" ? 4 : 1;
    const [middle, beside] = [160, 78].map(x => card[wide * (85 * W + x)]), lit = kind === "rgb" ? 255 : 235;
    assert(middle >= lit - 1 && beside < lit * .9, `${kind}: a half clear card shows its own shadow: ${middle}, and ${beside} beside it`);
  }

  // The same recording several times in a picture, at one time or at several, on both sides of a cut.
  const moving = join(scratch, "moving.mp4"), pairs = [[0, 0], [1, 1], [1, 2], [2, 2], [7, 1], [8, 8], [8, 0], [9, 1], [2, 2], [3, 11]];
  ff(["-f", "lavfi", "-i", `testsrc2=s=${W}x${H}:r=30`, "-frames:v", "12", ...movie.slice(2), "-bf", "0", moving]);
  const each = ff(["-i", moving, "-pix_fmt", "nv12", "-f", "rawvideo", "-"]), whole = W * H * 1.5, blur = [[0, 0, W, H, 4, 4, 2, 1, 1, 0, 0]];
  const half = (step, right, more) => layer(moving, { seek: true, time: 0, step, x: right ? W / 2 : 0, w: W / 2, sx: right ? .5 : 0, sw: .5, ...more });
  const sent = run({ packing: "nv12", frames: pairs.map(([a, b]) => [half(a, true, { blur }), half(b, false, { blur }), half(a, true), half(b, false)]) });
  assert.equal(sent.length, pairs.length * (whole + 4), "Copies of one recording were refused");
  pairs.forEach(([a, b], i) => assert(sent.subarray(i * (whole + 4) + 4, (i + 1) * (whole + 4)).equals(
    Buffer.from(each.subarray(0, whole).map((_, at) => each[whole * (at % W < W / 2 ? b : a) + at]))), `A copy shows the wrong picture: ${a} and ${b}`));

  // Far smaller than it is, every pixel still counts: alone, below a layer, and in a photo.
  const lines = join(scratch, "lines.png"), tiny = { width: 150, height: 84 }, exactly = "accurate_rnd+full_chroma_int+full_chroma_inp";
  ff(["-f", "lavfi", "-i", "nullsrc=s=1280x720,format=gbrp,geq=r='255*random(1)':g='255*mod(X,2)':b='255*X/W'", "-frames:v", "1", lines]);
  for (const [what, path, smaller, coded, colored] of [
    ["recording", vivid, `scale=150:84:flags=area+${exactly}`, "format=nv12", `format=yuv444p,scale=in_color_matrix=bt709:flags=${exactly},format=bgra`],
    ["photo", lines, `format=gbrp,scale=150:84:flags=area+${exactly}`, `scale=out_color_matrix=bt709:out_range=tv:flags=${exactly},format=nv12`, "format=bgra"],
  ]) for (const [kind, draw] of Object.entries(outputs)) {
    const expected = ff(["-i", path, "-frames:v", "1", "-vf", `${smaller},${kind === "rgb" ? colored : coded}`, "-f", "rawvideo", "-"]);
    for (const [place, above] of [["alone", []], ["below a layer", [layer(white, { opacity: 0 })]]])
      check(`${kind} far smaller ${what} ${place}`, draw([layer(path, { w: 150, h: 84 }), ...above], tiny), expected, kind === "rgb" ? [.4, 2] : [.8, 4]);
  }

  // A missing file is found before the first picture, not after pictures that nobody can use.
  assert.equal(run({ frames: [[layer(over)], [layer(join(scratch, "absent.mp4"))]] }).length, 4, "Pictures came before a missing file was found");

  // A plain color comes as a small PNG in the plan itself.
  const colors = ["0xff8000", "0x2040c0@0.5"].map((color, i) => {
    const file = join(scratch, `color${i}.png`);
    ff(["-f", "lavfi", "-i", `color=${color}:s=4x4,format=rgba`, "-frames:v", "1", file]);
    return { file, text: "data:image/png;base64," + readFileSync(file, "base64") };
  });
  for (const kind of Object.keys(outputs)) {
    const both = from => outputs[kind]([layer(colors[0][from]), layer(colors[1][from], { x: 80, w: 100, radius: 9 }), layer(colors[0][from], { x: 200, y: 20, w: 50, h: 40 })]);
    assert(both("text").equals(both("file")), `${kind}: a color in the plan is not the same as in a file`);
  }
  for (const broken of ["data:image/png;base64,", "data:image/png;base64,?", "data:image/png;base64,AAAA", "data:text/plain;base64,AAAA"])
    assert.equal(outputs.raw([layer(broken)]).length, 0, `${broken} was not refused`);

  // A graphic's clear pixels are black. Made smaller or larger, that may not darken its soft edge.
  const size = 1280 * 720;
  const samples = ff(["-i", graphic, "-frames:v", "1", "-pix_fmt", "yuva444p12le", "-f", "rawvideo", "-"]);
  const exact = Buffer.alloc(W * H * 4, 255);
  for (let i = 0; i < W * H; i++) {
    let sum = 0;
    for (let n = 0; n < 16; n++) {
      const at = 2 * ((Math.floor(i / W) * 4 + (n >> 2)) * 1280 + i % W * 4 + (n & 3)), alpha = samples.readUInt16LE(6 * size + at) / 4095;
      sum += (samples.readUInt16LE(at) / 16 - 16) / 219 * 255 * alpha + 255 * (1 - alpha);
    }
    exact.fill(Math.round(sum / 16), 4 * i, 4 * i + 3);
  }
  check("a small graphic", outputs.rgb([layer(white), layer(graphic)]), exact, [.5, 2]);
  const large = outputs.rgb([layer(white), layer(graphic, { sx: .4, sy: .1, sw: .2, sh: .2, x: 0, y: 0, w: W, h: H })]);
  assert(large.every(v => v >= 240), `An enlarged graphic has a dark edge: ${large.reduce((a, b) => Math.min(a, b))}`);

  // A border that ends between two pixels covers part of the outer one: 34.6 pixels from the top, that is .4 of a row.
  const framed = layer(white, { x: 80, y: 40, w: 160, h: 90, radius: 20, border: 5.4, borderRGBA: [1, 1, 1, 1], opacity: 1 });
  const row = (picture, y, wide = 1) => picture[wide * (y * W + 160)];
  assert.deepEqual([33, 34, 35].map(y => row(outputs.rgb([framed]), y, 4)), [0, 102, 255]);
  for (const kind of ["raw", "preview", "export"]) [16, 16 + .4 * 219, 235].forEach((y, i) => assert(Math.abs(row(outputs[kind]([framed]), 33 + i) - y) <= 2, `${kind}: a border's edge is cut off`));

  console.log("Blend modes, color tables, turns, blurs, fades, plain colors, soft edges, shadows and borders match FFmpeg in RGB, raw, preview and export pictures");
} finally {
  rmSync(scratch, { force: true, recursive: true });
}
