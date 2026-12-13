/** Pack every discovered candidate into a local recording, blind to the editorial target. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cli, isMain, main } from "./args.ts";
import { checkedPath, readJson, writeJson } from "./paths.ts";

interface Post { id: string; file: string; sha256: string; embed: string; pages: string[] }
interface Report { visits: { url: string; ids: string[] }[]; posts: Post[] }
interface Reel { sha256: string; posts: (Post & { start: number; end: number })[] }
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export function indexPosts({ visits, posts }: Report) {
  assert(posts.length && posts.length <= 64 && new Set(posts.map(p => p.id)).size === posts.length,
    "Expected unique public candidates");
  return [...posts].sort((a, b) => a.sha256.localeCompare(b.sha256)).map((p, i) => {
    assert(/^[1-9]\d{0,19}$/.test(p.id) && p.file === p.id + ".png" && /^[0-9a-f]{64}$/.test(p.sha256));
    const prefix = "https://platform.twitter.com/embed/Tweet.html?id=" + p.id + "&theme=";
    assert(p.embed === prefix + "light" || p.embed === prefix + "dark");
    assert(p.pages.length && p.pages.every(url => visits.some(v => v.url === url && v.ids.includes(p.id))),
      "Missing referring page for original");
    return { ...p, start: 2 * i, end: 2 * (i + 1) };
  });
}

/** The index is portable with its source report and movie. Never trust a copied index on its own. */
export function readReelIndex(path: string): Reel {
  const root = dirname(path);
  const index = readJson<Reel>(checkedPath(root, path));
  const report = readJson<Report>(checkedPath(root, join(root, "origins.json")));
  const posts = indexPosts(report);
  assert.deepEqual(index.posts, posts, "Public post index does not match its origins");
  const sha256 = sha(readFileSync(checkedPath(root, join(root, "public-posts.mp4"))));
  assert.equal(index.sha256, sha256, "Public post recording has changed");
  return { sha256, posts };
}

export function matchReel(index: Reel, media: { id: string; hash?: string; duration?: number }[]) {
  const matches = media.filter(m => m.hash && m.hash === index.sha256);
  assert(matches.length === 1 && matches[0]!.duration === index.posts.length * 2, "Wrong public source recording");
  const id = matches[0]!.id;
  return (mediaId: string, time: number) => {
    if (mediaId !== id) return undefined;
    const post = index.posts.find(p => p.start <= time && time < p.end);
    assert(post, "Selected frame has no public source");
    return { postId: post.id, embed: post.embed, pages: post.pages, originalSha256: post.sha256 };
  };
}

if (isMain(import.meta.url)) void main(async () => {
  const { values: { discovery, out } } = cli({ discovery: { type: "string" }, out: { type: "string" } },
    "publicPostReel.ts --discovery CAPTURE_DIR --out NEW_DIR");
  assert(discovery && out);
  const report = readJson<Report>(checkedPath(discovery, join(discovery, "discovery.json")));
  const posts = indexPosts(report);
  await mkdir(out, { mode: 0o700 });
  writeJson(join(out, "origins.json"), report, out);
  for (const [i, p] of posts.entries()) {
    const png = await readFile(checkedPath(discovery, join(discovery, p.file)));
    assert(sha(png) === p.sha256 && png.readUInt32BE(16) === 1120 && png.readUInt32BE(20) === 1800,
      "Original has changed or has a different size");
    await writeFile(join(out, String(i).padStart(2, "0") + ".png"), png, { flag: "wx", mode: 0o600 });
  }
  const path = join(out, "public-posts.mp4");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-n", "-threads", "1", "-filter_threads", "1",
    "-framerate", "1/2", "-i", join(out, "%02d.png"), "-vf", "fps=4,format=yuv420p", "-an", "-c:v",
    "libx264", "-crf", "12", "-preset", "veryfast", "-threads", "2", "-g", "8", path]);
  writeJson(join(out, "index.json"), { sha256: sha(await readFile(path)), posts }, out);
  console.log(posts.length, "fresh originals packed in content-hash order.");
});
