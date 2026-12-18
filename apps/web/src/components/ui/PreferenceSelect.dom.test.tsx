// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import baseCss from "../../index.css?inline";
import { ComputerIcon, ConnectedDot, computerChoice } from "./ComputerIcon";
import { PreferenceSelect } from "./PreferenceSelect";

let el: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const speeds = [{ value: 1, label: "1×" }, { value: 2, label: "2×" }];
const open = async () => {
  await act(async () => root.render(<PreferenceSelect label="Speed" options={speeds} value={1} onChange={() => undefined} />));
  await act(async () => el.querySelector<HTMLButtonElement>('[role="combobox"]')!.click());
  return document.querySelector('[role="listbox"]')!;
};

it("opens its list on the page", async () => {
  expect((await open()).parentElement).toBe(document.body);
});

it("opens its list inside the element that is full screen, where it can be seen", async () => {
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => el });
  try { expect((await open()).parentElement).toBe(el); }
  finally { delete (document as { fullscreenElement?: Element }).fullscreenElement; }
});

it("doesn't open its list for a key the page has already acted on", async () => {
  await act(async () => root.render(<PreferenceSelect label="Speed" options={speeds} value={1} onChange={() => undefined} />));
  const trigger = el.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  trigger.focus();
  // The page steps to the next edit on ↓ before the key reaches the picker that still has the focus.
  const page = (e: KeyboardEvent) => { if (e.key === "ArrowDown") e.preventDefault(); };
  window.addEventListener("keydown", page, true);
  try {
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  } finally { window.removeEventListener("keydown", page, true); }
  // A key nothing else took still opens it.
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
});

it.each(["Enter", "Escape"])("leaves %s to the suggestions of a Japanese, Chinese or Korean keyboard while the filter is typed", async key => {
  const onChange = vi.fn();
  await act(async () => root.render(<PreferenceSelect label="Folder" searchable options={[{ value: "a", label: "取材 A" }, { value: "b", label: "取材 B" }]} value="b" onChange={onChange} />));
  const field = el.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "取材");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field.getAttribute("aria-expanded")).toBe("true");
  // WebKit sends the key that ends a composition with isComposing false and this key code.
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode: 229, bubbles: true, cancelable: true })); });
  expect({ text: field.value, open: field.getAttribute("aria-expanded") }).toEqual({ text: "取材", open: "true" });
  expect(onChange).not.toHaveBeenCalled();
});

it("tells its owner each time the list is put away from the field, whether or not the choice changed", async () => {
  const onChange = vi.fn(), onClose = vi.fn();
  await act(async () => root.render(<PreferenceSelect label="Speed" options={speeds} value={1} onChange={onChange} onClose={onClose} />));
  const field = el.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  const choices = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  // Esc.
  await act(async () => field.click());
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect([document.querySelector('[role="listbox"]'), onClose.mock.calls.length, onChange.mock.calls.length]).toEqual([null, 1, 0]);
  // The choice that was already ticked.
  await act(async () => field.click());
  await act(async () => choices()[0]!.click());
  expect([onClose.mock.calls.length, onChange.mock.calls.length]).toEqual([2, 0]);
  // A press on the field while its list is open. The press doesn't take the focus off the field first: where a
  // window does that for a button, the list closed on the way down and the click opened it again.
  await act(async () => field.click());
  expect(onClose).toHaveBeenCalledTimes(2);
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(async () => { field.dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);
  await act(async () => field.click());
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(3);
  // Another choice: the change first, then the list is away.
  await act(async () => field.click());
  const listDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(async () => { document.querySelector('[role="listbox"]')!.dispatchEvent(listDown); });
  expect(listDown.defaultPrevented).toBe(true);
  await act(async () => choices()[1]!.click());
  expect(onChange).toHaveBeenCalledWith(2);
  expect(onClose).toHaveBeenCalledTimes(4);
});

it("opens the list on the match for a letter typed on the closed field, and changes nothing", async () => {
  const onChange = vi.fn();
  const models = [{ value: "local", label: "Local" }, { value: "openai", label: "OpenAI" }];
  await act(async () => root.render(<PreferenceSelect label="Preferred model" options={models} value="local" onChange={onChange} />));
  const field = el.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  field.focus();
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true, cancelable: true })); });
  expect(onChange).not.toHaveBeenCalled();
  expect(field.getAttribute("aria-expanded")).toBe("true");
  const lit = document.querySelector<HTMLElement>('[role="option"][data-active="true"]');
  expect(lit?.textContent).toBe("OpenAI");
  // Enter then picks the lit row, as from any open list.
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(onChange).toHaveBeenCalledWith("openai");
});

