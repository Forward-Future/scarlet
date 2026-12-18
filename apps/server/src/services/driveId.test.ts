import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { driveId } from "./driveId.js";

const { platform } = process;
afterEach(() => { Object.defineProperty(process, "platform", { value: platform }); });

it.skipIf(platform === "win32")("finds a card's ID among the drives Linux lists", async () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  const byId = mkdtempSync(join(tmpdir(), "scarlet-drive-id-"));
  try {
    // Linux lists a link to each drive. Two devices that every computer has stand in for them, and one isn't there any more.
    for (const [id, device] of [["0F1E-2D3C", "/dev/gone"], ["1A2B-3C4D", "/dev/null"], ["5E6F-7081", "/dev/zero"]]) symlinkSync(device!, join(byId, id!));
    const card = (await stat("/dev/zero", { bigint: true })).rdev;
    expect(await driveId("/media/card", card, byId)).toBe("5E6F-7081");
    expect(await driveId("/media/card", 0n, byId)).toBeUndefined();
    await expect(driveId("/media/card", card, join(byId, "none"))).rejects.toThrow(/ENOENT/);
  } finally {
    rmSync(byId, { recursive: true });
  }
});

it.skipIf(platform !== "darwin")("reads a drive's ID on a Mac by any folder on it", async () => {
  // Every Mac keeps the user's files and what it starts from on two drives, as far as programs can tell.
  const [files, folder, start] = await Promise.all(["Data", "Data/Users/Shared", "Preboot"].map(name => driveId("/System/Volumes/" + name, 0n)));
  const id = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/;
  expect(files).toMatch(id);
  expect(folder).toBe(files);
  expect(start).toMatch(id);
  expect(start).not.toBe(files);
  // A drive without one is no error, and neither is a folder that isn't there any more.
  expect(await driveId("/dev", 0n)).toBeUndefined();
  expect(await driveId("/Volumes/not there", 0n)).toBeUndefined();
});
