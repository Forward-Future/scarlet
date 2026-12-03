import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fileEntry, openZip, textEntry, writeZip } from "./zip.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-zip-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function made() {
  writeFileSync(join(dir, "clip.bin"), Buffer.alloc(200_000, 7));
  const file = join(dir, "made.zip");
  const entries = [textEntry("kit.json", "héllo ".repeat(1000)), await fileEntry("files/clïp.bin", join(dir, "clip.bin"))];
  writeFileSync(file, Buffer.concat(await Readable.from(writeZip(entries)).toArray()));
  return file;
}

it("reads back what it wrote", async () => {
  const zip = await openZip(await made());
  try {
    expect(zip.names).toEqual(["kit.json", "files/clïp.bin"]);
    expect((await zip.read("kit.json", 10_000)).toString()).toBe("héllo ".repeat(1000));
    expect((await zip.read("files/clïp.bin", 200_000)).equals(Buffer.alloc(200_000, 7))).toBe(true);
  } finally { await zip.close(); }
});

it.skipIf(process.platform === "win32")("writes an archive other programs open", async () => {
  expect(execFileSync("unzip", ["-t", await made()], { encoding: "utf8" })).toContain("No errors detected");
});

it("stops an entry that unpacks past what was asked for", async () => {
  const zip = await openZip(await made());
  try { await expect(zip.read("kit.json", 100)).rejects.toThrow(/too large/); } finally { await zip.close(); }
});

it("refuses a file that isn't an archive, or one cut short", async () => {
  const file = join(dir, "note.txt");
  writeFileSync(file, "not a zip");
  await expect(openZip(file)).rejects.toThrow(/isn’t a kit/);
  const whole = await made();
  writeFileSync(file, (await import("node:fs")).readFileSync(whole).subarray(0, 500));
  await expect(openZip(file)).rejects.toThrow(/isn’t a kit/);
});
