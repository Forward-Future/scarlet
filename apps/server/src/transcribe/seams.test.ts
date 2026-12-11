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
