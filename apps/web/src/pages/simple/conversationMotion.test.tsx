// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Task, type Thread } from "@scarlet/shared";
import { ConversationButton, conversationRow, useConversationListRef, type ConversationRow } from "./Conversations";

const question = Task.parse({
  id: "ask", projectId: "p", kind: "edit", agent: "claude", state: "waiting_for_user",
  createdBy: { type: "human", name: "Editor" }, instruction: "Add titles", question: "What color?",
});
const base: Thread = { id: "review", title: "Check the cuts", tasks: [], changes: [], status: "closed", createdAt: "", updatedAt: "" };
const review = conversationRow({ ...base, needs: "decision" })!;
const waiting = conversationRow({ ...base, id: "titles", question })!;

function Requests({ rows, selected }: { rows: ConversationRow[]; selected?: string }) {
  const { host, remember } = useConversationListRef(selected, rows);
  return <aside ref={host} hidden={!!selected}>
    <div className="review-rail-list">{rows.map(row =>
      <ConversationButton key={row.thread.id} {...row} selected={selected} open={(_, button) => remember(button)} />
    )}</div>
  </aside>;
}

it.each([false, true])("distinguishes questions, moves only arriving requests and restores focus on Back (reduced motion: %s)", async reduced => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: reduced }) as MediaQueryList);
  const real = Element.prototype.animate;
  const animate = vi.fn();
  Element.prototype.animate = animate;
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const show = (rows: ConversationRow[], selected?: string) => act(async () => root.render(<Requests rows={rows} selected={selected} />));
  try {
    await show([waiting]);
    const origin = el.querySelector("button")!;
    expect(origin.querySelector(".is-need .composer-ask-dot")?.getAttribute("aria-hidden")).toBe("true");
    expect(animate).not.toHaveBeenCalled();
    Object.defineProperty(origin, "offsetTop", { value: 48 });
    await show([review, waiting]);
    const first = el.querySelector("button")!;
    expect(first.textContent).toContain("Review request");
    expect(first.querySelector(".is-need")).toBeNull();
    expect(animate.mock.contexts).toEqual(reduced ? [] : [first, origin]);
    animate.mockClear();
    await show([review, waiting]);
    expect(animate).not.toHaveBeenCalled();
    origin.click();
    await show([review, waiting], waiting.thread.id);
    const list = el.querySelector("aside")!;
    const finish = vi.fn(), spin = vi.fn();
    list.getAnimations = () => [
      { animationName: "polish-rise-in", finish }, { animationName: "spin", finish: spin },
    ] as unknown as Animation[];
    await show([review, waiting]);
    expect(document.activeElement).toBe(origin);
    expect(animate.mock.contexts).toEqual(reduced ? [] : [list, origin]);
    expect(finish).toHaveBeenCalledTimes(reduced ? 0 : 1);
    expect(spin).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    el.remove();
    Element.prototype.animate = real;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
