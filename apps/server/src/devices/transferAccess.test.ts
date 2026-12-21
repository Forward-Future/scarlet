import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../app.js";
import type { MediaAccess } from "../routes/mediaImportAccess.js";
import { fileImportId, fileVersion } from "../services/requestedMedia.js";
import { DeviceLinks } from "./links.js";
import { approveTransfers, transferCheck } from "./transferAccess.js";

const overrideIno = vi.hoisted((): { path?: string; ino?: bigint } => ({}));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async lstat(...args: Parameters<typeof fs.lstat>) {
      const info = await fs.lstat(...args);
      if (overrideIno.ino !== undefined && String(args[0]) === overrideIno.path && typeof args[1] === "object" && args[1]?.bigint) {
        return Object.assign(info, { ino: overrideIno.ino });
      }
      return info;
    },
  };
});

async function setup(ino?: bigint) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-transfer-access-")));
  const { ctx } = createApp({ dataDir: join(root, "library"), env: {}, log() {} });
  onTestFinished(async () => {
    overrideIno.path = undefined;
    overrideIno.ino = undefined;
    await ctx.close();
    rmSync(root, { recursive: true, force: true });
  });
  const links = new DeviceLinks(ctx, 0, { name: "MacBook Pro", net: null });
  ctx.db.prepare("INSERT INTO device_peers(id, node, name, transfer_key) VALUES ('studio', 'node', 'Mac Studio', 'paired')").run();
  vi.spyOn(links, "transferDestination").mockResolvedValue({ pairing: "paired", destination: "Mac Studio", projectName: "Review", projectId: "prj" });
  const file = join(root, "Take 1.mp4");
  writeFileSync(file, "take");
  if (ino !== undefined) {
    overrideIno.path = file;
    overrideIno.ino = ino;
  }
  const editor = { ask: async () => "once" } as unknown as MediaAccess;
  const approval = (await approveTransfers(links, editor, "studio", "prj", [file], new AbortController().signal)).get(file)!;
  const before = statSync(file, { bigint: true });
  const read = (change: Partial<typeof before>, saved = approval) => () =>
    transferCheck(ctx, "studio", "prj", file, saved)(Object.assign(statSync(file, { bigint: true }), change));
  return { file, approval, before, read };
}

it("keeps an approval when the drive is numbered anew, as after a restart, and ends it when the file may have changed", async () => {
  const { file, approval, before, read } = await setup();
  const legacy = statSync(file);

  expect(read({ dev: before.dev + 1n })).not.toThrow();
  // The change time stays part of it: a file can be rewritten and get its size and date back.
  for (const change of [{ ino: before.ino + 1n }, { size: before.size + 1n }, { mtimeNs: before.mtimeNs + 1n }, { ctimeNs: before.ctimeNs + 1n }, { nlink: 2n }]) {
    expect(read(change)).toThrow("The approved file changed.");
  }
  // Approvals saved by earlier Scarlet builds used JS numbers, and the oldest ones included the drive's number too.
  expect(read({}, { ...approval, version: fileImportId(JSON.stringify([file, legacy.ino, legacy.size, legacy.mtimeMs, legacy.ctimeMs])) })).not.toThrow();
  expect(read({}, { ...approval, version: fileVersion(file, legacy) })).not.toThrow();
});

it("distinguishes adjacent 64-bit file IDs above Number.MAX_SAFE_INTEGER", async () => {
  const highIno = 0x0020_0000_0000_0064n;
  expect(Number(highIno)).toBe(Number(highIno + 1n));
  const { read } = await setup(highIno);

  expect(read({ ino: highIno })).not.toThrow();
  expect(read({ ino: highIno + 1n })).toThrow("The approved file changed.");
});
