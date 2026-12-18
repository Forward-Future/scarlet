import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, type TranscriptWord } from "@scarlet/timeline";
import { partLeftovers, shortPiecesInPart } from "./dialogue-leftovers.js";
import type { TimelineWord } from "./timeline-perception.js";

/** A recording played from its start, so timeline and source seconds agree. Each word is 0.3 s long. */
function said(line: Array<[text: string, start: number]>) {
  const source: TranscriptWord[] = line.map(([text, start]) => ({ text, start, end: start + .3 }));
  const words: TimelineWord[] = source.map((w, index) => ({ mediaId: "mic", index, text: w.text, start: w.start, end: w.end }));
  return { words, transcripts: new Map([["mic", source]]) };
}

describe("what a saved part still plays", () => {
  it("lists a pause by how long it plays with the cuts out, and names the word that trims an untouched one", () => {
    const { words, transcripts } = said([["one", 0], ["two", .4], ["three", 2], ["four", 5.3], ["five", 5.7], ["six", 6.6]]);
    // “two” to “three” plays 1.3 s untouched. “three” to “four” was 3 s and a cut leaves 1 s of it. “five” to “six” is 0.6 s.
    // Asked for pauses from 0.75 s, the first two are listed.
    const { pauses } = partLeftovers(words, [{ start: 2.8, end: 4.8 }], [], transcripts, .75);
    expect(pauses).toEqual([
      { mediaId: "mic", start: .7, source: { start: .7, end: 2 }, seconds: 1.3, after: "two", before: "three", afterWord: 1 },
      { mediaId: "mic", start: 2.3, source: { start: 2.3, end: 5.3 }, seconds: 1, after: "three", before: "four" },
    ]);
    // Trimmed to the beat it is gone, and a pause the part chose to keep is not brought up again.
    expect(partLeftovers(words, [{ start: 2.45, end: 5.2 }], [{ start: .8, end: 1.9 }], transcripts, .75).pauses).toEqual([]);
    // With no length given, every pause above the rhythm of speech is listed, the 0.6 s one too: the agent judges them.
    expect(partLeftovers(words, [{ start: 2.8, end: 4.8 }], [], transcripts).pauses.map(p => p.seconds)).toEqual([1.3, 1, .6]);
  });

  it("reports a long phrase doubled by a ripple on the clock of the saved part", () => {
    const phrase = "listen for the bell at noon".split(" ");
    const take = (start: number): Array<[string, number]> => phrase.map((text, i) => [text, start + .4 * i]);
    const { words, transcripts } = said([...take(1), ...take(63), ["tomorrow.", 65.4]]);
    // There is a minute between takes in the recording, one second once the cut is out.
    expect(partLeftovers(words, [], [], transcripts).repeats).toEqual([]);
    expect(partLeftovers(words, [{ start: 3.5, end: 62.2 }], [], transcripts).repeats).toEqual([
      { mediaId: "mic", start: 1, source: 1, fromWord: 0, toWord: 5, text: [...phrase, ...phrase].join(" "), atJoin: true, pause: 1 },
    ]);
  });

  it("finds words said twice in a row, a restart the part left and a word its own join doubled", () => {
    const { words, transcripts } = said([["here's", 0], ["the", .35], ["plate", .7], ["here's", 1.2], ["the", 1.55], ["plate.", 1.9],
      ["It", 2.4], ["is", 2.8], ["uh", 3.2], ["is", 3.6], ["good.", 4], ["Good", 4.5], ["then.", 4.9]]);
    // The cut takes “uh” out and leaves “is is”.
    const { repeats } = partLeftovers(words, [{ start: 3.15, end: 3.55 }], [], transcripts);
    expect(repeats).toEqual([
      { mediaId: "mic", start: 0, source: 0, text: "here's the plate here's the plate.", fromWord: 0, toWord: 2, atJoin: false, pause: .2 },
      { mediaId: "mic", start: 2.8, source: 2.8, text: "is is", fromWord: 7, toWord: 7, atJoin: true, pause: .1 },
    ]);
    // “good. Good” ends one sentence and starts the next. With the first saying cut, nothing repeats.
    expect(partLeftovers(words, [{ start: -1, end: 1.1 }, { start: 2.75, end: 3.55 }], [], transcripts).repeats).toEqual([]);
  });

  it("still flags a single-word repeat across sentence punctuation when a cut joins the two words", () => {
    const { words, transcripts } = said([["Yeah.", 1], ["wait", 2], ["Yeah,", 6], ["so", 6.4]]);
    // A cut removes “wait” and joins “Yeah.” straight into “Yeah,”.
    const { repeats } = partLeftovers(words, [{ start: 1.35, end: 5.95 }], [], transcripts);
    expect(repeats).toEqual([
      { mediaId: "mic", start: 1, source: 1, text: "Yeah. Yeah,", fromWord: 0, toWord: 0, atJoin: true, pause: .1 },
    ]);
  });

  it("finds sub-second pieces stranded between two cuts on the continued timeline", () => {
    const tl = emptyTimeline("prj_test");
    // Three segments of m1 with two jump cuts: a 0.6 s reaction (“Look at that.”) stranded between two 3 s cuts,
    // followed by a 1.5 s segment (not short).
    tl.tracks[0]!.clips.push(
      makeMediaClip("m1", 0, 5, 0),
      makeMediaClip("m1", 8, 8.6, 5),
      makeMediaClip("m1", 11.6, 13.1, 5.6),
      makeMediaClip("m1", 16, 20, 7.1),
    );
    const transcripts = new Map<string, TranscriptWord[]>([["m1", [
      { text: "Before.", start: 4.2, end: 4.8 },
      { text: "Look", start: 8.05, end: 8.2 },
      { text: "at", start: 8.2, end: 8.32 },
      { text: "that.", start: 8.32, end: 8.55 },
      { text: "After", start: 11.7, end: 12.1 },
      { text: "line.", start: 12.2, end: 12.8 },
    ]]]);
    expect(shortPiecesInPart(tl, { start: 0, end: 11 }, transcripts)).toEqual([
      {
        from: 5, to: 5.6, seconds: .6, mediaId: "m1", source: { start: 8, end: 8.6 },
        plays: "Look at that.", fromWord: 1, toWord: 3,
        before: "Before.", after: "After line.", cutBefore: 3, cutAfter: 3,
        silenceBefore: 3, silenceAfter: 3,
      },
    ]);
    // Outside the part's span, nothing is returned.
    expect(shortPiecesInPart(tl, { start: 6, end: 11 }, transcripts)).toEqual([]);
  });

  it("includes removedBefore and removedAfter on shortPiecesInPart when adjacent cuts took out words", () => {
    const tl = emptyTimeline("prj_test");
    tl.tracks[0]!.clips.push(
      makeMediaClip("m1", 0, 5, 0),
      makeMediaClip("m1", 8, 8.6, 5),
      makeMediaClip("m1", 9.0, 13.0, 5.6),
    );
    const transcripts = new Map<string, TranscriptWord[]>([["m1", [
      { text: "Before.", start: 4.2, end: 4.8 },
      { text: "abandoned", start: 5.5, end: 6.2 },
      { text: "start", start: 6.3, end: 6.9 },
      { text: "Look", start: 8.05, end: 8.2 },
      { text: "at", start: 8.2, end: 8.32 },
      { text: "that.", start: 8.32, end: 8.55 },
      { text: "is", start: 8.7, end: 8.9 },
      { text: "After", start: 9.2, end: 9.6 },
    ]]]);
    expect(shortPiecesInPart(tl, { start: 0, end: 11 }, transcripts)).toEqual([
      {
        from: 5, to: 5.6, seconds: .6, mediaId: "m1", source: { start: 8, end: 8.6 },
        plays: "Look at that.", fromWord: 3, toWord: 5,
        before: "Before.", after: "After", cutBefore: 3, cutAfter: .4,
        removedBefore: "abandoned start", removedAfter: "is",
        silenceBefore: 1.1, silenceAfter: .1,
      },
    ]);
  });

  it("flags stem/prefix doubled words directly across a mid-sentence cut join without flagging sentence boundaries", () => {
    const { words, transcripts } = said([
      ["flying", 0], ["cars,", .4], ["uh", .8], ["car", 1.2], ["flying", 1.6],
      ["model.", 3.0], ["um", 3.5], ["Models", 4.0], ["are", 4.4],
    ]);
    const { repeats } = partLeftovers(words, [{ start: .75, end: 1.15 }, { start: 3.45, end: 3.95 }], [], transcripts);
    expect(repeats).toEqual([
      { mediaId: "mic", start: .4, source: .4, text: "cars, car", fromWord: 1, toWord: 1, atJoin: true, pause: .1 },
    ]);
  });
});
