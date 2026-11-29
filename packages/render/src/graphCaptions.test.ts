import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createProject, emptyTimeline } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "./exec.js";

// No font file anywhere: drawtext is left to find the family by name.
vi.mock("./fonts.js", () => ({ resolveFontFile: () => undefined }));
const { buildCaptionDrawtexts } = await import("./graphCaptions.js");

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("names a caption's weight with its family, escaped for both of FFmpeg's parsers, when there is no font file", async () => {
  const project = createProject("Captions", { width: 320, height: 180, fps: 30, aspect: "16:9" });
  const timeline = emptyTimeline(project.id);
  timeline.tracks.push({
    id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false,
    captionStyle: { fontFamily: "Inter", fontWeight: "bold" },
    clips: [{ id: "c1", kind: "caption", timelineIn: 0, timelineOut: 1, text: "Hello", enabled: true }],
  });
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-cap-font-")));
  dirs.push(tmp);
  const warnings: string[] = [];
  const [drawtext] = await buildCaptionDrawtexts({
    timeline, range: { start: 0, end: 1 }, settings: project.settings, width: 320, height: 180, fps: 30, sampleRate: 48000, tmp, fontOpts: {}, warn: m => warnings.push(m),
  });
  // The graph's parser takes one level off, drawtext's own the other: `Inter:style=Bold` reaches fontconfig whole.
  expect(drawtext).toContain(String.raw`drawtext=font=Inter\\:style=Bold:`);
  expect(warnings).toEqual(['no font file found for "Inter"; relying on fontconfig']);
  // FFmpeg reads it as one option. Before, drawtext was handed an option `style` it doesn't have, and the render failed.
  const { stderr } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=0.04",
    "-vf", drawtext!, "-frames:v", "1", "-f", "null", "-"]).catch((error: { stderr?: string }) => ({ stderr: error.stderr ?? String(error) }));
  expect(stderr).not.toMatch(/Option not found/);
});
