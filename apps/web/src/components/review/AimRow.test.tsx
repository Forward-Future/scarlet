// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AimHostContext, AimRow, AimWords } from "./AimRow";

let container: HTMLElement, host: HTMLElement, root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.body.appendChild(document.createElement("div"));
  host = document.body.appendChild(document.createElement("span"));
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); host.remove(); });

it("draws the open row's number and words on the message box's line, and nothing for a row that isn't open or with no line to draw on", async () => {
  const rows = (open: string, line: HTMLElement | null) => <AimHostContext.Provider value={line}><ol>
    {["captions", "wrap"].map((name, i) => <li key={name}><button type="button">{name}</button>
      <AimRow on={name === open}><b>{i + 1}</b><span className="composer-aim-words">{name}</span></AimRow></li>)}
  </ol></AimHostContext.Provider>;
  await act(async () => root.render(rows("wrap", host)));
  expect(host.textContent).toBe("2wrap");
  // It is not inside the row's button, so a press on the box's line doesn't press the row.
  expect(container.textContent).toBe("captionswrap");
  await act(async () => root.render(rows("captions", host)));
  expect(host.textContent).toBe("1captions");
  await act(async () => root.render(rows("", host)));
  expect(host.textContent).toBe("");
  await act(async () => root.render(rows("wrap", null)));
  expect([host.textContent, container.textContent]).toEqual(["", "captionswrap"]);
});

it("opens words the line is too narrow for on a click, folds them on the next, and leaves the cursor in the message", async () => {
  const tooLong = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(36);
  try {
    const text = "Added Charles Hoskinson's post as a card over the picture";
    const line = (on: boolean) => <AimHostContext.Provider value={host}><AimRow on={on}><AimWords text={text} /></AimRow></AimHostContext.Provider>;
    await act(async () => root.render(line(true)));
    const words = () => host.querySelector<HTMLButtonElement>("button.composer-aim-words")!;
    expect(words().textContent).toBe(text);
    // Resting on them says them whole too.
    expect([words().disabled, words().getAttribute("aria-expanded"), words().title]).toEqual([false, "false", text]);
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => { words().dispatchEvent(press); words().click(); });
    expect(press.defaultPrevented).toBe(true);
    expect([words().getAttribute("aria-expanded"), words().title]).toEqual(["true", ""]);
    await act(async () => words().click());
    expect(words().getAttribute("aria-expanded")).toBe("false");
    // The next edit's words start folded.
    await act(async () => words().click());
    await act(async () => root.render(line(false)));
    await act(async () => root.render(line(true)));
    expect(words().getAttribute("aria-expanded")).toBe("false");
  } finally { tooLong.mockRestore(); }
});

it("gives words that fit nothing to press", async () => {
  await act(async () => root.render(<AimWords text="Captions" />));
  const words = container.querySelector<HTMLButtonElement>("button.composer-aim-words")!;
  expect([words.disabled, words.hasAttribute("aria-expanded"), words.hasAttribute("title")]).toEqual([true, false, false]);
});

it("also opens single-line words that overflow horizontally", async () => {
  const tooWide = vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(240);
  try {
    const text = "Added lower third across the opening introduction";
    await act(async () => root.render(<AimWords text={text} />));
    const words = container.querySelector<HTMLButtonElement>("button.composer-aim-words")!;
    expect([words.disabled, words.getAttribute("aria-expanded"), words.title]).toEqual([false, "false", text]);
  } finally {
    tooWide.mockRestore();
  }
});
