import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DictationSpeed, SLOW_MS } from "./dictationSpeed.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "dictation-speed-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("keeps the large model for dictation while it keeps up, and hands over after two slow readings in a row", async () => {
  const log = vi.fn();
  const file = join(dir, "dictation-speed.json");
  const speed = new DictationSpeed(file, log);
  speed.noteLarge(SLOW_MS + 1);
  expect(speed.largeTooSlow).toBe(false);
  speed.noteLarge(1_200);
  speed.noteLarge(SLOW_MS + 1);
  expect(speed.largeTooSlow).toBe(false);
  speed.noteLarge(SLOW_MS + 500);
  expect(speed.largeTooSlow).toBe(true);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("smaller model reads dictations on this computer"));
  await vi.waitFor(async () => expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ tooSlow: true }));
  // Remembered when Scarlet starts again.
  expect(new DictationSpeed(file).largeTooSlow).toBe(true);
});

it("starts fresh without a saved record or with an unreadable one", () => {
  expect(new DictationSpeed(join(dir, "missing.json")).largeTooSlow).toBe(false);
  expect(new DictationSpeed().largeTooSlow).toBe(false);
});
