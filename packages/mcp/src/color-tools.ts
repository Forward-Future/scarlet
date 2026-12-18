import { PNG } from "pngjs";
import { z } from "zod/v3";
import { DEFAULT_RESULT_CHARS, isHandOff, isProjectEditTask, TimelinePicturesRequest } from "@scarlet/shared";
import { colorCoverage, expandGradeVariants, gradeOps, gradeVariant, rememberGrade, variantTarget } from "./grade-patch.js";
import { colorEvidence, round4 } from "./analysis.js";
import { analyzeColor, colorScopes, compareColor, fitColor, shadowDetail, summarizeColor, decodeColorFrame as decode, type ColorSample } from "./color-analysis.js";
import { trackColor } from "./color-tracking.js";
import type { InspectionToolsDeps, registerInspectionTools } from "./inspection-tools.js";
import { percentBox } from "./mcp-schema.js";
import { requireMediaAsset } from "./media-state.js";
import { Lanes } from "./review-prep.js";
import { readStyleColorReference } from "./style-color-reference.js";
import { json, type ToolResult } from "./tool-result.js";

type Deps = Pick<InspectionToolsDeps, "tool" | "client" | "projectId" | "task" | "caps" | "session">
  & Pick<ReturnType<typeof registerInspectionTools>, "sourceFrameBytes">;
const second = z.number().finite().nonnegative();
const id = z.string().min(1);
const box = percentBox.refine(a => a[0]! < a[2]! && a[1]! < a[3]!, "Use [left,top,right,bottom] in percent, ending right of and below the start.");
const selection = z.object({
  mediaId: id.optional().describe("Source recording or image. Omit for the edit."),
  version: id.optional().describe("Timeline version, default head. Omit for source media."),
  times: z.array(second).min(1).max(6).describe("Seconds in that source or timeline. Use [0] for a still."),
  area: box.optional().describe("[left,top,right,bottom] in percent. Measures this area only."),
  areas: z.array(box).min(1).max(6).optional().describe("For a moving subject, one area per time instead of area."),
}).strict();
type Selection = z.infer<typeof selection>;
const comparisonTarget = z.union([
  selection, z.object({ styleGuideId: id, assetId: id, area: box.optional() }).strict(),
  z.object({ attachmentId: id, area: box.optional() }).strict(),
]);
const amount = z.number().min(0).max(1).optional();
type Picture = { sample: ColorSample; data: string; mime: string };
type Ops = Record<string, unknown>[];
// Leave room below the engine's 2 MB body limit for the version, times and other request fields.
const MAX_BATCH_BYTES = 1_900_000;

/** One image, aligned by time and candidate. Measurements always use the input PNGs, never the sheet. */
function comparisonSheet(groups: Picture[][], compare: boolean, closeup?: number[]) {
  const first = groups[0]![0]!.sample;
  const n = groups[0]!.length;
  const columns = (groups.length === 1 && !compare ? Math.min(n, 3) : n) + (closeup ? 1 : 0);
  const rows = groups.length * Math.ceil(n / columns);
  const scale = Math.min(1, (compare ? 480 : 320) / Math.max(first.width, first.height),
    (compare ? 1536 : 1280) / (columns * first.width), (compare ? 1080 : 960) / (rows * first.height));
  const w = Math.max(1, Math.round(first.width * scale)), h = Math.max(1, Math.round(first.height * scale));
  const pad = 2, width = columns * (w + pad) - pad, height = rows * (h + pad) - pad;
  const image = new PNG({ width, height });
  // A narrow detail may leave wide bars on each side. Keep its surround neutral mid-gray.
  image.data.fill(compare ? Buffer.from([128, 128, 128, 255]) : 255);
  // Reuse the first decoded frame for a closer view beside each candidate. Preserve aspect ratio
  // and clamp interpolation to the selected pixels so a nearby highlight cannot bleed into a crop.
  const cells = groups.flatMap(group => closeup ? [...group, group[0]!] : group);
  for (const [index, { sample: { width: sw, height: sh, rgb } }] of cells.entries()) {
    const area = closeup && index % columns === columns - 1 ? closeup : undefined;
    const x1 = area ? Math.floor(sw * area[0]! / 100) : 0, y1 = area ? Math.floor(sh * area[1]! / 100) : 0;
    const cw = (area ? Math.ceil(sw * area[2]! / 100) : sw) - x1, ch = (area ? Math.ceil(sh * area[3]! / 100) : sh) - y1;
    const fit = Math.min(w / cw, h / ch);
    const dw = area ? Math.max(1, Math.round(cw * fit)) : w, dh = area ? Math.max(1, Math.round(ch * fit)) : h;
    const left = index % columns * (w + pad) + Math.floor((w - dw) / 2);
    const top = Math.floor(index / columns) * (h + pad) + Math.floor((h - dh) / 2);
    for (let y = 0; y < dh; y++) {
      const sy = Math.max(0, (y + .5) * ch / dh - .5), y0 = Math.floor(sy), dy = sy - y0;
      const stride = y0 + 1 < ch ? sw * 3 : 0;
      for (let x = 0; x < dw; x++) {
        const sx = Math.max(0, (x + .5) * cw / dw - .5), x0 = Math.floor(sx), dx = sx - x0;
        const a = 3 * ((y1 + y0) * sw + x1 + x0), b = x0 + 1 < cw ? a + 3 : a;
        const out = 4 * ((top + y) * width + left + x);
        for (let c = 0; c < 3; c++) {
          const upper = (1 - dx) * rgb[a + c]! + dx * rgb[b + c]!;
          const lower = (1 - dx) * rgb[a + stride + c]! + dx * rgb[b + stride + c]!;
          image.data[out + c] = Math.round((1 - dy) * upper + dy * lower);
        }
      }
    }
  }
  const data = PNG.sync.write(image, { colorType: 2, filterType: 1, deflateLevel: 1 }).toString("base64");
  return { data, columns };
}

