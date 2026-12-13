/** Premiere's Final Cut Pro 7 XML importer reads editable transforms as a Basic Motion filter. */
import { eased } from "./easing.js";
import type { ExactRate, HandoffSource } from "./handoff.js";
import { firstIndexBy } from "./intervals.js";
import type { Project } from "./projectSchema.js";
import { clipDuration } from "./time.js";
import type { ColorClip, MediaClip, Transform } from "./timelineSchema.js";

type Pose = Pick<Transform, "x" | "y" | "scale" | "rotation">;

const finite = (n: number | undefined, fallback: number) => n !== undefined && Number.isFinite(n) ? n : fallback;
const numberText = (n: number, min: number, max: number) => String(Number(Math.max(min, Math.min(max, finite(n, 0))).toFixed(8)));

/** The renderer holds the first and last pose. A trim can leave a key outside either edge of the clip. */
function motionSamples(clip: MediaClip | ColorClip, fps: number, span: number) {
  const base = clip.transform;
  const pose = (tf?: Partial<Pose>): Pose => ({
    x: finite(tf?.x, finite(base?.x, 0)), y: finite(tf?.y, finite(base?.y, 0)),
    scale: finite(tf?.scale, finite(base?.scale, 1)), rotation: finite(tf?.rotation, finite(base?.rotation, 0)),
  });
  // A pure mask key doesn't interrupt a zoom. A partial transform uses the clip's base for omitted properties.
  if (clip.kind === "color") return [{ frame: 0, pose: pose() }];
  const keys = (clip.keyframes ?? []).filter(k => Number.isFinite(k.time) && (!k.mask || Object.keys(k.transform).length))
    .map(k => ({ time: k.time, ease: k.ease, ...pose(k.transform) })).sort((a, b) => a.time - b.time);
  if (keys.length < 2) return [{ frame: 0, pose: keys[0] ?? pose() }];

  const duration = clipDuration(clip);
  const frameAt = (time: number) => time >= duration ? span : Math.min(span, Math.round(time * fps));
  const times = new Map<number, number>();
  for (const [i, key] of keys.entries()) {
    const time = Math.min(duration, Math.max(0, key.time));
    const frame = frameAt(time);
    const previous = keys[i - 1];
    if (previous && previous.time < duration && key.time > 0 && previous.ease !== "linear") {
      const start = frameAt(Math.max(0, previous.time));
      // Sample easing in short straight segments. A hold jumps on the next key's frame.
      if (previous.ease === "hold") {
        if (frame - start > 1) times.set(frame - 1, (frame - 1) / fps);
      } else {
        const steps = Math.min(16, frame - start);
        for (let j = 1; j < steps; j++) {
          const at = start + Math.round(j * (frame - start) / steps);
          times.set(at, at / fps);
        }
      }
    }
    times.set(frame, time);
  }
  return [...times].map(([frame, time]) => {
    const next = firstIndexBy(keys, k => k.time > time);
    if (next === 0 || next === keys.length) return { frame, pose: next ? keys.at(-1)! : keys[0]! };
    const a = keys[next - 1]!, b = keys[next]!;
    const progress = eased(a.ease, (time - a.time) / (b.time - a.time));
    const at = (p: keyof Pose) => a[p] + (b[p] - a[p]) * progress;
    return { frame, pose: { x: at("x"), y: at("y"), rotation: at("rotation"), scale: at("scale") } };
  });
}

/** One key on each side of a linear fade. Where fades overlap the two ramps multiply. */
export function premiereFade(span: number, fadeIn: number, fadeOut: number) {
  const up = Math.min(span, fadeIn), down = Math.max(0, span - fadeOut);
  const frames = new Set([0, up, down, span]);
  const steps = Math.min(16, up - down);
  for (let i = 1; i < steps; i++) frames.add(down + Math.round(i * (up - down) / steps));
  const at = (frame: number) => {
    const rise = fadeIn ? Math.min(1, frame / fadeIn) : 1;
    const fall = fadeOut ? Math.min(1, (span - frame) / fadeOut) : 1;
    return rise * fall;
  };
  return { frames, at };
}

function opacitySamples(clip: MediaClip | ColorClip, fps: number, span: number) {
  const alpha = finite(clip.opacity, 1);
  const fadeFrames = (seconds: number) => seconds > 0 ? Math.max(1, Math.round(seconds * fps)) : 0;
  const fadeIn = clip.kind === "media" ? fadeFrames(clip.videoFadeIn) : 0;
  const fadeOut = clip.kind === "media" ? fadeFrames(clip.videoFadeOut) : 0;
  if (alpha === 1 && !fadeIn && !fadeOut) return [];
  const fade = premiereFade(span, fadeIn, fadeOut);
  return [...fade.frames].sort((a, b) => a - b).map(frame => ({
    frame, value: numberText(100 * alpha * fade.at(frame), 0, 100),
  }));
}

function filter(id: string, name: string, parameters: string) {
  return `<filter><effect><name>${name}</name><effectid>${id}</effectid><effectcategory>motion</effectcategory>` +
    `<effecttype>motion</effecttype><mediatype>video</mediatype><pproBypass>false</pproBypass>${parameters}</effect></filter>`;
}

/** The in/out frames and rate use the clipitem's clock, before the file's starting timecode is applied. */
export function premiereMotion(
  clip: MediaClip | ColorClip, source: HandoffSource, settings: Project["settings"], inFrame: number, rate: ExactRate, outFrame?: number,
): string {
  const fps = rate.num / rate.den;
  const span = outFrame === undefined ? Math.max(1, Math.round(clipDuration(clip) * fps)) : outFrame - inFrame;
  if (!Number.isSafeInteger(inFrame) || !Number.isSafeInteger(span) || span <= 0 || !Number.isFinite(fps) || fps <= 0) return "";
  // Premiere measures scale against native pixels and center offsets in source widths and heights.
  // Scarlet scales from a contained fit and measures offsets against the canvas.
  const width = finite(source.width, 0), height = finite(source.height, 0);
  const dx = width > 0 ? settings.width / width : 1;
  const dy = height > 0 ? settings.height / height : 1;
  const fit = 100 * Math.min(dx, dy);
  const samples = motionSamples(clip, fps, span);
  const poses = (format: (p: Pose) => string) => samples.map(({ frame, pose }) => ({ frame, value: format(pose) }));
  function parameter(id: string, name: string, points: { frame: number; value: string }[], limits?: [number, number]) {
    const range = limits ? `<valuemin>${limits[0]}</valuemin><valuemax>${limits[1]}</valuemax>` : "";
    const content = points.every(p => p.value === points[0]!.value)
      ? `<value>${points[0]!.value}</value>`
      : points.map(({ frame, value }) => `<keyframe><when>${inFrame + frame}</when><value>${value}</value></keyframe>`).join("");
    return `<parameter authoringApp="PremierePro"><parameterid>${id}</parameterid><name>${name}</name>${range}${content}</parameter>`;
  }
  const scale = parameter("scale", "Scale", poses(p => numberText(p.scale * fit, 0, 1000)), [0, 1000]);
  const rotate = parameter("rotation", "Rotation", poses(p => numberText(p.rotation, -8640, 8640)), [-8640, 8640]);
  const center = parameter("center", "Center", poses(p =>
    `<horiz>${numberText(p.x * dx, -100, 100)}</horiz><vert>${numberText(p.y * dy, -100, 100)}</vert>`));
  const opacity = opacitySamples(clip, fps, span);
  return filter("basic", "Basic Motion", scale + rotate + center) +
    (opacity.length ? filter("opacity", "Opacity", parameter("opacity", "opacity", opacity, [0, 100])) : "");
}
