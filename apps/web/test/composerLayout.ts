import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import baseCss from "../src/index.css?inline";
import workspaceCss from "../src/workspace.css?inline";
import conversationsCss from "../src/pages/simple/conversations.css?inline";
import simpleCss from "../src/simple.css?inline";
import railCss from "../src/pages/simple/simpleWorkspace.css?inline";
import sidebarCss from "../src/pages/simple/pictureFirstSidebar.css?inline";

/** Measure the sidebar after each click with the desktop renderer's styles. */
export function checkComposerLayout(states: string[]) {
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${workspaceCss}\n${conversationsCss}\n${simpleCss}\n${railCss}\n${sidebarCss}</style>
    ${states.map(state => `<div data-workspace class="simple-workspace"><aside class="simple-rail" style="position:absolute;left:0;top:0;height:800px">${state}</aside></div>`).join("")}`;
  const measure = `[320, 510].map(width => Array.from(document.querySelectorAll(".simple-rail"), rail => {
    rail.style.width = width + "px";
    const rect = selector => rail.querySelector(selector).getBoundingClientRect();
    const box = rect(".composer-input"), field = rail.querySelector(".composer-input textarea");
    const text = field.getBoundingClientRect().top + parseFloat(getComputedStyle(field).paddingTop);
    const surface = rail.querySelector(".composer-box");
    const inset = text - surface.getBoundingClientRect().top - parseFloat(getComputedStyle(surface).borderTopWidth);
    const point = selector => {
      const { left, top } = rect(selector);
      return { left, top };
    };
    const target = rail.querySelector(".composer-picked-target .composer-aim-time");
    const rangeLeft = target?.textContent.includes("–") ? target.getBoundingClientRect().left : null;
    const title = rail.querySelector(".composer-input > .composer-aim-line");
    const dock = rail.querySelector(".simple-thread > .composer-dock");
    const divider = dock && {
      line: getComputedStyle(dock).borderTopWidth,
      gap: box.top - dock.getBoundingClientRect().top - dock.clientTop,
    };
    return { rangeLeft, divider, layout: {
      top: box.top, bottom: box.bottom, left: box.left, width: box.width, inset, text,
      titleOffset: title ? title.getBoundingClientRect().top - box.top : 0,
      send: point(".composer-send"), mic: point(".mic-ready"), attach: point(".composer-attach"),
    } };
  }))`;
  const result = execFileSync("xcrun", ["swift", join(import.meta.dirname, "measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 60_000,
  });
  for (const states of JSON.parse(result)) {
    const first = states[0].layout;
    expect(first.bottom).toBe(788);
    expect(first.inset).toBe(10);
    const rangeStarts = new Set<number>();
    for (const { rangeLeft, divider, layout } of states) {
      if (divider) expect(divider).toEqual({ line: "1px", gap: 12 });
      expect(layout).toEqual(first);
      if (rangeLeft !== null) rangeStarts.add(rangeLeft);
    }
    expect(rangeStarts.size).toBeLessThanOrEqual(1);
  }
}
