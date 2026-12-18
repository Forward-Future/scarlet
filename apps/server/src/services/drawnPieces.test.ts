import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawnPieces } from "./drawnPieces.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "scarlet-drawn-pieces-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A draw that waits to be let go, and what it was asked to draw, in order. */
function gate() {
  const started: string[] = [];
  const release = new Map<string, () => void>();
  const draw = (name: string) => (out: string) => new Promise<void>(done => {
    started.push(name);
    release.set(name, () => { writeFileSync(out, name); done(); });
  });
  return { started, draw, let: async (name: string) => { await vi.waitFor(() => expect(release.has(name)).toBe(true)); release.get(name)!(); } };
}

it("draws a few pieces at once, the ones asked for now before the ones drawn ahead, and keeps them for the next ask", async () => {
  const pieces = new DrawnPieces(root, 2);
  const g = gate();
  const a0 = pieces.get("v1", 0, g.draw("0"));
  // A free turn is taken by a piece drawn ahead too.
  void pieces.get("v1", 2, g.draw("2"), true).catch(() => {});
  void pieces.get("v1", 3, g.draw("3"), true).catch(() => {});
  void pieces.get("v1", 4, g.draw("4"), true).catch(() => {});
  const a1 = pieces.get("v1", 1, g.draw("1"));
  // A piece's folder is made before it is drawn: wait for the draws to begin.
  await vi.waitFor(() => expect([...g.started].sort()).toEqual(["0", "2"]));
  // Piece 1, asked for now, waits ahead of the pieces drawn ahead.
  expect(pieces.queued).toEqual(["v1:1", "v1:3", "v1:4"]);
  expect([0, 2, 3, 9].map(i => pieces.begun("v1", i))).toEqual([true, true, false, false]);
  // Piece 4, wanted now, goes ahead of piece 3.
  const a4 = pieces.get("v1", 4, g.draw("4 again"));
  expect(pieces.queued).toEqual(["v1:1", "v1:4", "v1:3"]);
  await g.let("0");
  expect(readFileSync(await a0, "utf8")).toBe("0");
  await vi.waitFor(() => expect(g.started.slice(2)).toEqual(["1"]));
  // Piece 4 was promoted, so it starts in the next free turn, before piece 3.
  await g.let("2");
  await vi.waitFor(() => expect(g.started.slice(3)).toEqual(["4"]));
  await g.let("1");
  await vi.waitFor(() => expect(g.started.slice(3)).toEqual(["4", "3"]));
  await g.let("4");
  expect(readFileSync(await a1, "utf8")).toBe("1");
  expect(readFileSync(await a4, "utf8")).toBe("4");
  // Asked for again: the same file, not drawn again.
  expect(await pieces.get("v1", 0, g.draw("0 again"))).toBe(await a0);
  expect(g.started).not.toContain("0 again");
});

it("forgets a piece that failed, and removes the folder of a version let go", async () => {
  const pieces = new DrawnPieces(root, 2, 1);
  await expect(pieces.get("v1", 0, () => Promise.reject(new Error("no")))).rejects.toThrow("no");
  const file = await pieces.get("v1", 0, async out => writeFileSync(out, "again"));
  expect(readFileSync(file, "utf8")).toBe("again");
  await pieces.get("v2", 0, async out => writeFileSync(out, "v2"));
  await vi.waitFor(() => expect(existsSync(dirname(file))).toBe(false));
});

it("carries on when the folder of a version let go can't be removed", async () => {
  // Nobody waits for the removal, and the engine stops on a failure nobody catches.
  const uncaught = vi.fn();
  process.on("unhandledRejection", uncaught);
  const pieces = new DrawnPieces(root, 2, 1);
  const folder = dirname(await pieces.get("v1", 0, async out => writeFileSync(out, "v1")));
  chmodSync(folder, 0o555);
  try {
    expect(readFileSync(await pieces.get("v2", 0, async out => writeFileSync(out, "v2")), "utf8")).toBe("v2");
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(uncaught).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", uncaught);
    if (existsSync(folder)) chmodSync(folder, 0o755);
  }
});

// Four watches of four versions at once let the oldest version's folder go between its piece being drawn and FFmpeg
// opening it (2026-11-30).
it("keeps a version while its pieces are read, however many others are asked for meanwhile, and lets it go after", async () => {
  const pieces = new DrawnPieces(root, 1, 1);
  const g = gate();
  const reading = pieces.use("v1", async () => {
    const file = await pieces.get("v1", 0, async out => writeFileSync(out, "v1"));
    // Another version takes the one turn, and v1's next piece waits behind it while a third version is asked for.
    const v2 = pieces.get("v2", 0, g.draw("v2"));
    await vi.waitFor(() => expect(g.started).toEqual(["v2"]));
    const later = pieces.get("v1", 1, async out => writeFileSync(out, "v1 piece 1"));
    expect(pieces.queued).toEqual(["v1:1"]);
    const v3 = pieces.get("v3", 0, async out => writeFileSync(out, "v3"));
    // v2 is let go for v3; v1, in use, keeps its waiting piece.
    expect(pieces.queued).toEqual(["v1:1", "v3:0"]);
    await g.let("v2");
    await Promise.all([v2, later, v3]);
    await new Promise(r => setTimeout(r, 20));
    return { file, read: readFileSync(file, "utf8") + readFileSync(await later, "utf8") };
  });
  const { file, read } = await reading;
  expect(read).toBe("v1v1 piece 1");
  // Read, it is let go like any other version past the latest.
  await vi.waitFor(() => expect(existsSync(file)).toBe(false));
});

it("draws a version asked for again after it was let go into a folder of its own, which the old one's removal leaves alone", async () => {
  const pieces = new DrawnPieces(root, 2, 1);
  const g = gate();
  // v1's piece is still being drawn when v2 lets v1 go, so v1's folder is removed only once that draw settles.
  const old = pieces.get("v1", 0, g.draw("old"));
  await vi.waitFor(() => expect(g.started).toEqual(["old"]));
  await pieces.get("v2", 0, async out => writeFileSync(out, "v2"));
  const again = await pieces.get("v1", 0, async out => writeFileSync(out, "again"));
  await g.let("old");
  await old;
  await new Promise(r => setTimeout(r, 20));
  expect(again).not.toBe(await old);
  expect(readFileSync(again, "utf8")).toBe("again");
});
