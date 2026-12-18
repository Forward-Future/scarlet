import { emptyTimeline, makeMediaClip, makeTrack, type MediaAsset, type MediaClip, type Timeline, type TranscriptWord } from "@scarlet/timeline";
import { describe, expect, it, vi } from "vitest";
import { goneBeforeSaid, highlightsAhead, laidOffTheVoice } from "./highlight-timing.js";

/** Words said one after another from `at`. */
const said = (text: string, at = 0, each = 0.5) => text.split(" ").map((word, i) => ({ text: word, start: at + i * each, end: at + (i + 1) * each }));
const on = (text: string, from: number, to = from + 1.5, picture = "post.png") => ({ picture, text, from, to });
const LINE = "I think that evidence is very thin.";
const DATED = "On December 5, 2025, OpenAI released its most capable model for coding yet", PAID = "The company said the new model will be available to all paid users";
// As a finished edit played it: the post came on, its highlight ran at once, and the line was read after “Jonas Nick from Blockstream says”.
const words = [...said("Jonas Nick from Blockstream says", 16.6, 0.4), ...said("I think that evidence is very thin", 19.6, 0.35)];

describe("highlightsAhead", () => {
  it("says how far a highlight runs ahead of its words, and when they are said", () => {
    expect(highlightsAhead([on(LINE, 18.3, 20)], words)).toEqual([
      "The highlight in post.png reaches “I think that evidence is very thin.” at 18.3 s, 1.3 s before those words are said (19.6 to 22.1 s).",
    ]);
  });

  it("puts the highlights of one picture in one note", () => {
    const quote = ["decade-old policy is not quite the", "same thing as discovering a", "new way through the old cipher"];
    const notes = highlightsAhead([...quote.map((text, i) => on(text, 7.6 + i * 2)), on(LINE, 18.3, 20, "other.png")], [...said(quote.join(" "), 11), ...words]);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/^Highlights in post\.png come on before their words are said: “decade-old policy is not quite the” at 7\.6 s \(said 11\.0 to 14\.0 s\), “same thing as discovering a” at 9\.6 s \(said 14\.0 to 16\.5 s\), “new way/);
    expect(notes[1]).toMatch(/^The highlight in other\.png reaches /);
  });

  it("goes by when the sweep gets to the words read, where only a part of the line is", () => {
    // “Technology (NIST)” ends the sentence before, and the voice begins at “post-quantum”, two seconds into a slow sweep.
    const line = on("Technology NIST post-quantum cryptography standards to accelerate", 10, 14.5);
    expect(highlightsAhead([line], said("post-quantum cryptography standards to accelerate", 11.4))).toEqual([]);
    expect(highlightsAhead([line], said("post-quantum cryptography standards to accelerate", 14))).toEqual([
      "The highlight in post.png reaches “post quantum cryptography standards to accelerate” at 11.1 s, 2.9 s before those words are said (14.0 to 16.5 s).",
    ]);
  });

  it.each([
    ["one timed by the voice", [on(LINE, 19.4)], words],
    ["one that comes on once its words have begun", [on(LINE, 20.5)], words],
    ["one that comes on as they end, and before they are said again", [on(LINE, 23)], [...words, ...said("I think that evidence is very thin", 26)]],
    ["words nobody says", [on("Replies to this post are off", 2)], words],
    ["a few of its words in another sentence", [on("what evidence is there that all of these keys are broken today", 18.3)], words],
    ["words said long after", [on(LINE, 5)], words],
    ["one on a word or two", [on("very thin", 18)], words],
    // Each comes on with the voice, whose first words aren't the line's, or stop partway through it.
    ["a date said in words", [on(DATED, 3, 3)], said("On December fifth twenty twenty five OpenAI released its most capable model for coding yet", 3, 0.35)],
    ["a figure said in words", [on("74.9% of developers in the survey said they use these tools", 3, 3)], said("seventy four point nine percent of developers in the survey said they use these tools", 3, 0.4)],
    ["a line opened another way", [on("Researchers at the lab found that the model could solve problems no one had", 3, 3)], said("So what these folks found is that the model could solve problems no one had", 3, 0.4)],
    ["initials read out as the names they stand for", [on("The FDA approved the first drug of its kind on Monday", 3)], said("The Food and Drug Administration approved the first drug of its kind on Monday", 3, 0.4)],
    ["a line with an aside in it", [on(PAID, 3, 10)], [...said("The company said", 3), ...said("and this is the part that surprised me", 4.5), ...said("the new model will be available to all paid users", 8.5)]],
    ["a line with a long pause in it", [on(PAID, 3, 3)], [...said("The company said", 3), ...said("the new model will be available to all paid users", 7.5)]],
    ["a line marked while it is talked about, between two readings", [on(PAID, 14)], [...said(`${PAID} and that matters more than people think`, 3), ...said(PAID, 20)]],
  ])("says nothing of %s", (_, highlights, heard) => expect(highlightsAhead(highlights, heard)).toEqual([]));

  it("names one whose line is said from partway in, where nothing was said meanwhile or its opening is long past", () => {
    const spoken = said("OpenAI released its most capable model for coding yet", 8);
    // Four words are left out of “On December 5, 2025”.
    expect(highlightsAhead([on(DATED, 5, 5)], spoken)).toHaveLength(1);
    expect(highlightsAhead([on(DATED, 2, 2)], [...said("and this is what everyone was waiting for all week", 2.5, 0.55), ...spoken])).toHaveLength(1);
    // The number of a list isn't said (2026-12-16).
    expect(highlightsAhead([on("1. 256-bit elliptic curves are likely broken", 3)], [...said("and here is what he told us about it", 1.2, 0.4), ...said("256 bit elliptic curves are likely broken", 5.1, 0.4)])).toHaveLength(1);
    // Talk that goes on for longer than a date takes to say.
    expect(highlightsAhead([on(DATED, 3)], [...said("this came out last week and people have been going crazy about it ever since", 3.05, 0.34), ...spoken])).toHaveLength(1);
  });

  it("names one whose line is read after a few of its words were said in another sentence", () => {
    expect(highlightsAhead([on(PAID, 3)], [...said("so what the new model will do for you is honestly kind of wild and here is exactly what they said", 1.8, 0.33), ...said(PAID, 9, 0.33)]))
      .toEqual([expect.stringMatching(/ at 3\.0 s, 6\.0 s before those words are said /)]);
  });
});

