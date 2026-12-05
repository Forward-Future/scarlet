import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { ZipEntry } from "../zip.js";

// The kit as a library of large files would make it, without writing gigabytes.
const kit = vi.hoisted(() => ({ entries: [] as ZipEntry[] }));
vi.mock("../services/kits.js", async real => ({ ...await real<object>(), makeKit: async () => kit.entries }));

let dir: string;
let app: ScarletApp;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-kit-routes-"));
  app = createApp({ dataDir: dir, skillsSeedDir: join(dir, "none"), env: {}, log: () => {} });
});
afterEach(async () => {
  await app.ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

it("says a kit past 4 GB is too large before the download starts, not part-way through it", async () => {
  const file = join(dir, "never-read.mov");
  kit.entries = [{ name: "transitions/a.mov", size: 3 * 2 ** 30, crc: 0, sha256: "", file }, { name: "transitions/b.mov", size: 2 ** 30 + 1, crc: 0, sha256: "", file }];
  const res = await app.app.request("/api/kits/export?name=Matt&items=&preferences=", { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({ error: expect.objectContaining({ code: "kit_too_large", message: "A kit can be up to 4 GB. Leave out some of the larger files." }) });
});
