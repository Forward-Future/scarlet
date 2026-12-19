import fs, { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { digest, receiveFile } from "./files.js";

it("keeps a received file that a scanner on Windows holds for a moment", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-received-"));
  const publish = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
  syncBuiltinESMExports();
  try {
    const hash = await receiveFile(root, { name: "media/take.mov", size: 7 }, new Blob(["footage"]).stream(), new AbortController().signal);
    expect(hash).toBe(digest("footage"));
    expect(await readdir(join(root, "media"))).toEqual(["take.mov"]);
    expect(await readFile(join(root, "media", "take.mov"), "utf8")).toBe("footage");
  } finally {
    publish.mockRestore();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});