describe("goneBeforeSaid", () => {
  const POST = ["Shor’s Algorithm might be running successfully", "in a black project, which would mean many", "current encryption protocols are no longer secure."];
  // Read line after line from 0.3 s, its last word ending at 8.7 s.
  const read = said("Shor's algorithm might be running successfully in a black project which would mean many current encryption protocols are no longer secure", 0.3, 0.4);
  const post = (until?: number) => POST.map((text, i) => ({ ...on(text, 0.3 + i * 2.4, 2.5 + i * 2.4), ...(until !== undefined && { until }) }));

  // The card faded over the speaker's last words on a post in each of three finished edits (2026-12-16).
  it("names a picture that fades before its last line is said to the end", () => {
    expect(goneBeforeSaid(post(8.2), read, 8.5)).toEqual([
      "post.png is gone or half faded by 8.2 s, before the voice is done with “current encryption protocols are no longer secure.” (5.9 to 8.7 s).",
    ]);
  });

  it("names a clip that ends before they are", () => {
    expect(goneBeforeSaid(post(), read, 7.5)).toEqual([expect.stringMatching(/^post\.png is gone or half faded by 7\.5 s, before the voice is done with “current encryption protocols/)]);
  });

  it("says one thing of a picture that leaves as it is read: when its last line is said", () => {
    expect(goneBeforeSaid(post(4), read, 9)).toEqual([expect.stringContaining("gone or half faded by 4.0 s, before the voice is done with “current encryption protocols are no longer secure.” (5.9 to 8.7 s)")]);
  });

  it.each([
    ["one that stays to the last word", post(8.7), read, 9],
    ["one that is half gone as the last word dies away", post(8.55), read, 8.7],
    ["one with a last word the transcript stretches over the pause after it", post(8.9), [...read.slice(0, -1), { text: "secure.", start: 8.3, end: 9.8 }], 9],
    ["words read again once it has left", [on(POST[0]!, 0.3)].map(h => ({ ...h, until: 4 })), [...said(POST[0]!, 0.3, 0.4), ...said(POST[0]!, 9, 0.4)], 5],
    ["words nobody says", [{ ...on("Replies to this post are off", 2), until: 4 }], read, 5],
  ])("says nothing of %s", (_, highlights, heard, end) => expect(goneBeforeSaid(highlights, heard, end)).toEqual([]));
});

