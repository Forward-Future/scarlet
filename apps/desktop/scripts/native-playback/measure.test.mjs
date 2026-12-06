import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const script = await readFile(new URL("measure.js", import.meta.url), "utf8");

// Run the same standalone script the private native window receives. Select frame
// zero deliberately. An unknown object URL has no frame parameter, and Number(null) is zero.
async function measure(mode, playback) {
  let tick, selected, overlay, paints = 0, serial = 0;
  class TestURL extends URL { static createObjectURL() { return "blob:test-" + serial++; } }
  class Response { constructor(url) { this.url = url; } async blob() { return {}; } }
  const read = Response.prototype.blob, make = TestURL.createObjectURL;
  const rect = () => ({ width: 100, height: 50, left: 0, top: 0 });
  const still = src => ({ src, complete: true, naturalWidth: 100, isConnected: true, getBoundingClientRect: rect });
  const video = Object.assign(new EventTarget(), {
    closest() {}, pause() {}, currentSrc: "blob:video", currentTime: 0, buffered: { length: 0 }, paused: true,
    requestVideoFrameCallback(fn) { tick = fn; }, cancelVideoFrameCallback() {},
    getVideoPlaybackQuality() { return this.paused ? { totalVideoFrames: 1, droppedVideoFrames: 0 } : { totalVideoFrames: 20, droppedVideoFrames: 7 }; },
  });
  const play = { click() {
    video.paused = false;
    const now = performance.now();
    playback.forEach(([index, presentedFrames, action], i) => {
      overlay = action === "covered" ? { querySelector: s => s === ".monitor-load-held" && {}, getBoundingClientRect: rect } : undefined;
      if (action === "seek") video.dispatchEvent(new Event("seeking"));
      if (action === "replace") video.currentSrc = "blob:other";
      if (action === "no-quality") delete video.getVideoPlaybackQuality;
      tick(now, { mediaTime: index / 25, presentedFrames, expectedDisplayTime: now + i * 30, presentationTime: action === "stale" ? now - 1000 : now });
    });
  } };
  const parked = { ...video, closest: selector => selector.includes("[data-parked]") ? {} : null,
    requestVideoFrameCallback() { throw Error("Measured a parked comparison instead of the visible edit"); } };
  const monitor = { getBoundingClientRect: rect, querySelectorAll: () => mode === "parked" ? [parked, video] : [video],
    querySelector: s => s === ".monitor-playback button" ? play : s === ".monitor-load" ? overlay : selected };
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
  const schedule = playback ? { playWindows: [{ start: frame / 25, seconds: 0.6 }] } : { scrubTimes: [frame / 25] };
  const result = await window.scarletPlaybackBench.run({ fps: 25, ...schedule, timeoutMs: 1500 });
  assert.equal(Response.prototype.blob, read);
  assert.equal(TestURL.createObjectURL, make);
  return playback ? result.sustained[0] : result.scrub[0];
}

for (const mode of ["blob", "direct", "overlay"]) test("counts the matching " + mode + " still and waits for video before continuing", async () => {
  const row = await measure(mode);
  assert.equal(row.endpoint, "stillPaintEstimate");
  assert.equal(row.latencyMs, row.stillPaintMs);
  assert.equal(row.stillFrame, "12");
  assert.ok(row.videoLatencyMs > row.stillPaintMs);
});

for (const mode of ["unknown", "held"]) test("does not count a picture that is " + mode + " as the target frame", async () => {
  const row = await measure(mode);
  assert.equal(row.endpoint, "video");
  assert.equal(row.latencyMs, row.videoLatencyMs);
  assert.equal(row.stillPaintMs, null);
});

test("reports a later reveal when the matching video callback arrived under a held frame", async () => {
  const row = await measure("covered");
  assert.equal(row.endpoint, "videoRevealEstimate");
  assert.ok(row.latencyMs > row.videoLatencyMs);
  assert.equal(row.stillPaintMs, null);
});

test("measures the visible edit when a comparison video stays parked ahead of it", async () => {
  const row = await measure("parked");
  assert.ok(row.videoLatencyMs > 0);
  assert.equal(row.timedOut, false);
});

test("counts frame zero already visible on release without waiting for a duplicate callback", async () => {
  const row = await measure("during-held");
  assert.equal(row.timedOut, false);
  assert.equal(row.heldAtRelease, true);
  assert.equal(row.videoLatencyMs, 0);
  assert.equal(row.nearestFrameOffset, 0);
});

for (const mode of ["during-replaced", "during-seeking", "during-moved"]) test("waits for fresh evidence when " + mode, async () => {
  const row = await measure(mode);
  assert.equal(row.heldAtRelease, false);
  assert.ok(row.videoLatencyMs > 0);
});

test("distinguishes actual motion, missing source frames, missed callbacks and native drops", async () => {
  const row = await measure("direct", [[12,100], [12,101], [13,102,"covered"], [16,105], [20,107], [27,114]]);
  assert.ok(Math.abs(row.firstMotionMs - row.firstPlaybackFrameMs - 90) < 0.01);
  assert.equal(row.sourceFrameIntervals, 15);
  assert.equal(row.missingSourceFrames, 2);
  assert.equal(row.skippedCallbacks, 9);
  assert.equal(row.total, 19);
  assert.equal(row.dropped, 7);
});

test("does not infer motion under a held picture or count an unobserved startup gap as loss", async () => {
  const row = await measure("direct", [[15,80,"covered"], [27,92,"covered"]]);
  assert.equal(row.firstMotionMs, null);
  assert.equal(row.sourceFrameIntervals, 12);
  assert.equal(row.missingSourceFrames, 0);
});

test("handles timestamp rounding without native quality counters", async () => {
  const row = await measure("direct", [[12.01,1], [27,16,"no-quality"]]);
  assert.equal(row.dropped, null);
  assert.equal(row.missingSourceFrames, 0);
  assert.equal(row.skippedCallbacks, 14);
});

for (const [reason, samples] of [
  ["a seek", [[12,1], [27,2,"seek"]]],
  ["a source change", [[12,1], [27,2,"replace"]]],
  ["a presentation counter reset", [[12,5], [27,1]]],
  ["nonuniform timestamps", [[12,1], [15.5,2], [27,3]]],
  ["a single observation", [[27,1]]],
  ["a stationary picture", [[27,1], [27,2]]],
]) test("leaves source counts unknown for " + reason, async () => {
  const row = await measure("direct", samples);
  assert.equal(row.missingSourceFrames, null);
  assert.equal(row.sourceFrameIntervals, null);
  assert.equal(row.skippedCallbacks, null);
});

test("ignores a late callback for a frame submitted before Play", async () => {
  const row = await measure("direct", [[14,10,"stale"], [12,11], [27,26]]);
  assert.ok(row.firstMotionMs > row.firstPlaybackFrameMs + 50);
  assert.equal(row.sourceFrameIntervals, 15);
});
