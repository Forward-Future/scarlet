import { describe, expect, it } from "vitest";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient, type ProposeChangeRequest } from "@scarlet/shared";
import { emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { createScarletMcpServer } from "./server.js";

const version = "version_1";
const clipId = "clip_a";
function frame(level: number) {
  const img = new PNG({ width: 64, height: 36 });
  for (let i = 0; i < img.data.length; i += 4) {
    const value = level && level + i / 4 % 8;
    img.data.set([value, value, value, 255], i);
  }
  return PNG.sync.write(img).toString("base64");
}

/** The renderer mock has a textured original, a flat black variant and a brighter textured variant. */
type LookOps = { patch: { effects: { params: { exposure: number } }[] } }[];
async function run(args: Record<string, unknown>, resultChars = 9_000,
  clips = [makeMediaClip("source", 0, 20, 0, { id: clipId })], choose?: number,
  { samples, engine }: { samples?: string[]; engine?: "legacy" | "partial" } = {}) {
  const timeline = emptyTimeline("project");
  timeline.version = version;
  timeline.tracks[0]!.clips = clips;
  const seen: string[] = [];
  const renders: { width: number; ops?: LookOps; colorVariants?: LookOps[] }[] = [];
  const saves: ProposeChangeRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/timeline")) return Response.json({ timeline });
    if (url.pathname.endsWith("/project")) return Response.json({ project: { id: "project", media: [], head: version, settings: { fps: 25 } } });
    if (url.pathname.endsWith("/changes") && init?.method === "POST") {
      const saved = JSON.parse(String(init?.body));
      saves.push(saved);
      return Response.json({ change: { id: "change", description: saved.description, state: "approved", fromVersion: version, toVersion: "next", ranges: [] } });
    }
    if (!url.pathname.endsWith("/timeline-pictures")) throw new Error("Unexpected request " + url.pathname);
    const request = JSON.parse(String(init?.body));
    renders.push(request);
    seen.push(request.version);
    const png = (ops: LookOps | undefined, i: number) => {
      const exposure = ops?.[0]?.patch.effects[0]?.params.exposure;
      return samples?.[i] ?? frame(exposure === -1 ? 0 : (exposure === 1 ? 110 : 30) + i * 5);
    };
    const pictures = request.times.map((time: number, i: number) => ({
      time: Math.floor(time * 25 + 1e-6) / 25, png: png(request.ops, i),
      variants: engine === "legacy" ? undefined : engine === "partial" && i === 1 ? [frame(1)] :
        request.colorVariants?.map((ops: LookOps) => png(ops, i)),
    }));
    return Response.json({ pictures });
  };
  const api = new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: fetcher });
  const server = createScarletMcpServer(api, { projectId: "project", author: { type: "agent", name: "grader" },
    capabilities: { images: true, files: false, audio: false, resultChars, briefTools: choose !== undefined } });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "color-test", version: "1" });
  await server.connect(serverSide);
  await mcp.connect(clientSide);
  try {
    const call = (name: string, fields: Record<string, unknown>) => mcp.callTool(choose === undefined ?
      { name, arguments: fields } : { name: "tool_call", arguments: { name, arguments: fields } }) as Promise<CallToolResult>;
    const result = await call("color_analyze", choose === undefined ? { version, ...args } : args);
    const text = result.content.find(c => c.type === "text")!.text;
    expect(result.isError, text.slice(0, 200)).toBeFalsy();
    expect(text.length).toBeLessThanOrEqual(resultChars);
    expect(seen.every(v => v === version)).toBe(true);
    const info = JSON.parse(text);
    if (choose !== undefined) {
      const { previewId } = info.unsavedVariants[choose];
      const save = await call("timeline_propose", { grades: [{ previewId }], description: "Graded the studio", reason: "Bring out detail.", intent: "requested" });
      expect(save.isError, JSON.stringify(save.content).slice(0, 300)).toBeFalsy();
    }
    return { info, images: result.content.filter(c => c.type === "image"), calls: seen.length, renders, saves };
  } finally {
    await mcp.close();
    await server.close();
  }
}
const dark = { name: "black", clipIds: [clipId], grade: { exposure: -1 } };
const bright = { name: "bright", mediaId: "source", grade: { exposure: 1 } };

