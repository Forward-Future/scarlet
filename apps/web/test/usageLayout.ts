import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import baseCss from "../src/index.css?inline";
import workspaceCss from "../src/pages/simple/simpleWorkspace.css?inline";

/** WebKit can measure sticky positioning and scrolling, which Happy DOM doesn't implement. */
export function checkUsageLayout(markup: string) {
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${workspaceCss}</style>
    <div data-workspace><div style="position:relative;width:320px;height:54px">${markup}</div></div>`;
  const measure = `(() => {
    const list = document.querySelector('[aria-label="Request history"]');
    const panel = document.querySelector('[role="dialog"][aria-label="Project usage"]');
    const link = document.querySelector('.project-usage-link');
    const body = list.querySelector('tbody');
    while (body.rows.length < 100) body.append(body.rows[0].cloneNode(true));
    const pinned = () => Array.from(document.querySelectorAll('dd, .project-usage-footer'), el => el.getBoundingClientRect().top);
    const before = pinned();
    list.scrollTop = list.scrollHeight;
    const last = body.rows[99].getBoundingClientRect();
    const box = panel.getBoundingClientRect();
    return {
      before, after: pinned(), scroll: list.scrollTop,
      lastVisible: last.bottom <= list.getBoundingClientRect().bottom,
      inViewport: box.left >= 0 && box.right <= window.innerWidth,
      linkUnderline: link ? getComputedStyle(link).textDecorationLine : null,
    };
  })()`;
  const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 60_000,
  });
  const result = JSON.parse(output);
  expect(result.scroll).toBeGreaterThan(0);
  expect(result.lastVisible).toBe(true);
  expect(result.inViewport).toBe(true);
  expect(result.linkUnderline).toBe("none");
  expect(result.before.length).toBeGreaterThanOrEqual(3);
  expect(result.after).toEqual(result.before);
}
