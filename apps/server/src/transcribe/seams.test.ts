import type { TranscriptSegment } from "@scarlet/timeline";
import { expect, it } from "vitest";
import { savedWindows } from "./seams.js";

function segment(text: string, start: number, end: number) {
  return { id: text, text, start, end, words: [{ text, start, end }] };
}

it("saves the last word once when two windows hand over at the end of the file", () => {
  const checkpoints: [number, string[]][] = [];
  const windows = savedWindows(0, (time, chunk) => checkpoints.push([time, chunk.map(s => s.text)]));
  const last = segment("finish", 599.8, 600.5);
  windows.add([segment("start", 0, 1), last], 0, 600, false);
  expect(windows.add([last], 600, 600.5, true)).toBe(600.5);
  expect(checkpoints).toEqual([[592, ["start"]], [600.5, ["finish"]]]);
});

it("keeps words after the shared word even when the first reading ran to the end", () => {
  const checkpoints: [number, string[]][] = [];
  const windows = savedWindows(592, (time, chunk) => checkpoints.push([time, chunk.map(s => s.text)]));
  windows.add([segment("almost", 599.8, 600.5)], 592, 600, false);
  windows.add([segment("almost", 599.8, 600), segment("done", 600, 600.5)], 600, 600.5, true);
  expect(checkpoints).toEqual([[600.5, ["almost", "done"]]]);
});

type Said = Array<[text: string, start: number]>;
/** A line whose words each take 0.4 s. */
const line = (id: string, words: Said): TranscriptSegment => ({ id, text: words.map(w => w[0]).join(" "), start: words[0]![1], end: words.at(-1)![1] + 0.4,
  words: words.map(([text, start]) => ({ text, start, end: start + 0.4 })) });

it("gives the later part of a line saved in two an ID of its own", () => {
  const saved: TranscriptSegment[] = [];
  const windows = savedWindows(0, (_through, chunk) => saved.push(...chunk));
  // The first window is saved up to 592 s, inside its line. The rest of the line waits for the window after it.
  windows.add([line("early", [["one", 590], ["two", 591], ["three", 593], ["four", 594]])], 0, 600, false);
  windows.add([line("late", [["three", 593], ["four", 594], ["five", 595]])], 600, 700, true);
  expect(saved.map(s => s.text)).toEqual(["one two", "three four", "five"]);
  expect(saved[0]!.id).toBe("early");
  expect(new Set(saved.map(s => s.id)).size).toBe(3);
});

// The words were saved up to 592 s when the transcription stopped, and it is read again from a few seconds before.
it.each<[string, Said, Said, string]>([
  ["the last saved word a little later", [["one", 590.4], ["two", 591.7]], [["one", 590.6], ["two", 592.1], ["three", 593]], "one two three"],
  ["the first unsaved word a little earlier", [["one", 590.4]], [["one", 590.3], ["two", 591.6], ["three", 593]], "one two three"],
  ["the last saved word as another word", [["one", 590.4], ["too", 591.5]], [["one", 590.4], ["two", 591.5], ["three", 593]], "one too three"],
  ["no word that was saved", [["one", 580]], [["um", 590], ["two", 592.1], ["three", 593]], "one two three"],
  ["a dash after the last saved word, and the next one a little earlier", [["one", 590.3], ["—", 590.8]], [["one", 590.3], ["two", 591.6], ["three", 593]], "one — two three"],
  ["the dash after the last saved word too", [["one", 590.3], ["—", 590.8]], [["one", 590.3], ["—", 590.9], ["two", 591.6], ["three", 593]], "one — two three"],
  ["the dash after the last saved word, and nothing more", [["one", 590.3], ["—", 590.8]], [["one", 590.3], ["—", 590.9]], "one —"],
])("writes each word once when a stopped transcription carries on and hears %s", (_heard, before, again, said) => {
  const saved = [line("before", before)];
  const windows = savedWindows(592, (_through, chunk) => saved.push(...chunk), [...saved]);
  windows.add([line("again", again)], 592, 700, true);
  expect(saved.map(s => s.text).join(" ")).toBe(said);
});
