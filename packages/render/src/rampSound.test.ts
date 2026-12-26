import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, sourceOffsetAt, type MediaClip, type Project, type TimeRange } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";

const SR = 48000;
let dir: string, project: Project;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-ramp-sound-"));
  const file = path.join(dir, "sweep.wav");
  // Beats over a gliding tone, so no two moments sound alike.
  await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `anoisesrc=r=${SR}:c=pink:a=0.4:seed=4:d=70`, "-f", "lavfi", "-i", `aevalsrc='0.2*sin(2*PI*(180+4*t)*t)':s=${SR}:d=70`,
    "-filter_complex", "[0]volume='exp(-9*mod(t,0.37))':eval=frame[a];[a][1]amix=2:normalize=0", "-ac", "2", "-c:a", "pcm_s16le", file]);
  project = createProject("Ramps", { sampleRate: SR, audioChannels: 2 });
  project.media.push({ id: "sweep", kind: "audio", name: "Sweep", path: file, duration: 70, hasAudio: true });
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

/** The filter graph for the sound of a clip that is `seconds` long and changes speed all the way, line by line. */
async function rampGraph(seconds: number, patch: Partial<MediaClip> = {}, joined?: TimeRange) {
  const ramp = { speed: 1, speedKeyframes: [{ time: 0, speed: 0.6, ease: "easeInOut" as const }, { time: seconds / 2, speed: 2.5, ease: "linear" as const }, { time: seconds, speed: 1, ease: "linear" as const }] };
  const timeline = emptyTimeline(project.id), range = joined ?? { start: 0, end: seconds };
  timeline.tracks[1]!.clips = [makeMediaClip("sweep", 1, 1 + sourceOffsetAt(ramp, seconds), 0, { ...ramp, ...patch })];
  const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, audioOnly: true, pictureOnly: false, indexedInputs: true,
    audioSamples: Math.round((range.end - range.start) * SR), audioJoined: joined });
  const file = graph.args[graph.args.findIndex(arg => arg.endsWith("filter_complex") || arg.endsWith("filter_complex_script")) + 1]!;
  return { ...graph, file, lines: (await fs.readFile(file, "utf8")).split(/;\s*/) };
}
const play = async (args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args, "-f", "f32le", "-"])).stdout;

/** What each label is made of: the filters, and the labels they take. */
function made(lines: string[]) {
  const from = new Map<string, { inputs: string[]; filters: string }>();
  for (const line of lines) {
    const [, inputs, filters, outputs] = /^((?:\[[^\]]+\])*)(.*?)((?:\[[^\]]+\])+)$/s.exec(line.trim())!;
    for (const label of outputs!.match(/\[[^\]]+\]/g)!) from.set(label, { inputs: inputs!.match(/\[[^\]]+\]/g) ?? [], filters: filters! });
  }
  return from;
}

it.each<[string, Partial<MediaClip>, TimeRange?]>([
  ["a ramp", {}],
  ["a ramp played backwards", { reverse: true }],
  ["a section inside a ramp", {}, { start: 2, end: 6 }],
])("plays %s exactly as when its slices were joined one after another", async (_, patch, joined) => {
  const graph = await rampGraph(9, patch, joined);
  try {
    const from = made(graph.lines), sound = await play(graph.args);
    // The slices in order, and how far each overlaps the next.
    const slices: string[] = [], overlaps: number[] = [], joins = new Set<string>();
    const walk = (label: string) => {
      const { inputs, filters } = from.get(label)!;
      if (filters.startsWith("acrossfade")) {
        joins.add(label);
        walk(inputs[0]!);
        overlaps.push(Number(/ns=(\d+)/.exec(filters)![1]));
        walk(inputs[1]!);
      } else if (filters === "apad") { joins.add(label); walk(inputs[0]!); }
      else slices.push(label);
    };
    const inner = new Set([...from.values()].filter(({ filters }) => filters.startsWith("acrossfade") || filters === "apad").flatMap(({ inputs }) => inputs));
    const [last, ...more] = [...from].filter(([label, { filters }]) => filters.startsWith("acrossfade") && !inner.has(label)).map(([label]) => label);
    expect(more).toEqual([]);
    walk(last!);
    expect(slices.length).toBeGreaterThan(40);
    const lines = graph.lines.filter(line => ![...joins].some(label => line.trim().endsWith(label)));
    let chain = slices[0]!, length = Number(/.*end_sample=(\d+)/s.exec(from.get(chain)!.filters)![1]);
    for (const [i, slice] of slices.slice(1).entries()) {
      length += Number(/.*end_sample=(\d+)/s.exec(from.get(slice)!.filters)![1]) - overlaps[i]!;
      const next = i === slices.length - 2 ? last! : `[chain${i}]`;
      lines.push(`${slice}apad[on${i}]`, `${chain}[on${i}]acrossfade=ns=${overlaps[i]},atrim=end_sample=${length}${next}`);
      chain = next;
    }
    await fs.writeFile(graph.file, lines.join(";\n"));
    const plain = await play(graph.args);
    expect(sound.length).toBe(Math.round(joined ? 4 * SR : 9 * SR) * 8);
    expect(plain.equals(sound)).toBe(true);
  } finally { await graph.cleanup(); }
});

it("hands each slice of a long ramp little more than it plays", async () => {
  const graph = await rampGraph(40);
  try {
    const from = made(graph.lines);
    const depth = (label: string): number => {
      const step = from.get(label);
      if (!step) return 0;
      return Number(step.filters.startsWith("acrossfade")) + Math.max(0, ...step.inputs.map(depth));
    };
    // 500 slices. In one chain, the first of them went through 499 joins, and each was handed the whole recording.
    expect([...from.values()].filter(({ filters }) => filters.startsWith("acrossfade"))).toHaveLength(499);
    expect(Math.max(...[...from.keys()].map(depth))).toBe(9);
    expect(Math.max(...graph.lines.map(line => Number(/asplit=(\d+)/.exec(line)?.[1] ?? 0)))).toBeLessThanOrEqual(40);
  } finally { await graph.cleanup(); }
});
