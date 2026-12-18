import { describe, expect, it } from "vitest";
import { unreadGuideNote } from "./unread-guides.js";

describe("pointing a run to the editor's guide to the work it just started", () => {
  const cards = { id: "skl_cards", name: "cards", before: ["graphic_render"] };
  const splits = { id: "skl_splits", name: "splits", before: ["splitjoin"] };
  const framing = [{ id: "skl_zoom", name: "zoom", before: ["timeline_framing"] }, { id: "skl_screen", name: "screen", before: ["timeline_framing", "screen_area"] }];

  it("names the guide on the first call it is for, and never again", () => {
    const settled = new Set<string>();
    expect(unreadGuideNote("timeline_get", {}, [cards, splits], settled, true)).toBeUndefined();
    expect(unreadGuideNote("graphic_render", { html: "<p>" }, [cards, splits], settled, false)).toBe(
      "The editor has a guide to this kind of work: /cards (skillId \"skl_cards\"). " +
      "Unless its full text is already in this conversation, read it with skills_list before you go on, and bring what this call did in line with it. " +
      "It says how the editor likes this work done, within what they asked for: their request, their styles and saved shots, and the skills in your prompt win where they differ.");
    expect(unreadGuideNote("graphic_render", {}, [cards, splits], settled, false)).toBeUndefined();
  });

  it("knows work by the step, effect or setting a call names, and by nothing it only mentions", () => {
    const save = (ops: unknown[]) => unreadGuideNote("timeline_propose", { ops }, [splits], new Set(), false);
    expect(save([{ op: "splitJoin", at: 4 }])).toContain("/splits");
    expect(save([{ op: "addMarker", label: "a splitJoin here?" }])).toBeUndefined();
  });

  it("names every guide that fits for the model to choose from, with nothing to put right after a look", () => {
    const note = unreadGuideNote("screen_area", {}, framing, new Set(), true)!;
    expect(note).toContain("/screen");
    expect(note).not.toContain("/zoom");
    expect(note).not.toContain("bring what this call did");
    const both = unreadGuideNote("timeline_framing", {}, framing, new Set(), false)!;
    expect(both).toContain("guides to this kind of work: /zoom (skillId \"skl_zoom\") and /screen (skillId \"skl_screen\")");
    expect(both).toContain("Unless their full text is already in this conversation, read what fits with skills_list");
  });

  it("names none for a look at a picture's words, the finished edit's, or a saved shot, which is the editor's look already", () => {
    const reading = [{ id: "skl_screen", name: "screen", before: ["screen_reading"] }], settled = new Set<string>();
    for (const args of [{ picture: "page.png" }, { finished: true }]) expect(unreadGuideNote("screen_reading", args, reading, settled, true)).toBeUndefined();
    expect(unreadGuideNote("graphic_render", { shot: { shot: "Side card", from: 4, to: 9 } }, [cards], settled, false)).toBeUndefined();
    // Nothing was named, so the guide still is when its own work starts.
    expect(unreadGuideNote("screen_reading", {}, reading, settled, true)).toContain("/screen");
    expect(unreadGuideNote("graphic_render", {}, [cards], settled, false)).toContain("/cards");
  });
});
