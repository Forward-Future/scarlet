import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";

vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

let root: string;
const engines: ScarletApp[] = [];
const start = () => {
  const engine = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log() {} });
  engines.push(engine);
  return engine.ctx;
};

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "scarlet-token-")); });
afterEach(async () => {
  vi.mocked(linkSync).mockReset();
  for (const engine of engines.splice(0)) await engine.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it.each(["ENOTSUP", "EPERM"])("gives a new library its token on a drive without hard links (%s)", code => {
  vi.mocked(linkSync).mockImplementation(() => { throw Object.assign(new Error(`${code}: operation not permitted, link`), { code }); });
  const token = accessToken(start());
  expect(token).toMatch(/^sct_[a-f0-9]{64}$/);
  expect(readFileSync(join(root, "access-token"), "utf8")).toBe(token + "\n");
  // Nothing but the token is left, and the library keeps it.
  expect(readdirSync(root).filter(name => name.startsWith("access-token"))).toEqual(["access-token"]);
  expect(accessToken(start())).toBe(token);
});

it("keeps the token of an engine that got there first on a drive without hard links", () => {
  const first = "sct_" + "a".repeat(64);
  vi.mocked(linkSync).mockImplementation((_from, to) => {
    writeFileSync(to, first + "\n");
    throw Object.assign(new Error("ENOTSUP: operation not supported on socket, link"), { code: "ENOTSUP" });
  });
  expect(accessToken(start())).toBe(first);
});