const shadowKey = "Contrast measures mean absolute luma difference of adjacent baseline shadow pairs below 1/3, including noise. newBlackPct is the share of those shadow pixels newly at RGB zero. nearBlackPct and nearWhitePct measure luma at or below 2/255 and at or above 253/255.";
const saveKey = "Use timeline_propose with grades:[{previewId}] to keep existing effects and apply that preview.";
type Reading = ReturnType<typeof analyzeColor>;

function measure(samples: ColorSample[], base: ColorSample[] | undefined, skin?: boolean, scopes?: boolean, perTime?: boolean) {
  const totals = scopes ? colorScopes(8) : undefined;
  const frames = samples.map(f => analyzeColor(f, { skin, scopes: scopes && (samples.length === 1 || perTime), totals }));
  const shadows = samples.map((f, i) => shadowDetail(base?.[i] ?? f, f));
  return { frames, shadows, ...(totals && { scopes: totals.read() }) };
}

/** A short harness gets one shared set of column names instead of a repeated object per time and region. */
function shortRows(m: ReturnType<typeof measure>, compare: boolean) {
  return m.frames.map((f: Reading, i) => {
    const d = m.shadows[i]!;
    const hue = f.skin ? [f.skin.angle, f.skin.chroma, f.skin.coherence] : [];
    if (compare) return [f.luma.mean, f.luma.p01, f.luma.p99, ...f.meanRGB, f.saturation,
      d.nearBlackPct, d.nearWhitePct, Math.max(...f.clipPct.highRGB), d.contrast, ...hue];
    return [f.time, f.luma.mean, f.luma.p01, f.luma.p10, f.luma.p90, f.luma.p99, ...f.meanRGB, f.saturation,
      f.clipPct.black, f.clipPct.white, d.pairs, d.contrast, d.newBlackPct ?? null, d.nearBlackPct, ...hue];
  });
}

const summaryColumns = "meanLuma,meanR,meanG,meanB,meanSaturation,nearBlackPct,nearWhitePct,maxHighPct,shadowContrast[,skinHueArc,chromaRange,minCoherence]";
const summaryKey = "Over sampled times. Clipping and shadow contrast give [mean,highest,time], lowest for contrast. Near black/white at luma ≤2 or ≥253 of 255. maxHighPct uses the most clipped channel at ≥252 per frame. Contrast uses adjacent baseline shadow pairs, including noise. Hue arc in degrees wraps through zero if descending.";

