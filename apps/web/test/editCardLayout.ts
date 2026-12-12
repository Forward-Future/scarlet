import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import baseCss from "../src/index.css?inline";
import simpleCss from "../src/simple.css?inline";
import workspaceCss from "../src/workspace.css?inline";
import reviewCss from "../src/pictureFirstReview.css?inline";

/** A single Review element can still wrap to many lines. Measure the rendered card at both player widths. */
export function checkEditCardLayout(card: string, menu: string) {
  // Give each fixture its final width before WebKit resolves the container queries.
  const examples = [380, 992].map(width =>
    `<div data-workspace data-width="${width}" style="width: ${width}px">${card}</div>`).join("");
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${workspaceCss}\n${simpleCss}\n${reviewCss}</style>${examples}${menu}`;
  const measure = `(() => {
    const failures = [];
    // WebKit can round a fractional box up for scrollWidth and down for clientWidth.
    // Check the edges of the actual controls too, so an overflowing button still fails.
    for (const width of [380, 992]) {
      const card = document.querySelector('[data-width="' + width + '"] .edit-card');
      const rows = card.querySelectorAll('.edit-card-row');
      const check = (ok, reason, size) => { if (!ok) failures.push({width, reason, size}); };
      const rect = card.getBoundingClientRect();
      check(card.offsetWidth === width, 'card width', card.offsetWidth);
      const heading = card.querySelector('.edit-card-heading');
      if (heading) {
        const text = card.querySelector('.edit-card-bar').getBoundingClientRect();
        const actions = card.querySelector('.edit-card-controls').getBoundingClientRect();
        if (width === 992) {
          check(actions.left >= text.right, 'side by side', actions.left - text.right);
          check(card.offsetHeight <= 82, 'compact height', card.offsetHeight);
          const buttons = [...card.querySelectorAll('.edit-card-acts button')].map(b => b.getBoundingClientRect());
          check(buttons.every(b => b.top < buttons[0].bottom), 'single row of actions', actions.height);
        } else {
          check(actions.top >= text.bottom, 'stacked actions', actions.top - text.bottom);
        }
        check(heading.scrollWidth <= heading.clientWidth + 1, 'heading width', heading.scrollWidth - heading.clientWidth);
        for (const button of card.querySelectorAll('button')) {
          const b = button.getBoundingClientRect();
          if (b.width) check(b.left >= rect.left && b.right <= rect.right, 'button outside card', b.right - rect.right);
        }
      }
      for (const row of rows) {
        check(row.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(row).lineHeight)) + 1, 'row height', row.offsetHeight);
      }
      check(card.scrollHeight <= card.clientHeight + 1, 'overflow height', card.scrollHeight - card.clientHeight);
      check(card.scrollWidth <= card.clientWidth + 1, 'overflow width', card.scrollWidth - card.clientWidth);
    }
    const list = document.querySelector('.preference-options');
    list.style.maxHeight = '300px';
    const labels = [...list.querySelectorAll('.preference-option-label')].map(label => label.getBoundingClientRect());
    return { failures, separated: labels.every((box, i) => !i || box.top >= labels[i - 1].bottom) };
  })()`;
  const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 60_000,
  });
  expect(JSON.parse(output)).toEqual({ failures: [], separated: true });
}
