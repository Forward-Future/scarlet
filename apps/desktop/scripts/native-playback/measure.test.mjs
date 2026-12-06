import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const script = await readFile(new URL("measure.js", import.meta.url), "utf8");

// Run the same standalone script the private native window receives. Select frame
// zero deliberately. An unknown object URL has no frame parameter, and Number(null) is zero.
async function seek(mode) {
  let tick, selected, overlay, paints = 0, serial = 0;
  class TestURL extends URL { static createObjectURL() { return "blob:test-" + serial++; } }
  class Response { constructor(url) { this.url = url; } async blob() { return {}; } }
  const read = Response.prototype.blob, make = TestURL.createObjectURL;
  const rect = () => ({ width: 100, height: 50, left: 0, top: 0 });
  const still = src => ({ src, complete: true, naturalWidth: 100, isConnected: true, getBoundingClientRect: rect });
  const video = { closest() {}, pause() {}, currentTime: 0, buffered: { length: 0 }, paused: true,
    requestVideoFrameCallback(fn) { tick = fn; }, cancelVideoFrameCallback() {} };
  const parked = { ...video, closest: selector => selector.includes("[data-parked]") ? {} : null,
    requestVideoFrameCallback() { throw Error("Measured a parked comparison instead of the visible edit"); } };
  const monitor = { getBoundingClientRect: rect, querySelectorAll: () => mode === "parked" ? [parked, video] : [video],
    querySelector: s => s === ".monitor-load" ? overlay : selected };
  const track = { getBoundingClientRect: rect, getAttribute: key => key === "aria-valuemax" ? "10" : "0",
    dispatchEvent(e) {
      if (e.type === "pointerdown" && mode.startsWith("during-")) {
        present();
        if (mode === "during-replaced") present(frame + 1);
        if (mode === "during-seeking") video.seeking = true;
        if (mode === "during-moved") video.currentTime = 1;
      }
      if (e.type === "pointerup" && mode !== "during-held") paints = 1;
    } };
  const window = { __TAURI_INTERNALS__: { invoke: async () => ({ url: "test", token: "test" }) } };
  const frame = mode === "unknown" || mode.startsWith("during-") ? 0 : 12;
  const src = "https://example.invalid/versions/v/frame?frame=" + frame;
  const present = (index = frame) => {
    const now = performance.now();
    tick(now, { mediaTime: index / 25, expectedDisplayTime: now, presentationTime: now, presentedFrames: 1 });
  };
  vm.runInNewContext(script, {
    window, URL: TestURL, Response, location: { href: src }, navigator: {}, innerWidth: 100, innerHeight: 50,
    document: { querySelector: s => s === ".watch-monitor" ? monitor : track, hasFocus: () => false },
    performance, setTimeout, clearTimeout, cancelAnimationFrame: clearTimeout,
    PointerEvent: class { constructor(type, args) { Object.assign(this, { type }, args); } },
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ opacity: "1", visibility: "visible" }),
    requestAnimationFrame: cb => setTimeout(async () => {
      if (paints) {
        if (paints === 1) {
          const blob = await new Response(src).blob();
          selected = still(mode === "unknown" ? TestURL.createObjectURL({}) : mode === "direct" ? src : TestURL.createObjectURL(blob));
          if (mode === "overlay") {
            const lead = selected;
            selected = still("blob:old");
            overlay = { querySelector: s => s === ".monitor-load-still" && lead, getBoundingClientRect: rect };
          }
          if (mode === "covered") present();
          if (mode === "held" || mode === "covered") overlay = { querySelector: s => s === ".monitor-load-held" && {}, getBoundingClientRect: rect };
        }
        if (paints === 2) setTimeout(() => {
          selected = overlay = undefined;
          if (mode !== "covered") present();
        }, 10);
        paints++;
      }
      cb(performance.now());
    }, 5),
  });
  const result = await window.scarletPlaybackBench.run({ fps: 25, scrubTimes: [frame / 25], timeoutMs: 1500 });
  assert.equal(Response.prototype.blob, read);
  assert.equal(TestURL.createObjectURL, make);
  return result.scrub[0];
}

for (const mode of ["blob", "direct", "overlay"]) test("counts the matching " + mode + " still and waits for video before continuing", async () => {
  const row = await seek(mode);
  assert.equal(row.endpoint, "stillPaintEstimate");
  assert.equal(row.latencyMs, row.stillPaintMs);
  assert.equal(row.stillFrame, "12");
  assert.ok(row.videoLatencyMs > row.stillPaintMs);
});

for (const mode of ["unknown", "held"]) test("does not count a picture that is " + mode + " as the target frame", async () => {
  const row = await seek(mode);
  assert.equal(row.endpoint, "video");
  assert.equal(row.latencyMs, row.videoLatencyMs);
  assert.equal(row.stillPaintMs, null);
});

test("reports a later reveal when the matching video callback arrived under a held frame", async () => {
  const row = await seek("covered");
  assert.equal(row.endpoint, "videoRevealEstimate");
  assert.ok(row.latencyMs > row.videoLatencyMs);
  assert.equal(row.stillPaintMs, null);
});

test("measures the visible edit when a comparison video stays parked ahead of it", async () => {
  const row = await seek("parked");
  assert.ok(row.videoLatencyMs > 0);
  assert.equal(row.timedOut, false);
});

test("counts frame zero already visible on release without waiting for a duplicate callback", async () => {
  const row = await seek("during-held");
  assert.equal(row.timedOut, false);
  assert.equal(row.heldAtRelease, true);
  assert.equal(row.videoLatencyMs, 0);
  assert.equal(row.nearestFrameOffset, 0);
});

for (const mode of ["during-replaced", "during-seeking", "during-moved"]) test("waits for fresh evidence when " + mode, async () => {
  const row = await seek(mode);
  assert.equal(row.heldAtRelease, false);
  assert.ok(row.videoLatencyMs > 0);
});
