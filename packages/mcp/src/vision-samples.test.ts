import { expect, it } from "vitest";
import { sampleFrames, samplePage, visionSamples } from "./vision-samples.js";

it.each([24, 30, 60, 30000 / 1001, 24000 / 1001])("pages the entire native %f fps grid without losing or repeating a frame", sourceFps => {
  const times = [];
  let from = 0;
  while (from < 2) {
    const page = samplePage({ from, to: 2, sourceFps, checkDuration: 2 });
    expect(page.times.length).toBeLessThanOrEqual(12);
    expect(page.until).toBeGreaterThan(from);
    times.push(...page.times);
    from = page.until;
  }
  expect(times).toEqual(Array.from({ length: Math.ceil(2 * sourceFps) }, (_, i) => i / sourceFps));
});

it("keeps an off-grid start, an exclusive end and the same sparse rate near the end of a long check", () => {
  const native = samplePage({ from: 3.015, to: 3.125, sourceFps: 24, checkDuration: 30, fps: "source" });
  expect(native.times).toEqual([3.015, 73 / 24, 74 / 24]);
  expect(samplePage({ from: 8, to: 10, sourceFps: 60, checkDuration: 10 }).times).toEqual([8, 9]);
  expect(samplePage({ from: 0, to: 100, fps: 0.25, checkDuration: 100 })).toMatchObject({ until: 8, times: [0, 4] });
  expect(samplePage({ from: 0, to: 1, sourceFps: 24, checkDuration: 1, fps: 6 }).times).toEqual([0, 1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6]);
});

it("does not report a delivered page when any frame is missing", async () => {
  let delivered = false;
  await expect(visionSamples({ mediaId: "m" }, { from: 0, to: 1, checkDuration: 1, sourceFps: 24 },
    times => sampleFrames(times, async (_, i) => i === 5 ? "" : "jpeg"),
    async () => "sound", async () => { delivered = true; })).rejects.toThrow("No frame");
  expect(delivered).toBe(false);
});
