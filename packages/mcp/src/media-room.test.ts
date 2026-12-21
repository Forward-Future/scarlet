import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { mediaRoom } from "./media-room.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-media-room-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("says how full a conversation is once half its room is gone, and not to open the file that would end it", async () => {
  const room = mediaRoom(18_000_000, () => dir);
  expect(await room.note()).toBeUndefined();
  await room.add(8_000_000);
  expect(await room.note()).toBeUndefined();
  await room.add(4_000_000);
  expect(await room.note()).toMatch(/^This run has been handed 12 MB of sound and video, and one conversation of yours holds about 18 MB/);
  // Said once for what was handed over, not after every call.
  expect(await room.note()).toBeUndefined();
  await room.add(6_500_000);
  expect(await room.note()).toMatch(/^Don't open this file here\. This run has been handed 18\.5 MB .*subagent/);
});

it("counts what a conversation carried on after a stop had already opened", async () => {
  for (const name of ["listen", "watch"]) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "earlier"), Buffer.alloc(3000));
  }
  const room = mediaRoom(10_000, () => dir);
  await room.add(500);
  expect(await room.note()).toMatch(/handed 0 MB/);
  expect(await room.clip(1)).toBe(5000);
});

it("fits watching a whole edit through in part of the room, and leaves a clip that fits alone", async () => {
  const room = mediaRoom(18_000_000, () => dir);
  // Twelve minutes, in clips of two: ordinary size.
  expect(await room.clip(120, 737)).toBeUndefined();
  // Thirty-five minutes: each clip gets its share.
  expect(await room.clip(120, 2100)).toBe(720_000);
  // Two hours can't be watched in one conversation: a clip is never made too small to watch.
  expect(await room.clip(120, 7200)).toBe(600_000);
  // Half an hour of a recording in one clip.
  expect(await room.clip(1800)).toBe(12_600_000);
  await room.add(17_000_000);
  expect(await room.clip(120, 737)).toBe(1_000_000);
});
