// @vitest-environment happy-dom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StyleGuideRecord } from "@scarlet/shared";
import { buildDb } from "../../lib/mock/fixtures";
import { resetShortcutsStore, useShortcutsStore } from "../../stores/shortcuts";
import { useLutsStore } from "../../stores/luts";
import { useSkillsStore, type SkillCommand } from "../../stores/skills";
import { useStyleGuidesStore } from "../../stores/styleGuides";
import { SkillCommandInput } from "./SkillCommandInput";

const skillsStore = useSkillsStore.getState();
const base = buildDb().skills[0]!;
const skill = (name: string, description: string, favorite?: true): SkillCommand => ({
  ...base, id: `skl_${name}`, name, source: undefined, bundledName: undefined, content: `---\nname: ${name}\n---\n\nDo it.\n`, description,
  favorite,
});
// A favourite whose description mentions another skill's name, and that skill, which isn't a favourite.
const punch = skill("punch-in", "Zoom in on key beats, works after dialogue-pass.", true);
const dialogue = skill("dialogue-pass", "Cut false starts and pauses.");
const captions = skill("add-captions", "Add burned-in captions.");
const dip = skill("dip-music", "Lower the music under dialogue.", true);

let root: Root;
let container: HTMLDivElement;
const onSubmit = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  useSkillsStore.setState({ status: "ready" });
  onSubmit.mockClear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetShortcutsStore();
  useSkillsStore.setState(skillsStore, true);
  vi.unstubAllGlobals();
});

function Box({ skills }: { skills: SkillCommand[] }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState("");
  return <SkillCommandInput inputRef={field} value={value} skills={skills} id="box" placeholder="Describe an edit, / skills" onChange={setValue} onSubmit={onSubmit} />;
}
const show = (skills: SkillCommand[]) => act(async () => root.render(<MemoryRouter><Box skills={skills} /></MemoryRouter>));
const field = () => container.querySelector("textarea")!;
const type = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
  field().setSelectionRange(value.length, value.length);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
async function enter(init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  await act(async () => { field().dispatchEvent(event); });
  return event.defaultPrevented;
}
const rows = () => Array.from(container.querySelectorAll('.composer-skill-list [role="option"]'), o => o.firstChild?.textContent);

it("puts the skill whose name starts with what was typed over a favourite that only mentions it, so Enter picks the one typed", async () => {
  await show([punch, captions, dialogue]);
  await act(() => field().focus());
  // A bare / keeps the favourites on top.
  await type("/");
  expect(rows()).toEqual(["/punch-in", "/add-captions", "/dialogue-pass"]);
  // "dia" starts dialogue-pass's name; punch-in only says "dialogue-pass" in its description.
  await type("/dia");
  expect(rows()).toEqual(["/dialogue-pass", "/punch-in"]);
  await enter();
  expect(field().value).toBe("/dialogue-pass ");
  expect(onSubmit).not.toHaveBeenCalled();
});

it("keeps favourites first among the skills whose names start with what was typed, and among the rest", async () => {
  await show([punch, captions, dialogue, dip]);
  await act(() => field().focus());
  await type("/di");
  // Names that start with "di": the favourite first. Then the ones that only mention it, the favourite first.
  expect(rows()).toEqual(["/dip-music", "/dialogue-pass", "/punch-in"]);
  await type("/d");
  expect(rows()).toEqual(["/dip-music", "/dialogue-pass", "/punch-in", "/add-captions"]);
});

it("lists the saved LUTs under the skills, and puts the one chosen in the message by name", async () => {
  useLutsStore.setState({ status: "ready", luts: [
    { id: "lut_1", name: "Teal orange", fileName: "teal.cube", path: "lut_1.cube", createdAt: "2026-11-29T00:00:00Z" },
    { id: "lut_2", name: "Sony S-Log3 to 709", fileName: "slog3.cube", path: "lut_2.cube", createdAt: "2026-11-29T00:00:00Z" },
  ] });
  try {
    await show([captions, dialogue]);
    await act(() => field().focus());
    await type("/");
    expect(container.textContent).toContain("LUTs");
    expect(rows()).toEqual(["/add-captions", "/dialogue-pass", "Teal orange", "Sony S-Log3 to 709"]);
    await type("/teal");
    expect(rows()).toEqual(["Teal orange"]);
    await enter();
    expect(field().value).toBe('"Teal orange" LUT ');
    expect(onSubmit).not.toHaveBeenCalled();
  } finally { useLutsStore.setState({ luts: [], status: "idle" }); }
});

it("sends a style typed in full, though the default style's name starts with it", async () => {
  const before = useStyleGuidesStore.getState();
  useStyleGuidesStore.setState({ status: "ready", styleGuides: [
    StyleGuideRecord.parse({ id: "sg_1", name: "warm-studio", isDefault: true }),
    StyleGuideRecord.parse({ id: "sg_2", name: "warm" }),
  ] });
  try {
    const lit = () => container.querySelector('.composer-skill-list [aria-selected="true"] [title]')?.textContent;
    await show([]);
    await act(() => field().focus());
    await type("@");
    expect(lit()).toBe("@warm-studio");
    await type("@war");
    expect(lit()).toBe("@warm-studio");
    await type("@warm");
    expect(lit()).toBe("@warm");
    await enter();
    expect(field().value).toBe("@warm");
    expect(onSubmit).toHaveBeenCalledTimes(1);
  } finally { useStyleGuidesStore.setState(before, true); }
});

it.each([{ ctrlKey: true }, { metaKey: true }])("requires the chosen send shortcut and leaves newlines to the text box (%o)", async modifier => {
  await show([]);
  await type("Keep the intro.");
  await act(() => useShortcutsStore.getState().setBinding("chatSend", "Mod+Enter"));
  expect(await enter()).toBe(false);
  expect(await enter({ shiftKey: true })).toBe(false);
  expect(await enter({ altKey: true })).toBe(false);
  expect(await enter({ ...modifier, isComposing: true })).toBe(false);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(await enter(modifier)).toBe(true);
  await enter({ ...modifier, repeat: true });
  expect(onSubmit).toHaveBeenCalledTimes(1);

  await act(() => useShortcutsStore.getState().resetOne("chatSend"));
  expect(await enter()).toBe(true);
  expect(onSubmit).toHaveBeenCalledTimes(2);
});

it("completes suggestions without sending exact or unmatched commands on plain Enter", async () => {
  useShortcutsStore.getState().setBinding("chatSend", "Mod+Enter");
  await show([dialogue]);
  await act(() => field().focus());
  await type("/dia");
  expect(await enter()).toBe(true);
  expect(field().value).toBe("/dialogue-pass ");
  await type("/unmatched");
  expect(await enter()).toBe(false);
  await type("/dialogue-pass");
  expect(await enter()).toBe(false);
  expect(onSubmit).not.toHaveBeenCalled();
  await enter({ ctrlKey: true });
  expect(onSubmit).toHaveBeenCalledTimes(1);
});