describe("color evidence at several times", () => {
  it("reads baseline and alternatives together, retaining the baseline if the engine omits all or part of the batch", async () => {
    const args = { times: [.1, 1.2], areas: [[0, 0, 35, 100], [35, 0, 100, 100]], variants: [dark, bright], pictures: true, detail: "full" };
    const current = await run(args, 40_000, undefined, 1);
    expect(current.renders).toHaveLength(1);
    const packet = current.renders[0]!;
    expect(packet).toMatchObject({ version, times: args.times, colorSamples: true, width: 480 });
    expect(packet).not.toHaveProperty("ops");
    expect(packet.colorVariants).toHaveLength(2);
    expect(current.images.map(p => p.data)).toEqual([frame(30), frame(35), frame(0), frame(0), frame(110), frame(115)]);
    expect(current.saves[0]?.ops).toEqual(packet.colorVariants![1]);
    for (const engine of ["legacy", "partial"] as const) {
      const old = await run(args, 40_000, undefined, 1, { engine });
      expect(old.renders).toHaveLength(3);
      expect(old.renders[0]).toEqual(packet);
      expect(old.renders.slice(1).map(r => r.ops)).toEqual(packet.colorVariants);
      expect(old.info).toEqual(current.info);
      expect(old.images).toEqual(current.images);
      expect(old.saves).toEqual(current.saves);
    }
  });

  it("keeps individually valid renders parallel and separate when the combined UTF-8 body is too large", async () => {
    const clips = Array.from({ length: 15 }, (_, i) => makeMediaClip("source", i, i + 1, i, {
      id: i ? "字".repeat(16_000) + i : clipId,
    }));
    const { renders } = await run({ times: [0], variants: [{ ...bright, mixes: [.2, .5, 1] }] }, 9_000, clips);
    expect(renders).toHaveLength(4);
    expect(renders.every(r => !r.colorVariants && Buffer.byteLength(JSON.stringify(r)) < 1_900_000)).toBe(true);
    const combined = JSON.stringify(renders.slice(1).map(r => r.ops));
    expect(combined.length).toBeLessThan(1_900_000);
    expect(Buffer.byteLength(combined)).toBeGreaterThan(2_000_000);
  });

  it("renders each requested strength like an explicit grade and saves exactly the middle choice", async () => {
    const mixes = [.85, .3, 1];
    const grade = { exposure: 1, curves: { rgb: [[.1, .08], [.72, .75]] }, mask: { box: [.1, .1, .7, .9] } };
    const args = { times: [0, 1, 3, 4, 8, 13], closeup: [25, 10, 75, 60],
      regions: ["skin", "sweater", "wall"].map(name => ({ name, area: [5, 10, 90, 70], skin: name === "skin" })) };
    const short = await run({ ...args, detail: "summary", variants: [{ ...bright, grade, mixes }] }, 9_000, undefined, 1);
    const exact = await run({ ...args, detail: "compare", variants: mixes.map(mix => ({ ...bright, grade: { ...grade, mix } })) });
    expect(short.renders).toEqual(exact.renders);
    expect(short.images).toEqual(exact.images);
    expect(short.saves[0]?.ops).toEqual(short.renders[0]?.colorVariants?.[1]);
    expect(short.saves[0]?.ops).toMatchObject([{ patch: { effects: [{ params: { ...grade, mix: .3 } }] } }]);
    const variants = short.info.unsavedVariants;
    expect(variants.map((v: { mix: number }) => v.mix)).toEqual(mixes);
    const ids = (v: { previewId: string }) => v.previewId;
    expect(new Set(variants.map(ids)).size).toBe(3);
    expect(variants.map(ids)).toEqual(exact.info.unsavedVariants.map(ids));
    expect(variants[0].frames).toBeUndefined();
    expect(variants[0].summary[8][0]).toBe(short.info.summary[8][0]);
    expect(variants[0].regions[0].summary).toHaveLength(12);
    expect(variants[0].regions[1].summary).toHaveLength(9);
    expect(JSON.stringify(short.info).length).toBeLessThan(JSON.stringify(exact.info).length);
  });

  it("reports outlier times for individual clipped channels, whites and shadow texture and wraps hue through zero", async () => {
    const samples = [[100, 100, 200], [120, 100, 255], [253, 253, 253]].map(rgb => {
      const img = new PNG({ width: 8, height: 4 });
      img.data.fill(Buffer.from([...rgb, 255]));
      return PNG.sync.write(img).toString("base64");
    });
    const { info } = await run({ times: [1, 2.03, 8, 11], detail: "summary", pictures: false,
      regions: [{ name: "patch", area: [0, 0, 100, 100], skin: true }] }, 9_000, undefined, undefined, { samples: [...samples, frame(30)] });
    expect(info.summary[6]).toEqual([25, 100, 8]);
    // The blue of the second picture is full, and so is the third, whose 253 is how a full one comes back.
    expect(info.summary[7]).toEqual([50, 100, 2]);
    expect(info.summary[8][0]).toBeGreaterThan(0);
    expect(info.summary[8][2]).toBe(11);
    const hue = info.regions[0].summary[9];
    expect(hue[0]).toBeGreaterThan(350);
    expect(hue[1]).toBeLessThan(10);
  });

  it("compares three finishes and a close-up in one brief-tool call, then saves exactly the chosen one across a long edit", async () => {
    const clips = Array.from({ length: 172 }, (_, i) => makeMediaClip("source", i, i + 1, i, { id: "clip_" + i }));
    const variants = [{ ...bright, name: "neutral", grade: { exposure: .25 } }, { ...bright, name: "darker", grade: { exposure: -1 } }, bright];
    const regions = ["skin", "sweater", "wall"].map(name => ({ name, area: [0, 0, 50, 50], skin: name === "skin" }));
    const { info, images, renders, saves } = await run({ times: [0, 65, 160], detail: "compare", closeup: [0, 0, 50, 50], regions, variants }, 9_000, clips, 2);
    expect(renders.map(r => r.width)).toEqual([640]);
    expect(images).toHaveLength(1);
    expect(info.sheet.columns).toBe(4);
    expect(info.sheet.order).toContain("close-up");
    expect(info.times).toEqual([0, 65, 160]);
    const sheet = PNG.sync.read(Buffer.from(images[0]!.data, "base64"));
    expect([sheet.width, sheet.height]).toEqual([262, 150]);
    // First pixel of the second time is 5 brighter. Rightmost tile instead repeats the first time
    // and its last pixel stays in the crop, even where enlarging it would interpolate the next pixel.
    const pixel = (x: number, y: number) => sheet.data[4 * (y * sheet.width + x)];
    expect([pixel(66, 0), pixel(198, 0), pixel(261, 0), pixel(198, 76), pixel(198, 114)]).toEqual([35, 30, 37, 0, 110]);
    expect(info.columns).toContain("nearBlackPct,nearWhitePct");
    expect(info.unsavedVariants[1].frames[0].slice(7)).toEqual([100, 0, 0, 0]);
    expect(info.unsavedVariants[2].regions[0].frames[0]).toHaveLength(14);
    expect(info.unsavedVariants[2].regions[1].frames[0]).toHaveLength(11);
    expect(info.unsavedVariants[2].regions[2].frames).toHaveLength(3);
    expect(saves).toHaveLength(1);
    expect(saves[0]?.fromVersion).toBe(version);
    expect(saves[0]?.ops).toHaveLength(172);
    expect(saves[0]?.ops).toEqual(renders[0]?.colorVariants?.[2]);
  });

  it("keeps a single time's numeric grids and exact PNG in place", async () => {
    const { info, images } = await run({ times: [0], scopes: true, pictures: true });
    expect(images.map(p => p.data)).toEqual([frame(30)]);
    expect(info.frames[0].scopes.waveform).toHaveLength(16);
    expect(info.frames[0].luma.mean).toBeCloseTo(33.5 / 255, 4);
    expect(info.shadows[0].contrast).toBeGreaterThan(0);
    expect(info.at[0].layers[0].clipId).toBe(clipId);
    expect(info.sources[0].mediaId).toBe("source");
  });

  it("preserves the shape of a narrow crop and keeps close-ups independent of the measured area", async () => {
    const { info, images, calls } = await run({ times: [0], closeup: [25, 0, 26, 100], area: [0, 0, 100, 100] });
    expect(calls).toBe(1);
    expect(info.frames[0][0]).toBeCloseTo(33.5 / 255, 4);
    const sheet = PNG.sync.read(Buffer.from(images[0]!.data, "base64"));
    expect([sheet.width, sheet.height]).toEqual([130, 36]);
    const pixel = (x: number) => sheet.data[4 * x];
    expect([pixel(96), pixel(97), pixel(98)]).toEqual([128, 30, 128]);
    const numeric = await run({ times: [0], detail: "compare", pictures: false, variants: [bright] });
    expect(numeric.images).toHaveLength(0);
    expect(numeric.info.unsavedVariants[0].previewId).toMatch(/^grade_/);
  });

  it("keeps all alternatives, timings, pooled scopes and aligned shadow readings in a small result", async () => {
    const { info, images, calls } = await run({ times: [0, 1, 2], scopes: true, pictures: true, variants: [dark, bright] });
    expect(calls).toBe(1);
    expect(info.columns).toContain("shadowContrast");
    expect(info.frames.map((r: number[]) => r[0])).toEqual([0, 1, 2]);
    expect(info.scopes.waveform).toHaveLength(8);
    expect(info.scopes.histogram.luma.reduce((a: number, b: number) => a + b)).toBe(3 * 64 * 36);
    expect(info.unsavedVariants.map((p: { name: string }) => p.name)).toEqual(["black", "bright"]);
    for (const variant of info.unsavedVariants) {
      expect(variant.previewId).toMatch(/^grade_/);
      expect(variant.scopes.paradeRGB).toHaveLength(3);
      expect(variant.frames).toHaveLength(3);
    }
    const [black, lifted] = info.unsavedVariants;
    expect(black.frames[0].slice(12)).toEqual([info.frames[0][12], 0, 100, 100]);
    expect(lifted.frames[0][13]).toBe(info.frames[0][13]);
    expect(images).toHaveLength(1);
    expect(images[0]!.mimeType).toBe("image/png");
    const sheet = PNG.sync.read(Buffer.from(images[0]!.data, "base64"));
    expect(info.sheet.columns).toBe(3);
    expect([sheet.width, sheet.height]).toEqual([196, 112]);
    for (const [x, y, expected] of [[16, 8, 30], [82, 8, 35], [16, 46, 0], [16, 84, 110]] as const) {
      expect(sheet.data[4 * (y * sheet.width + x)]).toBe(expected);
    }
  });

  it("keeps independent pictures, per-time scopes and small proposals available on request", async () => {
    const { info, images } = await run({ times: [0, 1], scopes: true, pictures: true, variants: [dark], detail: "full" }, 40_000);
    expect(images.map(p => p.data)).toEqual([frame(30), frame(35), frame(0), frame(0)]);
    expect(info.frames.map((r: { scopes: object }) => r.scopes)).toHaveLength(2);
    expect(info.frames[1].scopes.waveform).toHaveLength(16);
    expect(info.unsavedVariants[0].ops[0].clipId).toBe(clipId);
    expect(info.unsavedVariants[0].shadows[1]).toMatchObject({ contrast: 0, newBlackPct: 100 });
  });

  it("keeps source identity, preview IDs and pooled scopes under pressure from regions and dense comparisons", async () => {
    const times = [0, 1, 2, 3, 4, 5];
    const regions = ["skin", "wall", "hair", "desk"].map(name => ({ name, area: [0, 0, 50, 50], skin: true }));
    const { info } = await run({ times, scopes: true, regions, reference: { version, times }, variants: [dark, bright,
      { ...bright, name: "third", grade: { exposure: .4 } }] });
    expect(info.at).toHaveLength(6);
    expect(info.sources[0]).toMatchObject({ mediaId: "source", clips: 1, clipId });
    expect(info.unsavedVariants).toHaveLength(3);
    for (const variant of info.unsavedVariants) {
      expect(variant.previewId).toMatch(/^grade_/);
      expect(variant.scopes?.vectorscope).toHaveLength(8);
    }
    expect(info.scopes?.waveform).toHaveLength(8);
  });

  it("attributes compact and full measurements to the rendered frame on either side of a cut", async () => {
    const clips = [makeMediaClip("source", 0, .91, 0, { id: clipId }),
      makeMediaClip("second", 0, 1, .91, { id: "clip_b" })];
    for (const detail of ["compact", "full"]) {
      const { info } = await run({ times: [.915, .92], detail }, 9_000, clips);
      expect(info.at).toMatchObject([
        { time: .88, layers: [{ mediaId: "source", clipId }] },
        { time: .92, layers: [{ mediaId: "second", clipId: "clip_b" }] },
      ]);
      expect(info.sources).toMatchObject([{ mediaId: "source", from: 0, to: .91 }, { mediaId: "second", from: .91 }]);
      expect(info.frames.map((f: { time: number } | number[]) => Array.isArray(f) ? f[0] : f.time)).toEqual([.88, .92]);
    }
  });

  it("retains all candidate handles and coverage inside even the minimum text budget", async () => {
    const times = [0, 1, 2, 3, 4, 5];
    const variants = [-1, 1, .4].map((exposure, i) => ({ ...bright, name: String(i).repeat(64), grade: { exposure } }));
    const { info, images } = await run({ times, scopes: true, pictures: true, reference: { version, times }, variants }, 2_000);
    expect(info.detail).toContain("Overview only");
    expect(info.at).toHaveLength(6);
    expect(info.sources[0]).toMatchObject({ mediaId: "source", clips: 1, clipId });
    expect(images).toHaveLength(1);
    expect(info.unsavedVariants).toMatchObject(variants.map(({ name }) => ({ name, previewId: expect.stringMatching(/^grade_/), clips: 1 })));
    expect(info.unsavedVariants[0].meanLuma).toBe(0);
  });

  it("trims whole coverage entries when identifiers alone exceed the budget", async () => {
    const clips = Array.from({ length: 7 }, (_, i) => makeMediaClip("source", i, i + 1, i, { id: "x".repeat(450) + i }));
    const { info } = await run({ times: [0, 1, 2, 3, 4, 5], scopes: true, variants: [bright] }, 2_000, clips);
    expect(info.atOmitted).toBeGreaterThan(0);
    expect(info.at.length + info.atOmitted).toBe(6);
    expect(info.at[0].layers[0].clipId).toBe(clips[0]!.id);
    expect(info.unsavedVariants[0]).toMatchObject({ name: bright.name, clips: 7, previewId: expect.stringMatching(/^grade_/) });
    expect(info.unsavedVariants[0].ops).toBeUndefined();
  });

  it("omits repeated effects patches for large by-media results even at full detail", async () => {
    const clips = Array.from({ length: 7 }, (_, i) => makeMediaClip("source", i, i + 1, i, { id: "clip_" + i }));
    const { info } = await run({ times: [1], detail: "full", variants: [bright] }, 40_000, clips);
    expect(info.sources[0]).toMatchObject({ mediaId: "source", clips: 7, from: 0, to: 7 });
    expect(info.at[0].layers[0].clipId).toBe("clip_1");
    expect(info.unsavedVariants[0]).toMatchObject({ name: bright.name, clips: 7, previewId: expect.stringMatching(/^grade_/) });
    expect(info.unsavedVariants[0].ops).toBeUndefined();
    expect(info.unsavedVariants[0].frames[0].luma.mean).toBeCloseTo(113.5 / 255, 4);
  });
});