describe("laidOffTheVoice", () => {
  const card = (graphic: Partial<NonNullable<MediaAsset["graphic"]>>) => [
    { id: "camera", kind: "video", name: "Camera", duration: 900, hasAudio: true }, { id: "card", kind: "graphic", name: "Kobeissi", duration: 24, graphic: { source: "graphics/a/index.html", ...graphic } },
  ] as MediaAsset[];
  const media = card({ highlights: [on("decade-old policy is not quite the", 6, 7.5), on("same thing as discovering a", 9, 11.5)] });
  /** The camera plays from 100 s of its recording, with the card over it from `at`. */
  const laid = (at: number, change: Partial<MediaClip> = {}) => {
    const tl = emptyTimeline("prj"), track = makeTrack("video", "Graphics");
    tl.version = "saved";
    tl.tracks[0]!.clips.push(makeMediaClip("camera", 100, 160, 0));
    track.clips.push({ ...makeMediaClip("card", 0, 24, at), id: "card_clip", ...change });
    tl.tracks.push(track);
    return tl;
  };
  // Said from 16 s of the edit.
  const spoken: TranscriptWord[] = said("decade-old policy is not quite the same thing as discovering a", 116);
  const voice = (heard?: { words: TranscriptWord[]; covered: Array<{ start: number; end: number }> }) => ({ projectId: "prj", unread: vi.fn(), read: vi.fn(async () => spoken),
    client: { dialogueVerbatimWords: vi.fn(async () => heard ?? { words: [], covered: [] }) } as never });
  const ahead = (before: Timeline | null, after: Timeline, assets = media, v = voice()) => laidOffTheVoice(v, before, after, assets);

  // Drawn for a card starting at 633.5 s and laid at 630, every line ran ahead of the voice (2026-12-16).
  it("names the highlights of a card laid earlier than it was drawn for, and not of one laid where it was", async () => {
    expect(await ahead(null, laid(10))).toEqual([]);
    expect(await ahead(null, laid(6.5))).toEqual([{ clip: "card_clip", name: "Kobeissi", from: 6.5, to: 30.5,
      notes: ["Highlights in post.png come on before their words are said: “decade-old policy is not quite the” at 6.0 s (said 9.5 to 12.5 s), “same thing as discovering a” at 9.0 s (said 12.5 to 15.0 s)."] }]);
  });

  it("goes by the part of the card that plays, and its speed", async () => {
    // Its first 3.5 s left out, the card's words and highlights meet again.
    expect(await ahead(null, laid(13.5, { sourceIn: 3.5 }))).toEqual([]);
    expect(await ahead(null, laid(10, { sourceIn: 3.5 }))).toMatchObject([{ notes: [expect.stringContaining("at 6.0 s (said 9.5 to 12.5 s)")] }]);
    // A highlight that comes on after the card has left, or in a card held still, isn't seen to come on.
    expect(await ahead(null, laid(6.5, { sourceOut: 5.9 }))).toEqual([]);
    expect(await ahead(null, laid(6.5, { freezeFrame: true }))).toEqual([]);
  });

  it("names a card cut off, or faded, before the voice is done with its last line", async () => {
    expect(await ahead(null, laid(10, { sourceOut: 10.5 }))).toMatchObject([{ to: 20.5, notes: ["post.png is gone or half faded by 10.5 s, before the voice is done with “same thing as discovering a” (9.0 to 11.3 s)."] }]);
    const faded = card({ highlights: media[1]!.graphic!.highlights!.map(h => ({ ...h, until: 11 })) });
    expect(await ahead(null, laid(10, { sourceOut: 11.5 }), faded)).toMatchObject([{ notes: [expect.stringContaining("gone or half faded by 11.0 s")] }]);
    // By the clip's own fade.
    expect(await ahead(null, laid(10, { sourceOut: 11.5, videoFadeOut: 1 }))).toMatchObject([{ notes: [expect.stringContaining("gone or half faded by 11.0 s")] }]);
    expect(await ahead(null, laid(10, { sourceOut: 11.5 }))).toEqual([]);
  });

  it("looks again when the words under a card moved, and says nothing of one this save left alone", async () => {
    const before = laid(6.5), moved = laid(6.5);
    expect(await ahead(before, laid(6.5))).toEqual([]);
    moved.tracks[0]!.clips = [{ ...makeMediaClip("camera", 102, 160, 0), id: before.tracks[0]!.clips[0]!.id }];
    expect(await ahead(before, moved)).toMatchObject([{ notes: [expect.stringContaining("(said 7.5 to 10.5 s)")] }]);
  });

  it("goes by the take that plays where the transcript has the line at one that doesn't", async () => {
    const heard = voice({ words: said("decade-old policy is not quite the same thing as discovering a", 119.5), covered: [{ start: 100, end: 160 }] });
    expect(await ahead(null, laid(10), media, heard)).toMatchObject([{ notes: [expect.stringContaining("(said 9.5 to 12.5 s)")] }]);
  });

  it("reads no words where no graphic has a highlight of its own", async () => {
    const v = voice();
    expect(await ahead(null, laid(6.5), card({}), v)).toEqual([]);
    expect(v.read).not.toHaveBeenCalled();
  });
});
