import { describe, expect, it } from "vitest";
import { createProject, makeMediaClip } from "./builders.js";
import type { HandoffSource } from "./handoff.js";
import { premiereMotion } from "./premiereMotion.js";
import { ColorClip, Transform, type MediaClip } from "./timelineSchema.js";

const settings = createProject("Demo", { width: 1920, height: 1080 }).settings;
const source: HandoffSource = {
  url: "file:///camera.mov", fileName: "camera.mov", hasVideo: true, hasAudio: true,
  width: 3840, height: 2160, duration: 3600,
};
const rate = { num: 30, den: 1 };
const exportMotion = (changes: Partial<MediaClip> = {}, media = source) =>
  premiereMotion(makeMediaClip("camera", 10, 14, 88, changes), media, settings, 300, rate);

function parameter(xml: string, id: string) {
  return xml.split(`<parameterid>${id}</parameterid>`)[1]!.split("</parameter>")[0]!;
}

describe("Premiere Basic Motion", () => {
  it("fits native pixels to the sequence even when a clip has no explicit transform", () => {
    const xml = exportMotion();
    expect(xml).toContain("<effectid>basic</effectid>");
    expect(parameter(xml, "scale")).toContain("<value>50</value>");
    expect(xml).not.toContain("<keyframe>");
    const portrait = exportMotion({}, { ...source, width: 1080, height: 1920, still: true });
    expect(parameter(portrait, "scale")).toContain("<value>56.25</value>");
  });

  it("converts a reframe to source-relative offsets and keeps clockwise rotation", () => {
    const xml = exportMotion({ transform: Transform.parse({ scale: 1.5, rotation: 20, x: 0.25, y: -0.1 }) });
    expect(parameter(xml, "scale")).toContain("<value>75</value>");
    expect(parameter(xml, "center")).toContain("<value><horiz>0.125</horiz><vert>-0.05</vert></value>");
    expect(parameter(xml, "rotation")).toContain("<value>20</value>");
  });

  it("places editable zoom and pan keys on the trimmed shot's frame clock, skipping mask-only keys", () => {
    const clip = makeMediaClip("camera", 10, 15, 88, { keyframes: [
      { time: 4, ease: "linear", transform: { scale: 1.4, x: 0.1 } },
      { time: 2, ease: "linear", transform: {}, mask: { progress: 0.5 } },
      { time: 0, ease: "linear", transform: { scale: 1, x: -0.1 } },
    ] });
    const xml = premiereMotion(clip, source, settings, 240, { num: 24000, den: 1001 });
    const scale = parameter(xml, "scale");
    expect(scale).toContain("<keyframe><when>240</when><value>50</value></keyframe>");
    expect(scale).toContain("<keyframe><when>336</when><value>70</value></keyframe>");
    expect(scale.match(/<keyframe>/g)).toHaveLength(2);
    expect(parameter(xml, "center")).toContain("<when>336</when><value><horiz>0.05</horiz><vert>0</vert></value>");
    expect(parameter(xml, "rotation")).not.toContain("<keyframe>");
  });

  it("samples the original move at both edges of a trim and keeps holds until the frame before a jump", () => {
    const xml = exportMotion({ keyframes: [
      { time: -1, transform: { scale: 1 }, ease: "easeIn" },
      { time: 1, transform: { scale: 2 }, ease: "hold" },
      { time: 2, transform: { scale: 1.5 }, ease: "linear" },
      { time: 6, transform: { scale: 2.5 }, ease: "linear" },
    ] });
    const scale = parameter(xml, "scale");
    expect(scale).toContain("<when>300</when><value>62.5</value>");
    expect(scale).toContain("<when>315</when><value>78.125</value>");
    expect(scale).toContain("<when>359</when><value>100</value>");
    expect(scale).toContain("<when>360</when><value>75</value>");
    expect(scale).toContain("<when>420</when><value>100</value>");
    const frames = [...scale.matchAll(/<when>(\d+)<\/when>/g)].map(m => Number(m[1]));
    expect(frames).toEqual([...new Set(frames)].sort((a, b) => a - b));
    expect([frames[0], frames.at(-1)]).toEqual([300, 420]);
  });

  it("uses the last pose on a shared frame and never writes non-finite numbers", () => {
    const xml = exportMotion({ keyframes: [
      { time: 0, transform: { scale: 1 }, ease: "linear" },
      { time: 0.001, transform: { scale: 1.25 }, ease: "linear" },
      { time: 1, transform: { scale: 1.5, rotation: Infinity }, ease: "linear" },
    ] }, { ...source, width: 0, height: undefined });
    expect(xml).not.toMatch(/NaN|Infinity|undefined/);
    expect(parameter(xml, "scale")).toContain("<when>300</when><value>125</value>");
    expect(parameter(xml, "scale").match(/<when>300<\/when>/g)).toHaveLength(1);
  });
});

describe("Premiere opacity", () => {
  it("keeps translucent pictures and color cards at their own static opacity", () => {
    expect(exportMotion()).not.toContain("<effectid>opacity</effectid>");
    for (const opacity of [0, 0.42]) {
      const xml = exportMotion({ opacity });
      expect(parameter(xml, "opacity")).toContain(`<value>${100 * opacity}</value>`);
      expect(parameter(xml, "opacity")).not.toContain("<keyframe>");
    }
    const card = ColorClip.parse({ id: "card", kind: "color", timelineIn: 1, timelineOut: 2, opacity: 0.25 });
    const xml = premiereMotion(card, { ...source, still: true }, settings, 0, rate, 30);
    expect(parameter(xml, "opacity")).toContain("<value>25</value>");
  });

  it("fades to the clip's opacity and back on its actual rounded in/out frames", () => {
    const clip = makeMediaClip("camera", 10, 14, 0, { opacity: 0.6, videoFadeIn: 0.5, videoFadeOut: 1 });
    const xml = premiereMotion(clip, source, settings, 300, rate, 419);
    const opacity = parameter(xml, "opacity");
    expect(opacity.replace(/<keyframe>.*?<\/keyframe>/g, "")).not.toContain("<value>");
    expect([...opacity.matchAll(/<when>(\d+)<\/when><value>([\d.]+)<\/value>/g)].map(m => m.slice(1).map(Number)))
      .toEqual([[300, 0], [315, 60], [389, 60], [419, 0]]);
  });

  it("keeps sub-frame fades from flattening the visible middle of a clip", () => {
    const xml = exportMotion({ videoFadeIn: 0.001, videoFadeOut: 0.001 });
    const opacity = parameter(xml, "opacity");
    expect(opacity).toContain("<when>301</when><value>100</value>");
    expect(opacity).toContain("<when>419</when><value>100</value>");
    expect(opacity.match(/<keyframe>/g)).toHaveLength(4);
  });

  it("multiplies overlapping fades without duplicate keys or keys outside the shot", () => {
    const xml = exportMotion({ videoFadeIn: 4, videoFadeOut: 4, opacity: 0.8 });
    const opacity = parameter(xml, "opacity");
    expect(opacity).toContain("<when>360</when><value>20</value>");
    const frames = [...opacity.matchAll(/<when>(\d+)<\/when>/g)].map(m => Number(m[1]));
    expect(frames).toEqual([...new Set(frames)].sort((a, b) => a - b));
    expect([frames[0], frames.at(-1)]).toEqual([300, 420]);
  });
});
