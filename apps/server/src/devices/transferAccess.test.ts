import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../app.js";
import type { MediaAccess } from "../routes/mediaImportAccess.js";
import { fileVersion } from "../services/requestedMedia.js";
import { DeviceLinks } from "./links.js";
import { approveTransfers, transferCheck } from "./transferAccess.js";

it("keeps an approval when the drive is numbered anew, as after a restart, and ends it when the file may have changed", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-transfer-access-")));
  const { ctx } = createApp({ dataDir: join(root, "library"), env: {}, log() {} });
  onTestFinished(async () => { await ctx.close(); rmSync(root, { recursive: true, force: true }); });
  const links = new DeviceLinks(ctx, 0, { name: "MacBook Pro", net: null });
  ctx.db.prepare("INSERT INTO device_peers(id, node, name, transfer_key) VALUES ('studio', 'node', 'Mac Studio', 'paired')").run();
  vi.spyOn(links, "transferDestination").mockResolvedValue({ pairing: "paired", destination: "Mac Studio", projectName: "Review", projectId: "prj" });
  const file = join(root, "Take 1.mp4");
  writeFileSync(file, "take");
  const editor = { ask: async () => "once" } as unknown as MediaAccess;
  const approval = (await approveTransfers(links, editor, "studio", "prj", [file], new AbortController().signal)).get(file)!;
  const before = statSync(file);
  const read = (change: Partial<typeof before>, saved = approval) => () =>
    transferCheck(ctx, "studio", "prj", file, saved)(Object.assign(statSync(file), change));

  expect(read({ dev: before.dev + 1 })).not.toThrow();
  // The change time stays part of it: a file can be rewritten and get its size and date back.
  for (const change of [{ ino: before.ino + 1 }, { size: before.size + 1 }, { mtimeMs: before.mtimeMs + 1 }, { ctimeMs: before.ctimeMs + 1 }]) {
    expect(read(change)).toThrow("The approved file changed.");
  }
  // An approval saved by an earlier Scarlet has the drive's number in it, and still counts.
  expect(read({}, { ...approval, version: fileVersion(file, before) })).not.toThrow();
});
