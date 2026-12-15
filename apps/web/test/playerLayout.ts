import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import baseCss from "../src/index.css?inline";
import workspaceCss from "../src/workspace.css?inline";
import simpleCss from "../src/simple.css?inline";
import reviewCss from "../src/components/review/ReviewBar.css?inline";
import scrubberCss from "../src/pages/simple/pictureFirstScrubber.css?inline";
import pictureCss from "../src/pages/simple/pictureFirst.css?inline";

type PlayerExample = { aspect: number; markup: string; expanded?: boolean };

/** Measure each rendered player in macOS WebKit. Happy DOM cannot resolve CSS grid, aspect ratios or container units. */
export function checkPlayerLayout(examples: PlayerExample[]) {
  // Give each size its own stage so a measurement never depends on reflow after resizing another case.
  const stages = examples.flatMap(({ aspect, markup, expanded }) =>
    (expanded ? ["fullscreen"] : ["tall", "wide", "short"]).map(shape =>
      `<div data-workspace class="workspace-stage simple-stage" data-shape="${shape}" data-aspect="${aspect}">${markup}</div>`));
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${workspaceCss}\n${simpleCss}\n${reviewCss}\n${scrubberCss}\n${pictureCss}
      [data-shape] { position: absolute; top: 0; left: 0; }
      [data-shape=tall] { width: 800px; height: 780px; }
      [data-shape=wide] { width: 1050px; height: 480px; }
      [data-shape=short] { width: 900px; height: 340px; }
      [data-shape=fullscreen] { width: 1050px; height: 640px; }
      [data-shape=fullscreen] .cut-preview[data-expanded="true"] { position: absolute; }
      [data-measuring] { z-index: 1; }
    </style>${stages.join("")}`;
  const measure = `(() => {
    const layouts = [];
    for (const stage of document.querySelectorAll("[data-shape]")) {
      stage.setAttribute("data-measuring", "");
      const { width, height } = stage.getBoundingClientRect();
      // The short fixture is below the window minimum, so the player can scroll to keep the controls usable.
      if (stage.dataset.shape === "short") {
        const preview = stage.querySelector(".cut-preview");
        preview.scrollTop = preview.scrollHeight;
      }
      const monitorElement = stage.querySelector(".watch-monitor");
      const playbackElement = stage.querySelector(".monitor-playback");
      const controlsElement = stage.querySelector(".monitor-controls");
      const rect = selector => stage.querySelector(selector).getBoundingClientRect();
      const viewport = rect(".watch-viewport"), monitor = rect(".watch-monitor"), picture = rect(".video-frame");
      // First hover can precede the decoder. Measure the same card before and after a frame arrives.
      const tip = stage.querySelector(".review-bar .scrub-preview");
      let preview;
      if (tip) {
        tip.hidden = false;
        const waiting = tip.getBoundingClientRect();
        const canvas = tip.querySelector("canvas");
        canvas.width = 320;
        canvas.height = Math.round(320 / Number(stage.dataset.aspect));
        canvas.hidden = false;
        preview = { waiting: waiting.toJSON(), ready: tip.getBoundingClientRect().toJSON() };
      }
      layouts.push({ aspect: Number(stage.dataset.aspect), shape: stage.dataset.shape, width, height,
        viewport: viewport.toJSON(), monitor: monitor.toJSON(), picture: picture.toJSON(),
        review: stage.querySelector(".review-bar")?.getBoundingClientRect().toJSON(), preview,
        basic: !!stage.querySelector(".review-bar[data-basic]"), raw: !!stage.querySelector(".monitor-source"),
        rail: stage.querySelector(".review-bar-slider")?.getBoundingClientRect().toJSON(),
        surface: rect(".video-surface").toJSON(),
        background: getComputedStyle(monitorElement).backgroundColor,
        playbackOpacity: getComputedStyle(playbackElement).opacity,
        controlsOpacity: getComputedStyle(controlsElement).opacity,
        transportTop: rect(".cut-transport").top, timelineBottom: rect(".timeline-panel").bottom,
        playback: playbackElement.getBoundingClientRect().toJSON(),
        controls: controlsElement.getBoundingClientRect().toJSON() });
      stage.removeAttribute("data-measuring");
    }
    return layouts;
  })()`;
  const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 90_000,
  });
  const layouts: { aspect: number; shape: string; width: number; height: number; viewport: DOMRect; monitor: DOMRect;
    picture: DOMRect; review?: DOMRect; basic: boolean; raw: boolean; rail?: DOMRect; surface: DOMRect; background: string; playbackOpacity: string; controlsOpacity: string;
    preview?: { waiting: DOMRect; ready: DOMRect };
    transportTop: number; timelineBottom: number; playback: DOMRect; controls: DOMRect }[] = JSON.parse(output);
  expect(layouts).toHaveLength(stages.length);
  for (const layout of layouts) {
    const { aspect, shape, width, height, viewport, monitor, picture, review, surface, playback, controls } = layout;
    const context = `${shape} aspect ${aspect} in a ${width}×${height} stage (viewport ${viewport.width}×${viewport.height})`;
    // Layout rounds fractional CSS pixels.
    const near = (actual: number, expected: number, dimension: string) =>
      expect(Math.abs(actual - expected), `${context}: ${dimension} (${actual}, expected ${expected})`).toBeLessThanOrEqual(2);
    expect(viewport.height, context).toBeGreaterThan(0);
    if (shape === "fullscreen") {
      near(monitor.width, width, "fullscreen monitor width");
      expect(layout.basic, context).toBe(true);
      near(monitor.height + review!.height, height, "fullscreen monitor and scrubber height");
      near(review!.top, picture.bottom, "fullscreen scrubber flush with picture");
      near(layout.rail!.left, picture.left, "fullscreen scrubber left edge");
      near(layout.rail!.right, picture.right, "fullscreen scrubber right edge");
      expect(layout.rail!.bottom, context).toBeLessThanOrEqual(height + 1);
      // Fullscreen overlays play and controls inside the bottom corners of the picture.
      expect(playback.bottom, context).toBeLessThanOrEqual(monitor.bottom);
      expect(controls.bottom, context).toBeLessThanOrEqual(monitor.bottom);
      // When the picture is too narrow, the controls share the surrounding black bars.
      const controlsWidth = Math.max(picture.width, layout.raw ? 480 : 360);
      const inset = 10 + Math.max(0, (width - controlsWidth) / 2);
      near(playback.left, inset, "fullscreen playback left inset");
      near(width - controls.right, inset, "fullscreen controls right inset");
      near(picture.bottom - playback.bottom, 10, "fullscreen playback bottom inset");
      near(picture.bottom - controls.bottom, 10, "fullscreen controls bottom inset");
      expect(playback.right, context).toBeLessThan(controls.left);
      continue;
    }
    const controlsGap = layout.basic ? 2 : 8;
    const availableHeight = viewport.height - 34 - controlsGap - (review?.height ?? 0);
    const fittedWidth = Math.min(viewport.width, availableHeight * aspect);
    const fittedHeight = fittedWidth / aspect;
    near(monitor.width, fittedWidth, "monitor width");
    near(monitor.height, fittedHeight, "monitor height");
    near(picture.width, fittedWidth, "picture width");
    near(picture.height, fittedHeight, "picture height");
    near(picture.width, Math.min(surface.width, surface.height * aspect), "picture fits surface");
    near(picture.x + picture.width / 2, viewport.x + viewport.width / 2, "picture center x");
    if (review) {
      near(review.top, picture.bottom, "review bar flush with the picture");
      near(review.height, layout.basic ? 16 : 64, "scrubber height");
      near(review.width, picture.width, "review bar fits the picture");
      near(layout.rail!.left, picture.left, "scrubbing starts at the left edge of the picture");
      near(layout.rail!.right, picture.right, "scrubbing ends at the right edge of the picture");
      const { waiting, ready } = layout.preview!;
      expect(ready.height, context).toBeGreaterThan(60);
      near(waiting.top, ready.top, "hover frame stays put while loading");
      near(waiting.height, ready.height, "hover frame reserves its full height");
    }
    // The video + controls unit is vertically centered inside the viewport.
    near(picture.top - viewport.top, viewport.bottom - controls.bottom, "vertical centering of video + controls");
    near(layout.timelineBottom, height, "timeline docked to the bottom of the window");
    expect(layout.transportTop - controls.bottom, `${context}: clearance below controls`).toBeGreaterThanOrEqual(7);
    // The picture floats: no monitor box backing behind it.
    const [, , , opacity = 1] = layout.background.match(/[\d.]+/g)!.map(Number);
    expect(opacity, `${context}: no monitor backing`).toBe(0);
    // Play, playback speed and full screen sit just below the video window, visible without hover and never overlapping.
    expect(Number(layout.playbackOpacity), `${context}: playback visible`).toBe(1);
    expect(Number(layout.controlsOpacity), `${context}: controls visible`).toBe(1);
    near(playback.top - (review ?? picture).bottom, controlsGap, "playback gap");
    near(controls.top - (review ?? picture).bottom, controlsGap, "controls gap");
    expect(playback.bottom, `${context}: playback above timeline`).toBeLessThanOrEqual(viewport.bottom + 1);
    expect(controls.bottom, `${context}: controls above timeline`).toBeLessThanOrEqual(viewport.bottom + 1);
    expect(playback.right, `${context}: play and speed/fullscreen never overlap`).toBeLessThan(controls.left);
    if (picture.width > (layout.raw ? 340 : 150)) {
      // The icons stand on the picture's edges, with the room to press around them outside it.
      const outset = picture.width > 340 ? 12 : 0;
      near(playback.left, picture.left - outset, "play icon aligned with video left edge");
      near(controls.right, picture.right + outset, "full screen icon aligned with video right edge");
    }
  }
}
