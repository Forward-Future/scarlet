// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useInterfaceZoom } from "../../stores/interfaceZoom";
import { InstantTips } from "./InstantTips";

let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.replaceChildren(); });

function Card() {
  const [before, setBefore] = useState(false);
  return <>
    <section className="edit-card">
      <button type="button" title={before ? "Back to After (\\)" : "Play Before (\\)"} onClick={() => setBefore(b => !b)}><span>Before</span></button>
      <button type="button" title="Keep (K)">Keep</button>
      <button type="button" disabled title="Reject edit (X)">×</button>
    </section>
    <button type="button" className="outside" title="Elsewhere">Elsewhere</button>
    <InstantTips within=".edit-card" />
  </>;
}

/** A workspace's worth of hovers: a header, a row with a part that has its own hover, a menu, and what is left to the system. */
function Page({ dialog = false }: { dialog?: boolean }) {
  const [menu, setMenu] = useState(false);
  const [words, setWords] = useState(false);
  return <>
    <main className="page">
      <div className="queue-row" title="Tighten the intro">
        <button type="button" className="reword" title="Reword">✎</button>
      </div>
      <button type="button" className="row" title="Cut “really”"><span className="words">Cut “really”</span><span className="took" title="42s · 1.1M tokens">Kept</span></button>
      <button type="button" className="speed" title="Playback speed" aria-expanded={menu} onClick={() => setMenu(open => !open)}>1×</button>
      <button type="button" className="words-toggle" title={words ? "Hide transcript" : "Show transcript"} aria-expanded={words} onClick={() => setWords(open => !open)}>¶</button>
      <button type="button" className="more" aria-label="More"><span className="face" title="More">⋯</span></button>
      <a href="#back" className="back" title="All projects">←</a>
      <small className="edit-version" title="v2: tightened" tabIndex={0}>v2</small>
      <h1 className="name" title="Interview with Sam">Interview with Sam</h1>
      <button type="button" className="handle" data-range-handle="" title="Drag to adjust · hold for frame steps">|</button>
      <button type="button" className="tokens" title="">1.1M</button>
      <button type="button" className="made" title={"Made 3 edits\nShow on the timeline"}>Made 3 edits</button>
      <dialog open={dialog}><button type="button" className="close" title="Close (Esc)">×</button></dialog>
    </main>
    <InstantTips within="body" except="[data-range-handle]" />
  </>;
}

const tip = () => document.querySelector(".button-tip")?.textContent ?? null;
const over = (el: Element, related: Element | null = null) => act(() => { el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", relatedTarget: related })); });
const out = (el: Element, related: Element | null = null) => act(() => { el.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: related })); });
const el = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
function show(page: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(page));
}

it("names a card's button the moment the pointer rests on it, without the system's tooltip, and gives its title back after", async () => {
  show(<Card />);
  const [side, keep] = [...document.querySelectorAll<HTMLButtonElement>(".edit-card button")] as [HTMLButtonElement, HTMLButtonElement];

  over(keep);
  expect(tip()).toBe("Keep (K)");
  // While its note is up the button's title is blank, so the system's slow tooltip can't show over it.
  expect(keep.getAttribute("title")).toBe("");
  out(keep, document.body);
  expect([tip(), keep.title]).toEqual([null, "Keep (K)"]);

  // Moving onto a word inside the button keeps the note; the note follows the button's name when a press changes it.
  over(side.querySelector("span")!);
  expect(tip()).toBe("Play Before (\\)");
  out(side.querySelector("span")!, side);
  expect(tip()).toBe("Play Before (\\)");
  await act(async () => side.click());
  expect([tip(), side.getAttribute("title")]).toEqual(["Back to After (\\)", ""]);
  out(side, keep);
  over(keep, side);
  expect([tip(), side.title]).toEqual(["Keep (K)", "Back to After (\\)"]);
});

it("leaves buttons outside the card to the system", () => {
  show(<Card />);
  over(el(".outside"));
  expect(tip()).toBeNull();
  expect(el(".outside").title).toBe("Elsewhere");
});

it("names every kind of control in the workspace at once: a button, a link, a version mark and a menu's ⋯", () => {
  show(<Page />);
  for (const [selector, name] of [[".speed", "Playback speed"], [".back", "All projects"], [".edit-version", "v2: tightened"], [".made", "Made 3 edits\nShow on the timeline"]] as const) {
    over(el(selector));
    expect([selector, tip(), el(selector).getAttribute("title")]).toEqual([selector, name, ""]);
    out(el(selector), document.body);
    expect([selector, tip(), el(selector).title]).toEqual([selector, null, name]);
  }
  // A menu's button has no title of its own: its one face carries the name, and the note hangs from the button.
  over(el(".face"));
  expect([tip(), el(".face").getAttribute("title")]).toEqual(["More", ""]);
  out(el(".face"), document.body);
  expect([tip(), el(".face").title]).toEqual([null, "More"]);
});

