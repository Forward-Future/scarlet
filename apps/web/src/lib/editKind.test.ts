import { describe, expect, it } from "vitest";
import { REVISED_CHECK, type ThreadEdit } from "@scarlet/shared";
import { checkBody, editCardContent, editFocus, editKindWord, editNote, editRowTitle, editRowWord } from "./editKind";

const edit = (extra: Partial<ThreadEdit>): ThreadEdit => ({ changeId: "c", spot: 0, label: "An edit", range: { start: 27, end: 200 }, previous: [], ...extra });

describe("drawing an applied edit on the timeline", () => {
  it("outlines a sound fix and names it, instead of hatching it like removed footage", () => {
    expect(editFocus(edit({ kind: "audio" }), 3000)).toMatchObject({ band: { start: 27, end: 200 }, bandLabel: "Audio", tone: "kept" });
    expect(editFocus(edit({ kind: "zoom", range: { start: 40, end: 44 } }), 3000)).toMatchObject({ bandLabel: "Zoom", tone: "kept" });
  });

  it("never leaves a band blank: a mix is named as its row is, a moment as its card is", () => {
    expect(editFocus(edit({ kind: "other" }), 3000)).toMatchObject({ bandLabel: "Edit", tone: "kept" });
    expect(editFocus(edit({}), 3000)).toMatchObject({ bandLabel: "Edit" });
    expect(editFocus(edit({ kind: "other", marker: true }), 3000)).toMatchObject({ bandLabel: "To do" });
    // A spot Scarlet changed nothing at, to ask the editor to check it, says so.
    expect(editFocus(edit({ kind: "other", onlyCheck: true }), 3000)).toMatchObject({ bandLabel: "Check" });
    expect(editFocus(edit({ kind: "other" }), 3000, "2 edits")).toMatchObject({ bandLabel: "2 edits" });
  });

  it("says Put back for footage put back, on its row and its card as in the sentence, never Added", () => {
    expect([editKindWord(edit({ kind: "restore" })), editRowWord(edit({ kind: "restore" }))]).toEqual(["Put back", "Put back"]);
  });

  it("labels a relocated passage Move in the list, on the card and on the timeline", () => {
    const moved = edit({ kind: "move", range: { start: 12, end: 20 } });
    expect(editRowWord(moved)).toBe("Move");
    expect(editKindWord(moved)).toBe("Move");
    expect(editFocus(moved, 60)).toMatchObject({ band: moved.range, bandLabel: "Move", tone: "kept" });
  });

  it("marks footage put back as added, with how much", () => {
    expect(editFocus(edit({ kind: "restore", range: { start: 555.4, end: 556.6 } }), 3000))
      .toMatchObject({ bandLabel: "Put back · 1.2 s", tone: "added" });
    // A hair under ten seconds reads as ten, not "10.0".
    expect(editFocus(edit({ kind: "restore", range: { start: 100, end: 109.97 } }), 3000)).toMatchObject({ bandLabel: "Put back · 10 s" });
    expect(editFocus(edit({ kind: "restore", range: { start: 100, end: 112.4 } }), 3000)).toMatchObject({ bandLabel: "Put back · 12 s" });
  });

  it("marks a removal with a line at its join", () => {
    expect(editFocus(edit({ kind: "cut", at: 61, range: { start: 59.5, end: 62.5 } }), 3000))
      .toMatchObject({ band: { start: 61, end: 61 }, bandLabel: "Cut" });
  });

  it("names a graphic Scarlet laid over the picture apart from B-roll, and B-roll apart from other overlays", () => {
    expect(editKindWord(edit({ kind: "graphic" }))).toBe("Graphic");
    expect(editKindWord(edit({ kind: "broll" }))).toBe("B-roll");
    expect(editKindWord(edit({ kind: "overlay" }))).toBe("Overlay");
  });

  it("leaves an assembly or a mixed edit unnamed", () => {
    expect(editKindWord(edit({ kind: "other" }))).toBeUndefined();
    expect(editKindWord(edit({}))).toBeUndefined();
  });

  it("gives every row in a list a word, a cut and a mix included", () => {
    expect(editRowWord(edit({ kind: "zoom" }))).toBe("Zoom");
    expect(editRowWord(edit({ beforeCut: { version: "v1", removed: { start: 1, end: 2 } } }))).toBe("Cut");
    expect(editRowWord(edit({ kind: "other" }))).toBe("Edit");
    expect(editRowWord(edit({ kind: "other", marker: true }))).toBe("To do");
  });

  it("prefers the short edit label over a longer summary sentence for list rows, falling back to summary when blank", () => {
    expect(editRowTitle({ label: "Joint Statement full-screen card", summary: "Placed a full-screen Forward Future editorial card for the eight-company joint statement." }))
      .toBe("Joint Statement full-screen card");
    expect(editRowTitle({ label: "   ", summary: "Shortened the pause after 'encryption.'" }))
      .toBe("Shortened the pause after 'encryption.'");
  });
});

