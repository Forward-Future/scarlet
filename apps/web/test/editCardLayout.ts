import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import baseCss from "../src/index.css?inline";
import simpleCss from "../src/simple.css?inline";
import workspaceCss from "../src/workspace.css?inline";
import reviewCss from "../src/pictureFirstReview.css?inline";
import barCss from "../src/components/review/ReviewBar.css?inline";
import scrubberCss from "../src/pages/simple/pictureFirstScrubber.css?inline";
import pictureCss from "../src/pages/simple/pictureFirst.css?inline";

/** A single Review element can still wrap to many lines. Measure wide, narrow and height-limited players. */
export function checkEditCardLayout(card: string, fullNote: string, player?: string) {
  // Give each fixture its final width before WebKit resolves the container queries.
  const examples = [[380, 380, 380], [992, 992, 992], [1060, 1057, 1057], [1080, 850, 850], [992, 320, 681]].map(([stage, picture, expected]) =>
    `<div data-workspace data-expected="${expected}" style="width: ${stage}px; --review-picture-width: ${picture}px">${card}</div>`).join("");
  // Fit a 1060 × 596 picture plus the 365px of controls without spare
  // vertical space. Centering a smaller picture would add to the 8px gap.
  const stage = player ? `<div data-workspace class="workspace-stage simple-stage" style="width:1108px;height:962px">${player}</div>` : "";
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${workspaceCss}\n${simpleCss}\n${barCss}\n${scrubberCss}\n${reviewCss}\n${pictureCss}
      .edit-card { animation: none; }
    </style>${examples}${fullNote}${stage}`;
  // The serialized app has no ResizeObserver. Like the player, follow the monitor as
  // WebKit resolves the container queries, then check the edges on a separate layout pass.
  const waitFor = player && `(() => {
    const preview = document.querySelector('.simple-stage .cut-preview');
    const width = preview.querySelector('.watch-monitor').clientWidth;
    if (width > 0 && preview.dataset.measuredWidth === String(width)) return true;
    preview.style.setProperty('--review-picture-width', width + 'px');
    preview.dataset.measuredWidth = String(width);
    return false;
  })()`;
  const measure = `(() => {
    const failures = [];
    // WebKit can round a fractional box up for scrollWidth and down for clientWidth.
    // Check the edges of the actual controls too, so an overflowing button still fails.
    for (const stage of document.querySelectorAll('[data-expected]')) {
      const card = stage.querySelector('.edit-card');
      const width = Number(stage.dataset.expected);
      const rows = card.querySelectorAll('.edit-card-row');
      const check = (ok, reason, size) => { if (!ok) failures.push({width, reason, size}); };
      const rect = card.getBoundingClientRect();
      const inset = card.querySelector('.edit-card-bar').getBoundingClientRect().top - rect.top - card.clientTop;
      check(Math.abs(inset - 8) < 1, 'space below divider', inset);
      check(card.offsetWidth === width, 'card width', card.offsetWidth);
      const bounds = stage.getBoundingClientRect();
      check(Math.abs(rect.left + rect.right - bounds.left - bounds.right) < 1, 'centered under picture', rect.left);
      const heading = card.querySelector('.edit-card-heading');
      if (heading) {
        const text = card.querySelector('.edit-card-bar').getBoundingClientRect();
        const actions = card.querySelector('.edit-card-controls').getBoundingClientRect();
        if (width > 680) {
          check(actions.left >= text.right, 'side by side', actions.left - text.right);
          check(card.offsetHeight <= 82, 'compact height', card.offsetHeight);
          const buttons = [...card.querySelectorAll('.edit-card-acts button')].map(b => b.getBoundingClientRect());
          check(buttons.every(b => b.top < buttons[0].bottom), 'single row of actions', actions.height);
        } else {
          check(actions.top >= text.bottom, 'stacked actions', actions.top - text.bottom);
        }
        check(heading.scrollWidth <= heading.clientWidth + 1, 'heading width', heading.scrollWidth - heading.clientWidth);
      }
      for (const button of card.querySelectorAll('button, [role="button"]')) {
        const b = button.getBoundingClientRect();
        if (b.width) check(b.left >= rect.left && b.right <= rect.right, 'button outside card', Math.max(rect.left - b.left, b.right - rect.right));
      }
      for (const row of rows) {
        check(row.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(row).lineHeight)) + 1, 'row height', row.offsetHeight);
      }
      check(card.scrollHeight <= card.clientHeight + 1, 'overflow height', card.scrollHeight - card.clientHeight);
      check(card.scrollWidth <= card.clientWidth + 1, 'overflow width', card.scrollWidth - card.clientWidth);
    }
    const player = document.querySelector('.simple-stage .cut-preview');
    if (player) {
      const rect = selector => player.querySelector(selector).getBoundingClientRect();
      const card = rect('.edit-card');
      const above = card.top - Math.max(rect('.monitor-playback').bottom, rect('.monitor-controls').bottom);
      const below = rect('.timeline-panel').top - card.bottom;
      if (Math.abs(above - 8) > 1 || Math.abs(below - 8) > 1) {
        const transport = player.querySelector('.cut-transport');
        const children = [...transport.children].map(el => {
          const { top, height } = el.getBoundingClientRect();
          return { name: el.className, top, height, offsetHeight: el.offsetHeight };
        });
        failures.push({ above, below, gap: getComputedStyle(transport).rowGap, children });
      }
      for (const selector of ['.video-frame', '.review-bar', '.watch-monitor']) {
        const box = rect(selector);
        if (Math.abs(box.left - card.left) > 1 || Math.abs(box.right - card.right) > 1) {
          failures.push({ selector, width: box.width, expected: card.width });
        }
      }
      // The icons, not the 12px to press around them, stand on the card's edges.
      if (Math.abs(rect('.monitor-playback').left + 12 - card.left) > 1 ||
          Math.abs(rect('.monitor-controls').right - 12 - card.right) > 1) failures.push('playback control alignment');
      // An end handle extends beyond the timeline gutter. Check the same player
      // before and after it appears. A horizontal scrollbar steals client height
      // even when the picture has enough spare space to stay at full width.
      const layout = () => {
        const card = player.querySelector('.edit-card');
        return { card: card.offsetHeight, cardClient: card.clientHeight, cardOverflow: card.scrollWidth - card.clientWidth,
          transport: rect('.cut-transport').height, viewport: rect('.watch-viewport').height, available: player.clientHeight };
      };
      const initial = layout();
      const picture = rect('.video-frame');
      const handle = document.createElement('button');
      handle.className = 'timeline-cut-handle is-end is-locked';
      handle.style.left = '100%';
      player.querySelector('.timeline-slider').append(handle);
      const overflow = player.scrollWidth - player.clientWidth;
      const lostHeight = initial.available - player.clientHeight;
      const pictureShift = picture.height - rect('.video-frame').height;
      if (overflow > 0 || lostHeight || pictureShift) failures.push({ overflow, lostHeight, pictureShift, initial, final: layout() });
      // The optional transcript/source icon and the duration shown at each zoom
      // must not move the comparison button or the zoom slider underneath a pointer.
      const compare = rect('.player-review-host .edit-card-before');
      const icon = document.createElement('button');
      icon.className = 'edit-card-icon edit-card-words';
      player.querySelector('.player-review-host .edit-card-side').append(icon);
      if (rect('.player-review-host .edit-card-before').left !== compare.left || icon.getBoundingClientRect().left < compare.right) {
        failures.push({ comparisonShift: rect('.player-review-host .edit-card-before').left - compare.left });
      }
      const level = player.querySelector('.timeline-zoom-level');
      const zoom = rect('.timeline-zoom-slider');
      for (const label of ['Fit', '7.5 s', '12 s', '23:45', '12:34:56']) {
        level.textContent = label;
        if (rect('.timeline-zoom-slider').left !== zoom.left || level.scrollWidth > level.clientWidth + 1) {
          failures.push({ label, zoomShift: rect('.timeline-zoom-slider').left - zoom.left, overflow: level.scrollWidth - level.clientWidth });
        }
      }
    }
    // A short summary and a full comparison must leave the same room for the picture,
    // including when the action buttons move below the text.
    for (const card of document.querySelectorAll('[data-expected] .edit-card')) {
      const rows = card.querySelectorAll('.edit-card-row');
      if (rows.length !== 3) continue;
      const height = card.getBoundingClientRect().height;
      rows[0].remove();
      const shorter = card.getBoundingClientRect().height;
      if (height !== shorter) failures.push({ width: card.offsetWidth, height, shorter });
    }
    const notes = [...document.querySelectorAll('.edit-card-full-cue')].map(note => note.getBoundingClientRect());
    return { failures, separated: notes.length > 1 && notes.every((box, i) => !i || box.top >= notes[i - 1].bottom) };
  })()`;
  const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "measureLayout.swift")], {
    input: JSON.stringify({ html, waitFor, measure }), encoding: "utf8", timeout: 60_000,
  });
  expect(JSON.parse(output)).toEqual({ failures: [], separated: true });
}