function summaryRow({ frames, shadows }: ReturnType<typeof measure>) {
  const mean = (values: number[]) => round4(values.reduce((sum, n) => sum + n, 0) / values.length);
  const extreme = (values: (number | null)[], lowest = false) => {
    const measured = values.filter((n): n is number => n !== null);
    if (!measured.length) return null;
    const value = lowest ? Math.min(...measured) : Math.max(...measured);
    return [mean(measured), value, frames[values.indexOf(value)]!.time];
  };
  const skin = frames.flatMap(f => f.skin ? [f.skin] : []);
  const hue = skin.flatMap(s => s.angle === null ? [] : [s.angle]).sort((a, b) => a - b);
  // Remove the largest empty arc. For example, 358° and 2° span four degrees.
  const gaps = hue.map((v, i) => (hue[i + 1] ?? hue[0]! + 360) - v);
  const end = gaps.indexOf(Math.max(...gaps));
  const chroma = skin.map(s => s.chroma);
  const coherence = skin.flatMap(s => s.coherence === null ? [] : [s.coherence]);
  return [
    mean(frames.map(f => f.luma.mean)), ...[0, 1, 2].map(i => mean(frames.map(f => f.meanRGB[i]!))),
    mean(frames.map(f => f.saturation)),
    extreme(shadows.map(s => s.nearBlackPct)), extreme(shadows.map(s => s.nearWhitePct)),
    extreme(frames.map(f => Math.max(...f.clipPct.highRGB))), extreme(shadows.map(s => s.contrast), true),
    ...(skin.length ? [hue.length ? [hue[(end + 1) % hue.length], hue[end]] : null,
      [Math.min(...chroma), Math.max(...chroma)], coherence.length ? Math.min(...coherence) : null] : []),
  ];
}

