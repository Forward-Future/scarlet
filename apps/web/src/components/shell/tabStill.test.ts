// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TabCover, takeStill } from "./tabStill";

let editor: HTMLElement, slot: HTMLElement, tools: HTMLElement;
let frames: FrameRequestCallback[], now: number;

/** happy-dom lays nothing out. */
function sized(el: Element, width = 100, height = 50) {
  el.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON() {} });
}
async function frame(ms = 16) {
  await Promise.resolve();
  now += ms;
  for (const run of frames.splice(0)) run(now);
}
const covered = () => slot.childElementCount > 0;

beforeEach(() => {
  frames = [];
  now = 0;
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  vi.spyOn(performance, "now").mockImplementation(() => now);
  document.body.innerHTML = `<div class="tools"><span>Main</span></div><div class="editor"><main class="page"></main><div class="slot" data-tab-cover></div></div>`;
  [tools, editor, slot] = [".tools", ".editor", ".slot"].map(s => document.querySelector<HTMLElement>(s)!) as [HTMLElement, HTMLElement, HTMLElement];
  sized(editor, 800, 600);
  sized(tools, 314, 36);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.innerHTML = ""; });

const page = () => editor.querySelector<HTMLElement>(".page")!;

it("copies a tab with nothing in it that runs, sounds or waits for a key", () => {
  page().innerHTML = `<p class="line">Hello</p><video class="picture" src="a.mp4"></video><audio src="a.mp3"></audio>
    <div role="menu">Open menu</div><dialog open>Sheet</dialog><div class="slider" data-escape-owner></div><img src="late.jpg">`;
  const still = takeStill(editor, tools)!;
  const copy = still.editor[0]!;
  expect(still.editor).toHaveLength(1);
  expect(copy.querySelector(".line")!.textContent).toBe("Hello");
  expect(copy.querySelector("video, audio, dialog, [role=menu], [data-escape-owner]")).toBeNull();
  expect(copy.querySelector("canvas.picture")).toBeTruthy();
  // One that hasn't arrived would arrive in the still.
  expect(copy.querySelector("img")!.hasAttribute("src")).toBe(false);
  expect(still.tools[0]!.textContent).toBe("Main");
  expect(page().querySelector("video")).toBeTruthy();
});

it("keeps Media, which opens again with its tab", () => {
  page().innerHTML = `<dialog open class="studio-drawer is-non-modal"><h2>Media</h2></dialog><dialog class="is-non-modal">Closed</dialog>`;
  expect(takeStill(editor, tools)!.editor[0]!.textContent).toBe("Media");
});

it("takes no still of an editor that isn't on screen", () => {
  sized(editor, 0, 0);
  expect(takeStill(editor, tools)).toBeUndefined();
});

it("covers the live editor until its project and pictures are there, then puts its lists back", async () => {
  page().innerHTML = `<div class="list"></div>`;
  editor.querySelector(".list")!.scrollTop = 120;
  const still = takeStill(editor, tools)!;
  const cover = new TabCover();
  cover.show(slot, tools, still, true);
  expect(covered()).toBe(true);
  expect([tools.style.width, tools.style.height]).toEqual(["314px", "36px"]);

  page().innerHTML = `<div class="list"></div><img src="poster.jpg">`;
  const poster = page().querySelector("img")!;
  sized(poster);
  let complete = false, opened = false;
  Object.defineProperty(poster, "complete", { get: () => complete });
  cover.settle(() => opened);
  for (let i = 0; i < 10; i++) await frame();
  opened = true;
  for (let i = 0; i < 10; i++) await frame();
  expect(covered()).toBe(true);
  complete = true;
  for (let i = 0; i < 12; i++) await frame();
  expect(covered()).toBe(false);
  expect(editor.querySelector(".list")!.scrollTop).toBe(120);
  expect([tools.style.width, tools.style.height, tools.childElementCount]).toEqual(["", "", 1]);
});

it("doesn't hold up a tab where Scarlet keeps writing, or one that never gets its pictures", async () => {
  const cover = new TabCover();
  cover.show(slot, tools, takeStill(editor, tools)!, true);
  cover.settle(() => true);
  let passed = 0;
  for (; covered() && passed < 5000; passed += 50) { page().append("word "); await frame(50); }
  expect(passed).toBeGreaterThan(500);
  expect(passed).toBeLessThan(1000);

  page().innerHTML = `<img src="never.jpg">`;
  const never = page().querySelector("img")!;
  cover.show(slot, tools, takeStill(editor, tools)!, true);
  sized(never);
  Object.defineProperty(never, "complete", { value: false });
  cover.settle(() => true);
  for (passed = 0; covered() && passed < 5000; passed += 50) await frame(50);
  expect(passed).toBeGreaterThan(2000);
  expect(passed).toBeLessThan(3000);
});

it("shows the live editor at once when they press something in it or its project can't open, but not for another tab", async () => {
  const cover = new TabCover();
  const still = takeStill(editor, tools)!;
  const tab = document.createElement("div");
  tab.className = "project-tabs";
  document.body.append(tab);

  cover.show(slot, tools, still, true);
  cover.settle(() => false);
  tab.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(covered()).toBe(true);
  page().dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(covered()).toBe(false);

  cover.show(slot, tools, still, false);
  expect(slot.hasAttribute("data-other")).toBe(true);
  cover.settle(() => undefined);
  await frame();
  expect(covered()).toBe(false);
  expect(slot.hasAttribute("data-other")).toBe(false);
});
