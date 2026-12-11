// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ComposerAttach } from "./ComposerAttach";

it("picks multiple message attachments, resets the picker and ignores cancellation", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const attach = vi.fn();
    act(() => root.render(<ComposerAttach onAttach={attach} />));
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!;
    const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const open = vi.spyOn(picker, "click");
    act(() => button.click());
    expect(open).toHaveBeenCalledOnce();
    expect(picker.multiple).toBe(true);
    const files = [new File(["one"], "notes.txt"), new File(["two"], "logo.png")];
    const transfer = new DataTransfer();
    files.forEach(file => transfer.items.add(file));
    picker.files = transfer.files;
    act(() => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(attach).toHaveBeenCalledWith(files);
    expect(picker.value).toBe("");
    act(() => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(attach).toHaveBeenCalledOnce();
    act(() => root.render(<ComposerAttach onAttach={attach} disabled />));
    act(() => button.click());
    expect(open).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
