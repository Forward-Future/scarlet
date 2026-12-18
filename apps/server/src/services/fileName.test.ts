import { expect, it } from "vitest";
import { shortFileName } from "./fileName.js";

it.each([
  ["a name that fits", "Final Cut.mp4", "Final Cut.mp4"],
  // 255 bytes, less the ending and room for " (10000)": 81 letters of three bytes.
  ["Japanese, three bytes a letter", "祭".repeat(156) + ".mp4", "祭".repeat(81) + ".mp4"],
  // 60 whole emoji of four bytes are 240 bytes. Half of one would be no character at all.
  ["emoji, four bytes and two units each", "🎬".repeat(90) + ".mp4", "🎬".repeat(60) + ".mp4"],
  ["one letter a byte", "a".repeat(300) + ".mp4", "a".repeat(160) + ".mp4"],
  ["no ending", "祭".repeat(156), "祭".repeat(82)],
])("shortens %s", (_what, name, short) => {
  expect(shortFileName(name)).toBe(short);
  expect(Buffer.byteLength(short.replace(/(\.mp4)?$/, " (10000)$1"))).toBeLessThanOrEqual(255);
});

it("keeps as many letters as it is asked to, and the ending", () => {
  expect(shortFileName("a".repeat(300) + ".pdf", 200)).toBe("a".repeat(200) + ".pdf");
});