it("renders a divider above separated rows without breaking keyboard navigation", async () => {
  const onChange = vi.fn();
  const choices = [
    { value: "all", label: "All devices", divider: true },
    { value: "local", label: "This device", divider: true },
    { value: "studio", label: "Mac Studio" },
  ];
  await act(async () => root.render(<PreferenceSelect label="Show projects from" options={choices} value="all" onChange={onChange} />));
  const field = el.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  await act(async () => field.click());
  const list = document.querySelector<HTMLUListElement>('[role="listbox"]')!;
  // A divider on the first row is ignored; one on a later row draws a single presentation separator before it.
  const dividers = list.querySelectorAll(".preference-divider");
  expect(dividers).toHaveLength(1);
  expect(dividers[0]!.previousElementSibling?.textContent).toBe("All devices");
  expect(dividers[0]!.nextElementSibling?.textContent).toBe("This device");

  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(onChange).toHaveBeenCalledWith("local");
});

it("aligns computer icons, labels, detail lines, and connected dots cleanly across dropdown rows and triggers", async () => {
  const here = { name: "MacBook Pro", kind: "laptop" as const };
  const studio = { name: "Matthew’s Mac Studio", kind: "mac-studio" as const };
  const choices = [
    computerChoice("here", here, { label: "This device" }),
    computerChoice("studio", studio, { connected: true }),
  ];
  const detailedChoices = [
    computerChoice("here", here, { label: "This device" }),
    { ...computerChoice("detail", studio, { connected: true }), detail: "Movies or Videos / Scarlet Exports" },
  ];

  await act(async () => root.render(<>
    <PreferenceSelect label="Work from" options={choices} value="studio" onChange={() => undefined} />
    <div id="inline-move"><span>Move to <ComputerIcon device={studio} />{studio.name} <ConnectedDot /></span></div>
  </>));
  const field = el.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  await act(async () => field.click());
  const list = document.querySelector<HTMLUListElement>('[role="listbox"]')!;
  // The connected dot lives beside the label, never inside the leading computer icon column.
  expect(field.querySelector(".preference-select-icon .computer-connected")).toBeNull();
  expect(field.querySelector(".preference-select-value .computer-connected")).not.toBeNull();
  expect(list.querySelector('[aria-selected="true"] .preference-option-icon .computer-connected')).toBeNull();
  expect(list.querySelector('[aria-selected="true"] .preference-option-main .computer-connected')).not.toBeNull();
  const simpleMarkup = `${el.innerHTML}${list.outerHTML}`;

  await act(async () => root.render(<PreferenceSelect key="detailed" label="Save on" options={detailedChoices} value="detail" onChange={() => undefined} />));
  await act(async () => el.querySelector<HTMLButtonElement>('[role="combobox"]')!.click());
  const detailedList = document.querySelector<HTMLUListElement>('[role="listbox"]')!;
  const detailedMarkup = detailedList.outerHTML;

  if (process.platform !== "darwin") return;

  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}
      body { margin: 20px; background: var(--color-panel); color: var(--color-fg); font-family: var(--font-sans); font-size: 13px; }
      .preference-select { width: 320px; }
      .preference-options { position: static; width: 320px; }
      #inline-move { font-size: 13px; line-height: 1.5; }
    </style>${simpleMarkup}<div id="detailed-wrap">${detailedMarkup}</div>`;
  const measure = `(() => {
    const mid = r => (r.top + r.bottom) / 2;
    const textRect = node => {
      const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let t;
      while ((t = w.nextNode())) {
        if (t.textContent.trim().length > 3) {
          const range = document.createRange();
          range.selectNodeContents(t);
          return range.getBoundingClientRect();
        }
      }
      throw new Error("missing text node");
    };
    const row = (el, endSel) => {
      const text = textRect(el);
      const icon = el.querySelector(".computer-icon svg").getBoundingClientRect();
      const dotEl = el.querySelector(".computer-connected");
      const dot = dotEl ? dotEl.getBoundingClientRect() : null;
      const end = endSel ? el.querySelector(endSel).getBoundingClientRect() : null;
      const detailEl = el.querySelector(".preference-option-detail");
      const detail = detailEl ? detailEl.getBoundingClientRect() : null;
      return {
        textMid: mid(text), textLeft: text.left, textRight: text.right,
        iconMid: mid(icon), iconLeft: icon.left,
        dotMid: dot ? mid(dot) : null, dotLeft: dot ? dot.left : null,
        endMid: end ? mid(end) : null,
        detailLeft: detail ? detail.left : null,
      };
    };
    const simpleRows = [...document.querySelectorAll('.preference-options:not(#detailed-wrap *) [role="option"]')];
    const detailedRows = [...document.querySelectorAll('#detailed-wrap [role="option"]')];
    return {
      trigger: row(document.querySelector(".preference-select"), ":scope > span:last-child > svg"),
      local: row(simpleRows[0], null),
      connected: row(simpleRows[1], ".preference-option-check > svg"),
      detailedLocal: row(detailedRows[0], null),
      detailedConnected: row(detailedRows[1], ".preference-option-check > svg"),
      inline: row(document.getElementById("inline-move"), null),
    };
  })()`;
  const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "../../../test/measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 90_000,
  });
  type MeasuredRow = {
    textMid: number; textLeft: number; textRight: number;
    iconMid: number; iconLeft: number;
    dotMid: number | null; dotLeft: number | null;
    endMid: number | null;
    detailLeft: number | null;
  };
  const m: Record<string, MeasuredRow> = JSON.parse(output);

  // Horizontal column alignment: icons and labels line up identically across local and connected peer rows.
  expect(Math.abs(m.local!.iconLeft - m.connected!.iconLeft), "simple rows: icon column left").toBeLessThanOrEqual(0.5);
  expect(Math.abs(m.local!.textLeft - m.connected!.textLeft), "simple rows: label column left").toBeLessThanOrEqual(0.5);
  expect(Math.abs(m.detailedLocal!.iconLeft - m.detailedConnected!.iconLeft), "detailed rows: icon column left").toBeLessThanOrEqual(0.5);
  expect(Math.abs(m.detailedLocal!.textLeft - m.detailedConnected!.textLeft), "detailed rows: label column left").toBeLessThanOrEqual(0.5);
  expect(Math.abs(m.detailedConnected!.detailLeft! - m.detailedConnected!.textLeft), "detailed row: detail aligns with label").toBeLessThanOrEqual(0.5);

  // Connected dot sits after the computer name in triggers, dropdown rows, and inline labels, never pushing the icon right.
  expect(m.trigger!.dotLeft!).toBeGreaterThan(m.trigger!.textRight);
  expect(m.connected!.dotLeft!).toBeGreaterThan(m.connected!.textRight);
  expect(m.detailedConnected!.dotLeft!).toBeGreaterThan(m.detailedConnected!.textRight);
  expect(m.inline!.dotLeft!).toBeGreaterThan(m.inline!.textRight);

  // Vertical alignment across trigger, options, detailed options, and inline computer labels.
  for (const [name, row] of Object.entries(m)) {
    expect(Math.abs(row.iconMid - row.textMid), `${name}: icon vs text`).toBeLessThanOrEqual(1);
    if (row.dotMid !== null) {
      expect(Math.abs(row.dotMid - row.iconMid), `${name}: dot vs icon`).toBeLessThanOrEqual(1);
      expect(Math.abs(row.dotMid - row.textMid), `${name}: dot vs text`).toBeLessThanOrEqual(1);
    }
    if (row.endMid !== null) {
      expect(Math.abs(row.iconMid - row.endMid), `${name}: icon vs trailing glyph`).toBeLessThanOrEqual(1);
    }
  }
}, 120_000);
