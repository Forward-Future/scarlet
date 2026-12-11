import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import baseCss from "../src/index.css?inline";
import deskCss from "../src/components/shell/project-desk.css?inline";
import gridCss from "../src/components/player/GridPreview.css?inline";

export function checkGridPreviewLayout(examples: { aspect: number; loading: string; markup: string }[]) {
  // A three-project grid puts a tall cell next to two short ones.
  const widths = [940, 360];
  const grids = examples.flatMap(({ aspect, loading, markup }) => {
    const cell = `<section class="project-monitor" data-aspect="${aspect}"><header>
      <button class="project-monitor-name"><span>Weekly interview</span><span class="project-activity-mark"></span><small>12 to review</small></button>
      <button class="btn-icon">↗</button><button class="project-tab-close">×</button>
    </header>${loading}<template>${markup}</template></section>`;
    return widths.map(width => `<div class="project-grid" data-count="3" style="width:${width}px;height:640px">${cell.repeat(3)}</div>`);
  });
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${deskCss}\n${gridCss}</style>${grids.join("")}`;
  const measure = `Array.from(document.querySelectorAll(".project-monitor"), cell => {
    const loading = cell.getBoundingClientRect().toJSON();
    cell.querySelector(".grid-preview").replaceWith(cell.querySelector("template").content);
    const rect = selector => cell.querySelector(selector).getBoundingClientRect().toJSON();
    return { loading, aspect: Number(cell.dataset.aspect), header: rect("header"), cell: cell.getBoundingClientRect().toJSON(),
      name: rect(".project-monitor-name > span"), expand: rect(".btn-icon"),
      picture: rect("video"), bar: rect(".grid-preview-controls"), track: rect("input") };
  })`;
  const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 90_000,
  });
  const layouts: { loading: DOMRect; aspect: number; header: DOMRect; name: DOMRect; expand: DOMRect; cell: DOMRect; picture: DOMRect; bar: DOMRect; track: DOMRect }[] = JSON.parse(output);
  expect(layouts).toHaveLength(examples.length * widths.length * 3);
  for (const { loading, aspect, header, name, expand, cell, picture, bar, track } of layouts) {
    const context = `${aspect} in a ${cell.width}×${cell.height} grid cell`;
    expect(loading, context).toEqual(cell);
    const height = Math.min((cell.width - 2) / aspect, cell.height - 2 - bar.height);
    expect(Math.abs(picture.height - height), context).toBeLessThanOrEqual(2);
    expect(Math.abs(picture.width - height * aspect), context).toBeLessThanOrEqual(2);
    expect(Math.abs(bar.top - picture.bottom), context).toBeLessThanOrEqual(1);
    expect(picture.height, context).toBeGreaterThan(0);
    expect(Math.abs(picture.top - cell.top - 1), context).toBeLessThanOrEqual(1);
    expect(name.width, context).toBeGreaterThan(42);
    expect(name.right, context).toBeLessThan(expand.left);
    expect(header.top, context).toBeGreaterThan(picture.top);
    expect(header.bottom, context).toBeLessThan(picture.bottom);
    expect(bar.bottom, context).toBeLessThanOrEqual(cell.bottom);
    expect(track.width, context).toBeGreaterThan(0);
    for (const box of [picture, bar, track]) {
      expect(box.left, context).toBeGreaterThanOrEqual(cell.left);
      expect(box.right, context).toBeLessThanOrEqual(cell.right);
    }
  }
}