it("never shows a note and the system's tooltip over the same control", () => {
  show(<Page />);
  // A button inside something titled: blank, not gone, so the outer title can't show in the button's place.
  over(el(".reword"));
  expect([tip(), el(".reword").getAttribute("title"), el(".queue-row").title]).toEqual(["Reword", "", "Tighten the intro"]);
  out(el(".reword"), el(".queue-row"));
  // A part of a button with a hover of its own keeps the system's, and the button's note steps aside for it.
  over(el(".words"));
  expect(tip()).toBe("Cut “really”");
  over(el(".took"), el(".words"));
  expect([tip(), el(".row").title, el(".took").title]).toEqual([null, "Cut “really”", "42s · 1.1M tokens"]);
  // Words that only read whole on hover, what a drag is held by and a blank title are the system's.
  for (const selector of [".name", ".handle", ".tokens"]) {
    const title = el(selector).title;
    over(el(selector));
    expect([selector, tip(), el(selector).title]).toEqual([selector, null, title]);
  }
});

it("puts the note away when its control opens a menu, and keeps it for a control a press renames", async () => {
  show(<Page />);
  const speed = el<HTMLButtonElement>(".speed"), toggle = el<HTMLButtonElement>(".words-toggle");
  over(speed);
  expect(tip()).toBe("Playback speed");
  await act(async () => speed.click());
  // The menu is what the editor reads next. The pointer still on the button doesn't bring the note back over it.
  expect([tip(), speed.title]).toEqual([null, "Playback speed"]);
  over(speed);
  expect(tip()).toBeNull();
  // Closed again, the button names itself as before.
  await act(async () => speed.click());
  out(speed, document.body);
  over(speed);
  expect(tip()).toBe("Playback speed");
  out(speed, document.body);

  // A press that changes what the control is called is no menu: the note says the new name.
  over(toggle);
  await act(async () => toggle.click());
  expect([tip(), toggle.getAttribute("title")]).toEqual(["Hide transcript", ""]);
  out(toggle, document.body);
  expect(toggle.title).toBe("Hide transcript");
});

it("takes the note with a control whose press opened a dialog over the page, and leaves the dialog's buttons to the system", async () => {
  show(<Page />);
  over(el(".back"));
  expect(tip()).toBe("All projects");
  // A dialog is drawn over the page, the note included: a note under it would name nothing the editor can see.
  await act(async () => root!.render(<Page dialog />));
  await act(async () => { await new Promise(resolve => requestAnimationFrame(() => resolve(undefined))); });
  expect([tip(), el(".back").title]).toEqual([null, "All projects"]);
  over(el(".close"));
  expect([tip(), el(".close").title]).toEqual([null, "Close (Esc)"]);
});

it("opens under a control whose note would land on macOS's window buttons, and over it everywhere else", () => {
  const root = document.documentElement;
  const size = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(28);
  const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(126);
  /** Where the note sits for a 65×31 button at `left`, `top`. */
  const noteTop = (left: number, top: number) => {
    const back = el(".back");
    back.getBoundingClientRect = () => new DOMRect(left, top, 65, 31);
    over(back);
    const at = document.querySelector<HTMLElement>(".button-tip")!.style.top;
    out(back, document.body);
    return at;
  };
  try {
    show(<Page />);
    // Windows and Linux have a title bar of their own.
    expect(noteTop(10, 59)).toBe("25px");
    root.dataset.titleBar = "overlay";
    expect(noteTop(10, 59)).toBe("96px");
    // Right of the buttons, or below them, there is room.
    expect(noteTop(300, 59)).toBe("25px");
    expect(noteTop(10, 90)).toBe("56px");
    // The window buttons keep their size as the interface zooms, so they take less of a larger page.
    useInterfaceZoom.setState({ percent: 140 });
    expect(noteTop(10, 60)).toBe("26px");
    expect(noteTop(10, 59)).toBe("96px");
    useInterfaceZoom.setState({ percent: 100 });
    // macOS hides them in full screen.
    root.toggleAttribute("data-fullscreen", true);
    expect(noteTop(10, 59)).toBe("25px");
  } finally {
    useInterfaceZoom.setState({ percent: 100 });
    root.removeAttribute("data-fullscreen");
    delete root.dataset.titleBar;
    size.mockRestore();
    width.mockRestore();
  }
});
