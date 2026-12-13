import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { indexPosts, matchReel, readReelIndex } from "../src/publicPostReel.ts";

const folders: string[] = [];
afterEach(() => {
  for (const root of folders.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "scarlet-reel-"));
  folders.push(root);
  const page = "https://example.org/review";
  const ids = ["345", "678"];
  const origins = {
    visits: [{ url: page, ids }],
    posts: ids.map((id, i) => ({
      id, file: id + ".png", sha256: (i ? "a" : "b").repeat(64), pages: [page],
      embed: "https://platform.twitter.com/embed/Tweet.html?id=" + id + "&theme=light",
    })),
  };
  const movie = join(root, "public-posts.mp4");
  const report = join(root, "origins.json");
  const path = join(root, "index.json");
  const bytes = Buffer.from("synthetic recording");
  const index = { sha256: createHash("sha256").update(bytes).digest("hex"), posts: indexPosts(origins) };
  writeFileSync(movie, bytes);
  writeFileSync(report, JSON.stringify(origins));
  writeFileSync(path, JSON.stringify(index));
  return { path, movie, report, origins, index };
}

it("checks the movie and rebuilds the time map from the saved discovery report", () => {
  const { path, index } = fixture();
  const checked = readReelIndex(path);
  expect(checked).toEqual(index);
  const at = matchReel(checked, [{ id: "reel", hash: index.sha256, duration: 4 }]);
  expect(at("reel", 1.99)?.postId).toBe("678");
  expect(at("reel", 2)?.postId).toBe("345");
});

it("rejects edited source identifiers, order and timing even with a matching recording hash", () => {
  const { path, index } = fixture();
  for (const change of [{ id: "987" }, { start: 0.5 }, { end: 3 }, { pages: ["https://example.org/other"] }]) {
    writeFileSync(path, JSON.stringify({ ...index, posts: [{ ...index.posts[0], ...change }, index.posts[1]] }));
    expect(() => readReelIndex(path)).toThrow(/does not match its origins/);
  }
  writeFileSync(path, JSON.stringify({ ...index, posts: [...index.posts].reverse() }));
  expect(() => readReelIndex(path)).toThrow(/does not match its origins/);
});

it("rejects a replacement movie and missing or inconsistent origins", () => {
  const { path, movie, report, origins } = fixture();
  writeFileSync(movie, "different recording");
  expect(() => readReelIndex(path)).toThrow(/recording has changed/);
  writeFileSync(report, JSON.stringify({ ...origins, visits: [] }));
  expect(() => readReelIndex(path)).toThrow(/Missing referring page/);
  unlinkSync(report);
  expect(() => readReelIndex(path)).toThrow();
});

it.skipIf(process.platform === "win32")("rejects linked input files", () => {
  const { path, movie } = fixture();
  unlinkSync(movie);
  symlinkSync(path, movie);
  expect(() => readReelIndex(path)).toThrow(/Linked evaluation path/);
});