describe("the note on an applied edit's card", () => {
  it("shows the reason with a review cue, separately from the summary", () => {
    const reason = "The restart carries the full score.";
    const edited = { label: "Mute the false start", summary: "Muted 0.1 seconds.", reason };
    expect(editNote(edited)).toBe(reason);
    expect(editNote({ ...edited, check: "Listen for the full score" })).toBe(`${reason} Listen for the full score`);
  });
  it("is Scarlet's summary of the edit and nothing else, flagged or not", () => {
    const summary = "Muted the call audio and the screen recording's demo sound, leaving only the camera mic";
    expect(editNote(edit({ label: "Use camera mic, mute call audio", check: "Screen recording's demo sound is muted too", summary }))).toBe(summary);
    expect(editNote(edit({ label: "Trim the false start", summary: "Trimmed the false start" }))).toBe("Trimmed the false start");
    // A doubt a later request raised about it follows the sentence written when it was made.
    expect(editNote({ ...edit({ label: "Carry the quotation", summary: "Kept the quotation into the reaction", check: "Black gap and overlapping lines" }),
      recheck: "2026-11-14T17:52:00.000Z" })).toBe("Kept the quotation into the reaction. Black gap and overlapping lines.");
  });

  it("leads a marker's note with what it asks of the editor, said once", () => {
    const marked = "Marked “throw it on the screen now” where the boat comparison belongs.";
    expect(editNote(edit({ label: "Boat comparison footage", check: "Add the other boat renders", summary: marked, marker: true })))
      .toBe("Add the other boat renders. Marked “throw it on the screen now” where the boat comparison belongs.");
    expect(editNote(edit({ label: "Boat comparison footage", check: "Add the other boat renders", reason: "You asked for it on screen here.", marker: true })))
      .toBe("Add the other boat renders. You asked for it on screen here.");
    // Said already, it isn't said twice — in either order.
    const asked = "Marked where the boat comparison belongs: add the other boat renders.";
    expect(editNote(edit({ label: "Boat comparison footage", check: "Add the other boat renders", summary: asked, marker: true }))).toBe(asked);
    expect(editNote(edit({ label: "Boat comparison footage", todo: "Show the other boat renders where you mention them.", reason: "Where you mention them", marker: true })))
      .toBe("Show the other boat renders where you mention them.");
    // Closing question marks stay intact when a reason follows.
    expect(editNote(edit({ label: "Aviation timeline", todo: "Show an aviation timeline here?", reason: "Keeps the story moving.", marker: true })))
      .toBe("Show an aviation timeline here? Keeps the story moving.");
  });

  it("leads a marker's note with what Scarlet raised about it since, such as the clip it found for the spot", () => {
    const todo = "Insert the Kontorovich clip here.";
    const found = "Found it, from 8:28: https://www.youtube.com/watch?v=zqzk43bSdDI&t=508s";
    expect(editNote(edit({ label: "Kontorovich clip", todo, check: found, recheck: "2026-11-24T01:43:07.000Z", marker: true }))).toBe(`${found}. ${todo}`);
    // The marker's own words, raised again as they are, are said once.
    expect(editNote(edit({ label: "Kontorovich clip", todo, check: "Insert the Kontorovich clip here", recheck: "2026-11-24T01:43:07.000Z", marker: true }))).toBe(todo);
  });

  it("keeps leading a revised marker's note with what it asks, not with the word for the revision", () => {
    const why = "Moved to where you say the boat line.";
    expect(editNote(edit({ label: "Boat comparison footage", check: REVISED_CHECK, todo: "Add the other boat renders", summary: why, marker: true })))
      .toBe("Add the other boat renders. Moved to where you say the boat line.");
    // A marker the model gave no reason to look asks what the marker itself says.
    expect(editNote(edit({ label: "Boat comparison footage", check: "Comparison footage needed", todo: "Comparison footage needed", marker: true })))
      .toBe("Comparison footage needed");
  });

  it("draws a marker at a point as a plain line, not a red cut", () => {
    const focus = editFocus(edit({ kind: "other", marker: true, at: 144, range: { start: 142.5, end: 145.5 } }), 3000);
    expect(focus).toMatchObject({ band: { start: 144, end: 144 }, tone: "kept" });
    expect(focus?.bandLabel).toBeUndefined();
  });

  it("reads an edit saved without a summary as its title, then its reason to look", () => {
    expect(editNote(edit({ label: "Trim the false start" }))).toBe("Trim the false start");
    expect(editNote(edit({ label: "Raise narration volume.", check: "Room tone comes up with it" }))).toBe("Raise narration volume. Room tone comes up with it");
  });
});

