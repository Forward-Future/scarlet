import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import baseCss from "../src/index.css?inline";
import simpleCss from "../src/simple.css?inline";
import workspaceCss from "../src/workspace.css?inline";
import reviewCss from "../src/pictureFirstReview.css?inline";

/** A single Review element can still wrap to many lines. Measure the rendered card at both player widths. */
export function checkEditCardLayout(card: string, menu: string) {
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${workspaceCss}\n${simpleCss}\n${reviewCss}</style><div data-workspace>${card}</div>${menu}`;
  const measure = `(() => {
    const card = document.querySelector('.edit-card');
    const rows = [...card.querySelectorAll('.edit-card-row')];
    const fits = [380, 992].map(width => {
      card.style.width = width + 'px';
      const heading = card.querySelector('.edit-card-heading');
      if (heading) {
        const text = card.querySelector('.edit-card-bar').getBoundingClientRect();
        const actions = card.querySelector('.edit-card-controls').getBoundingClientRect();
        if (width === 992 && (actions.left < text.right || card.offsetHeight > 82)) return false;
        if (width === 380 && actions.top < text.bottom) return false;
        if (heading.scrollWidth > heading.clientWidth) return false;
      }
      return rows.every(row => row.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(row).lineHeight)) + 1)
        && card.scrollHeight === card.clientHeight && card.scrollWidth === card.clientWidth;
    });
    const list = document.querySelector('.preference-options');
    list.style.maxHeight = '300px';
    const labels = [...list.querySelectorAll('.preference-option-label')].map(label => label.getBoundingClientRect());
    return { fits, separated: labels.every((box, i) => !i || box.top >= labels[i - 1].bottom) };
  })()`;
  const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 60_000,
  });
  expect(JSON.parse(output)).toEqual({ fits: [true, true], separated: true });
}