/** Measurement, reference fitting and tracking are reads. Only a regular timeline proposal can save their output. */
export function registerColorTools({ tool, client, projectId, task, caps, session, sourceFrameBytes }: Deps) {
  const canPreview = !task || (!task.context.evidenceOnly && (isProjectEditTask(task) || isHandOff(task)));
  const lanes = new Lanes(2);
  async function read(s: Selection, signal?: AbortSignal, ops?: Ops, width = 480, colorVariants?: Ops[]) {
    if (s.areas && (s.area || s.times.length !== s.areas.length)) throw new Error("Use one area or one entry in areas per sampled time.");
    const areaAt = (i: number) => s.areas?.[i] ?? s.area;
    if (s.mediaId) {
      const mediaId = s.mediaId;
      if (s.version || ops?.length) throw new Error("Source readings use mediaId and source seconds. To preview ops use the timeline.");
      const media = requireMediaAsset((await session.getProject()).project, mediaId);
      if (media.kind === "audio" || s.times.some(t => media.kind === "image" ? t !== 0 : media.duration && t >= media.duration))
        throw new Error("Choose times inside the source video or [0] for a still.");
      const pictures = await Promise.all(s.times.map((time, i) => lanes.run(() => 0, async () => {
        signal?.throwIfAborted();
        const { bytes, mimeType } = await sourceFrameBytes(mediaId, time, { width, format: "png", signal });
        return { sample: { ...decode(bytes), time, area: areaAt(i) }, data: bytes.toString("base64"), mime: mimeType };
      })));
      return { pictures, info: { mediaId, color: colorEvidence(media.color) } };
    }
    const version = s.version && s.version !== "head" ? s.version : (await session.getHeader()).project.head;
    if (!version) throw new Error("The timeline has no footage yet. Choose a mediaId.");
    const { pictures } = await client.timelineColorPictures(projectId, {
      version, times: s.times, width, ...(colorVariants ? { colorVariants } : { ops }),
    }, signal);
    if (pictures.length !== s.times.length) throw new Error("Expected one rendered color picture per requested time.");
    const unpack = (variant?: number) => pictures.map(({ png, time, variants }, i) => {
      const data = variant === undefined ? png : variants![variant]!;
      return { sample: { ...decode(Buffer.from(data, "base64")), time, area: areaAt(i) }, data, mime: "image/png" };
    });
    // Older engines ignore colorVariants and return the baseline. Never associate a partial
    // packet with preview IDs, even if some of its times include the expected number of looks.
    const complete = colorVariants && pictures.every(p => p.variants?.length === colorVariants.length);
    return { pictures: unpack(), info: { version },
      alternatives: complete ? colorVariants.map((_, i) => unpack(i)) : undefined };
  }

  async function target(reference: z.infer<typeof comparisonTarget>, signal?: AbortSignal, pinned?: string) {
    if ("attachmentId" in reference) {
      const { image, media } = await client.readDocument(projectId, { attachmentId: reference.attachmentId });
      if (!image || media || !["image/jpeg", "image/png"].includes(image.mime)) throw new Error("Choose a JPEG or PNG attachment. For video, use a mediaId and sample times.");
      return { info: reference, samples: [{ ...decode(Buffer.from(image.data, "base64")), area: reference.area }] };
    }
    if ("styleGuideId" in reference) {
      const { data } = await readStyleColorReference(client, reference.styleGuideId, reference.assetId);
      return { info: reference, samples: [{ ...decode(Buffer.from(data, "base64")), area: reference.area }] };
    }
    const selected = await read(!reference.mediaId && (!reference.version || reference.version === "head") && pinned
      ? { ...reference, version: pinned } : reference, signal);
    return { info: selected.info, samples: selected.pictures.map(p => p.sample) };
  }

  const comparisons = z.object({ variants: z.array(gradeVariant).min(1).max(3).optional(), ops: TimelinePicturesRequest.shape.ops });
  const visual = z.object({
    pictures: z.boolean().optional().describe("Include sampled pictures, baseline then each variant in time order. On by default for compare and summary."),
    closeup: box.optional().describe("Show this area of the first time beside every look in compare or summary. [left,top,right,bottom] in percent."),
  });
  tool("color_analyze",
    (canPreview ? "Measure color and preview grades. " : "Measure color. ") +
    "Read original media after camera conversion or the rendered edit. RGB, luma and saturation are 0–1, clipping in percent. Tone bands divide the signal into thirds. Compare against a recording, edit, Style still or attached picture." +
    (canPreview ? " Compare independent unsaved grades on the same edit or render raw ops. Use timeline_propose grades:[{previewId}] to save a variant. Small comparisons also include full effects patches." : ""),
    {
      ...selection.shape,
      reference: comparisonTarget.optional().describe("Compare each actual render to the same reference. Differences are reference minus sample, dark to light thirds by rank."),
      skin: z.boolean().optional().describe("Measure the supplied skin patch's hue and chroma. No skin detector or target."),
      regions: z.array(z.object({ name: id.max(64), area: box, skin: z.boolean().optional() }).strict()).max(4).optional(),
      scopes: z.boolean().optional().describe("Waveform, RGB parade, vectorscope and histogram. Multiple times pool pixels by candidate."),
      detail: z.enum(["compact", "full", "compare", "summary"]).optional().describe("Summary gives means and extremes for each look and region, compare gives readings by time. Both include one PNG sheet on visual hosts. Compact includes more statistics. Full gives individual pictures and per-time scopes. Default adapts to size."),
      ...(caps.images && visual.shape),
      ...(canPreview && comparisons.shape),
    }, async ({ regions, skin, scopes, reference, detail, ...input }, signal) => {
      const { variants: requested, ops } = comparisons.parse(input);
      const variants = requested && expandGradeVariants(requested);
      const { pictures, closeup } = visual.parse(input);
      const s = selection.strip().parse(input);
      const summary = detail === "summary";
      const compare = summary || detail === "compare" || !!closeup;
      if (closeup && (pictures === false || (detail && detail !== "compare" && !summary))) throw new Error("Use closeup with compare or summary and pictures enabled.");
      if (skin && !s.area && !s.areas) throw new Error("Select a skin area, or give a named region with skin enabled.");
      if (variants && (s.mediaId || ops?.length)) throw new Error("Compare variants on the saved edit. Omit mediaId and ops.");
      if ((variants || ops?.length) && !canPreview) throw new Error("This task can only inspect saved frames.");
      // Pin once before any concurrent reads. All alternatives start from this exact saved timeline.
      const version = s.mediaId ? undefined : s.version && s.version !== "head" ? s.version : (await session.getHeader()).project.head;
      if (!s.mediaId && !version) throw new Error("The timeline has no footage yet. Choose a mediaId.");
      const timeline = version ? await session.peekTimeline(version) : undefined;
      const pinned = version ? { ...s, version } : s;
      const targets = variants?.map(v => variantTarget(session, version!, v)) ?? [];
      const patches = targets.map(target => gradeOps(timeline!, target));
      const width = compare ? 640 : 480;
      const batch = patches.length && Buffer.byteLength(JSON.stringify(patches)) <= MAX_BATCH_BYTES ? patches : undefined;
      const separate = () => Promise.all(patches.map(async patch => (await read(pinned, signal, patch, width)).pictures));
      const [baseline, comparison, individual] = await Promise.all([
        read(pinned, signal, ops, width, batch),
        reference && target(reference, signal, (!s.version || s.version === "head") ? version ?? undefined : undefined),
        batch ? undefined : separate(),
      ]);
      const alternatives = individual ?? baseline.alternatives ?? await separate();
      const all = [baseline.pictures, ...alternatives];
      const limit = caps.resultChars ?? DEFAULT_RESULT_CHARS;
      const count = all.length * s.times.length;
      const compact = compare || detail === "compact" || (detail !== "full" && (count > 6 || (count > 1 && limit <= 10_000)));
      const images: ToolResult["content"] = [];
      let sheet;
      if ((pictures ?? compare) && caps.images) {
        if (compact && (count > 1 || closeup)) {
          const { data, columns } = comparisonSheet(all, compare, closeup);
          images.push({ type: "image", mimeType: "image/png", data });
          sheet = { columns, order: compare ? "Rows are baseline then variants in order. Columns are times in order." +
            (closeup ? " Last column repeats the first time as a close-up." : "") :
            "Read across then down. Baseline times, then each variant in order. Measurements use the original samples." };
        } else for (const p of all.flat()) images.push({ type: "image", data: p.data, mimeType: p.mime });
      }

      const base = baseline.pictures.map(p => p.sample);
      // A request just over a cut can still land on the previous frame. Attribute the rendered
      // timestamps, and never label arbitrary unsaved ops with the saved cut's clip identities.
      const coverage = timeline && !ops?.length ? colorCoverage(timeline, base.map(f => f.time)) : undefined;
      const summarize = (frames: Picture[], original?: ColorSample[]) => {
        const samples = frames.map(p => p.sample);
        const main = measure(samples, original, skin, scopes, detail === "full");
        return {
          ...main,
          ...(comparison && { toReference: compareColor(samples, comparison.samples) }),
          ...(original && !compare && { difference: compareColor(original, samples) }),
          ...(samples.length > 1 && { sequence: summarizeColor(samples, main.frames) }),
          regions: regions?.map(({ name, area, skin }) => {
            const crop = (f: ColorSample) => ({ ...f, area });
            return { name, ...measure(samples.map(crop), original?.map(crop), skin) };
          }),
        };
      };
      const measured = summarize(baseline.pictures);
      const previews = variants?.map((v, i) => {
        const patch = patches[i]!;
        return { name: v.name, mix: v.grade?.mix, previewId: rememberGrade(session, version!, targets[i]!), clips: patch.length,
          ...(patch.length <= 6 && { ops: patch }), ...summarize(alternatives[i]!, base) };
      });
      const info = { ...baseline.info, reference: comparison?.info, unsaved: !!ops?.length, sheet,
        ...(previews && { save: saveKey }), ...(compare ? {
          times: base.map(f => f.time),
          key: summary ? summaryKey : "Frame and region rows follow times. RGB, luma and saturation 0–1. Near black/white at luma ≤2 or ≥253 of 255. maxHighPct is the largest channel percentage at ≥252. Contrast measures adjacent luma differences in baseline shadows, including noise.",
        } : { shadowKey }) };
      const full = (m: typeof measured) => ({ ...m, scopes: s.times.length === 1 || detail === "full" ? undefined : m.scopes });
      let body = compact && (compare || s.times.length > 1 || detail === "compact") ? "" : JSON.stringify({ ...info, ...coverage, ...full(measured), unsavedVariants: previews?.map(full) });
      if (!body || body.length > limit) {
        const key = (measured.scopes ?? measured.frames[0]?.scopes)?.key;
        const columns = summary ? summaryColumns : compare ? "meanLuma,p01,p99,R,G,B,saturation,nearBlackPct,nearWhitePct,maxHighPct,shadowContrast[,skinAngle,chroma,coherence]" :
          "time,meanLuma,p01,p10,p90,p99,R,G,B,saturation,blackPct,whitePct,shadowPairs,shadowContrast,newBlackPct,nearBlackPct[,skinAngle,chroma,coherence]";
        const rows = (m: ReturnType<typeof measure>) => summary ? { summary: summaryRow(m) } : { frames: shortRows(m, compare) };
        const short = (m: typeof measured, overview: boolean) => {
          const scope = m.scopes ?? m.frames[0]?.scopes;
          return {
            ...rows(m),
            ...(scope && { scopes: { ...scope, key: undefined } }),
            ...(m.toReference && (overview ? { referenceRms: m.toReference.rms } : { toReference: m.toReference })),
            ...(!overview && m.difference && { difference: m.difference }),
            regions: m.regions?.map(r => overview ? { name: r.name, meanRGB: summarizeColor(base, r.frames).meanRGB }
              : { name: r.name, ...rows(r) }),
          };
        };
        const packed = (overview: boolean, sources = true) => JSON.stringify({ ...info, ...coverage, ...(!sources && { sources: undefined }),
          columns, ...(key && { scopeKey: key + " Pooled across sampled times." }), ...short(measured, overview),
          unsavedVariants: previews?.map(p => ({ name: p.name, mix: p.mix, previewId: p.previewId, clips: p.clips, ...short(p, overview) })),
          ...(overview || detail === "full" ? { detail: "Condensed to fit. Read fewer times, regions or variants for full detail." } : {}),
        });
        body = packed(false);
        if (body.length > limit) body = packed(true);
        if (body.length > limit && coverage?.sources.length) body = packed(true, false);
        if (body.length > limit) {
          const overview = (m: typeof measured) => ({ meanLuma: m.sequence?.meanLuma ?? m.frames[0]?.luma.mean,
            referenceRms: m.toReference?.rms, shadowContrast: m.shadows.map(v => v.contrast), nearBlackPct: m.shadows.map(v => v.nearBlackPct),
            ...(m.difference && { newBlackPct: m.shadows.map(v => v.newBlackPct) }) });
          const detail = "Overview only. Read fewer times, regions or variants for full measurements and scopes.";
          const summary = { ...info, ...overview(measured), detail,
            unsavedVariants: previews?.map(p => ({ name: p.name, mix: p.mix, previewId: p.previewId, clips: p.clips, ...overview(p) })) };
          body = JSON.stringify({ ...summary, ...coverage });
          if (body.length > limit) {
            // A small custom budget, many simultaneous layers or very long IDs can overflow even
            // an overview. Preserve complete preview handles and never splice through JSON or IDs.
            const essentials = { version, mediaId: s.mediaId, unsaved: info.unsaved, sheet, save: info.save, detail,
              meanLuma: summary.meanLuma, referenceRms: summary.referenceRms,
              unsavedVariants: summary.unsavedVariants?.map(({ name, mix, previewId, clips, meanLuma, referenceRms }) =>
                ({ name, mix, previewId, clips, meanLuma, referenceRms })) };
            body = JSON.stringify({ ...essentials, ...coverage });
            for (let n = coverage?.at.length ?? 0; body.length > limit && n >= 0; n--) {
              body = JSON.stringify({ ...essentials, at: coverage?.at.slice(0, n),
                atOmitted: coverage && n < coverage.at.length ? coverage.at.length - n : undefined });
            }
            if (body.length > limit) body = JSON.stringify({ detail, unsaved: info.unsaved, save: info.save, sheet,
              unsavedVariants: previews?.map(({ name, mix, previewId }) => ({ name, mix, previewId })) });
          }
        }
      }
      return { content: [{ type: "text", text: body }, ...images] };
    });

  tool("color_match",
    "Fit a grade to a reference. Select corresponding areas of a recording, image or edit on each side. For an attached still use attachmentId. For a saved Style still use styleGuideId and assetId. Areas select pixels for fitting, not masks. Predicted values are estimates. Nothing is saved.",
    { source: selection, reference: comparisonTarget,
      strengths: z.object({ brightness: amount, color: amount, saturation: amount }).strict().optional() },
    async ({ source, reference, strengths }, signal) => {
      const a = await read(source, signal);
      const b = await target(reference, signal, (!source.version || source.version === "head") ? a.info.version : undefined);
      return json({ source: a.info, reference: b.info,
        ...fitColor(a.pictures.map(p => p.sample), b.samples, strengths) });
    });

  tool("color_track",
    "Track a grading mask. Follow a textured patch in one shot. Returns editable grade mask keyframes in source seconds and 0–1 fractions. Check correlation and separation from the next match (margin). Inspect uncertain frames with matte:true. Nothing is saved.",
    { mediaId: id, times: z.array(second).min(2).max(24).describe("Increasing source seconds within a single shot."),
      area: box.describe("Box at the FIRST time, [left, top, right, bottom] in percent."),
      search: z.number().min(1).max(40).optional().describe("Search radius between samples, percent of long edge. Default 10.") },
    async ({ mediaId, times, area, search }, signal) => {
      if (times.some((t, i) => i && t - times[i - 1]! < .000001)) throw new Error("Use strictly increasing source times.");
      const { pictures } = await read({ mediaId, times }, signal);
      return json(trackColor(pictures.map(p => p.sample), area, search ?? 10));
    });
}