describe("structured edit card content", () => {
  it("separates check and plain note, strips standalone source URLs, and avoids duplicating the check", () => {
    const content = editCardContent(edit({
      label: "The warning, joint statement and market reaction",
      reason: "Plotted Dec 2–3 prices from Yahoo Finance. https://finance.yahoo.com/quote/BTC-USD/history and https://finance.yahoo.com/quote/NET/history. Check the market window.",
      check: "Check the market window.",
    }));
    expect(content).toEqual({
      checks: [{ text: "Check the market window.", index: 0 }],
      note: "Plotted Dec 2–3 prices from Yahoo Finance.",
    });
  });

  it("omits Revised sentinel from checks and keeps the note clean", () => {
    expect(editCardContent(edit({ label: "wrap", check: REVISED_CHECK, summary: "Kept the wrap's last word" }))).toEqual({
      checks: [],
      note: "Kept the wrap's last word",
    });
  });

  it("keeps found links intact on a to-do marker's recheck line while keeping the to-do ask as the note", () => {
    const content = editCardContent(edit({
      label: "Kontorovich clip",
      marker: true,
      todo: "Insert the Kontorovich clip here.",
      check: "Found it, from 8:28: https://www.youtube.com/watch?v=zqzk43bSdDI&t=508s",
      recheck: "2026-11-24T01:43:07.000Z",
    }));
    expect(content).toEqual({
      checks: [{ text: "Found it, from 8:28: https://www.youtube.com/watch?v=zqzk43bSdDI&t=508s", index: 0 }],
      note: "Insert the Kontorovich clip here.",
    });
  });

  it("uses reviewSays on located checks and keeps multiple checks distinct", () => {
    const single = editCardContent(edit({
      label: "Assembled the opening",
      check: "At 0:10, should the demo switch?",
      reviewSays: "Should the demo switch?",
      reviewRange: { start: 10, end: 10 },
      reason: "Plays with the camera mic.",
    }), true);
    expect(single).toEqual({
      checks: [{ text: "Should the demo switch?", range: { start: 10, end: 10 }, index: 0 }],
      note: "Plays with the camera mic.",
    });

    const multi = editCardContent(edit({
      label: "Opening visuals",
      reason: "Shows the charts beside you.",
      checks: [
        { check: "Small print on phone.", reviewRange: { start: 5, end: 6 } },
        { check: "Check the market window.", reviewRange: { start: 18, end: 21 } },
      ],
    }), true);
    expect(multi.checks).toEqual([
      { text: "Small print on phone.", range: { start: 5, end: 6 }, index: 0 },
      { text: "Check the market window.", range: { start: 18, end: 21 }, index: 1 },
    ]);
    expect(multi.note).toBe("Shows the charts beside you.");
  });
});

it("keeps complete review sentences intact and cleans redundant label prefixes", () => {
  expect(checkBody("Check the web captures of the NSA, joint statement, Musk and TradingView’s highlighted Dec 3 moves."))
    .toBe("Check the web captures of the NSA, joint statement, Musk and TradingView’s highlighted Dec 3 moves.");
  expect(checkBody("Check that “bug, which” has one clean “wh” after the trim."))
    .toBe("Check that “bug, which” has one clean “wh” after the trim.");
  expect(checkBody("Check that the date is correct.")).toBe("Check that the date is correct.");
  expect(checkBody("Check: are the names right?")).toBe("Are the names right?");
  expect(checkBody("Review: check the opening.")).toBe("Check the opening.");
  expect(checkBody("Check – does the pause feel tight?")).toBe("Does the pause feel tight?");
  expect(checkBody("Check: https://example.org")).toBe("https://example.org");
  expect(checkBody("Check: iOS captions overlap.")).toBe("iOS captions overlap.");
  for (const cue of ["Does it flow?", "Listen to the join.", "Check-in starts at noon.", "Checklist", "Check", "[Check the source](https://example.org)"]) {
    expect(checkBody(cue)).toBe(cue);
  }
});
