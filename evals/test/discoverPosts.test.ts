import { expect, it, vi } from "vitest";
import { approvedPages, discover, originalId, resultPages } from "../src/discoverPosts.ts";
import { indexPosts, matchReel } from "../src/publicPostReel.ts";

const page = "https://news.example.org/review";
const grant = { key: "product", query: "Public product", pages: [page] };
const link = "https://x.com/Example/status/1234567891234567890";
const embed = "https://platform.twitter.com/embed/Tweet.html?id=1234567891234567890";
const png = Buffer.from("89504e470d0a1a0a", "hex");

it("validates every requested key before making any external request", async () => {
  const capture = vi.fn();
  for (const other of ["unlisted", "product extra", "product?quote=text", "../product", ""]) {
    await expect(discover([grant], [grant.key, other], capture, vi.fn())).rejects.toThrow();
  }
  expect(capture).not.toHaveBeenCalled();
  expect(() => approvedPages([grant, grant], [grant.key])).toThrow();
  expect(approvedPages([grant], [grant.key, grant.key])).toEqual([page]);
});

it("does not accept direct posts, opaque redirects or user credentials as trusted seeds", () => {
  for (const candidate of [link, embed, page + "?secret", page + "#part", "https://user@news.example.org/x", "http://host.test/"]) {
    expect(() => approvedPages([{ ...grant, pages: [candidate] }], ["product"])).toThrow();
  }
});

it("derives only original embed URLs from status links and deduplicates by exact ID", async () => {
  const calls: string[] = [];
  const save = vi.fn(async () => {});
  const report = await discover([grant], ["product"], async options => {
    calls.push(options.url);
    expect(options.publicOnly).toBe(true);
    return { title: "", text: "Evidence", url: options.url, png, postLinks:
      [link, embed, "https://x.com.evil.test/user/status/9", link + "?q=private", "https://x.com/user/status/0"] };
  }, save);
  expect(calls).toEqual([page, embed + "&theme=light"]);
  expect(report.posts).toHaveLength(1);
  expect(save).toHaveBeenCalledOnce();
  expect(originalId(link + "/extra")).toBeUndefined();
  expect(originalId(link.replace("https:", "http:"))).toBeUndefined();
  expect(originalId("see " + link)).toBeUndefined();
  const posts = indexPosts(report);
  expect(posts[0]?.pages).toEqual([page]);
  expect(() => indexPosts({ ...report, visits: [] })).toThrow();
  const match = matchReel({ sha256: "input", posts }, [{ id: "screen", hash: "input", duration: 2 }]);
  expect(match("screen", 1.5)?.postId).toBe("1234567891234567890");
  expect(match("camera", 1)).toBeUndefined();
  expect(() => match("screen", 2)).toThrow();
  expect(() => matchReel({ sha256: "other", posts }, [{ id: "screen", hash: "input", duration: 2 }])).toThrow();
});

it("records missing originals without copying a blank, a redirected capture or a failed request", async () => {
  const save = vi.fn();
  for (const kind of ["redirect", "empty", "failure", "unavailable"]) {
    const report = await discover([grant], ["product"], async ({ url }) => {
      if (url === page) return { title: "", url, png, text: "", postLinks: [link] };
      if (kind === "failure") throw new Error("unavailable");
      return { title: "", url: kind === "redirect" ? page : url, png, text: kind === "empty" ? "" : kind === "unavailable" ? "This post is unavailable." : "other" };
    }, save);
    expect(report.misses).toHaveLength(1);
    expect(report.posts).toEqual([]);
  }
  expect(save).not.toHaveBeenCalled();
});

it("chooses ranked result pages without accepting a different query, a lookalike host or a post ID", () => {
  const approved = [{ key: grant.key, query: grant.query, hosts: ["news.example.org"] }];
  const results = [{ query: grant.query, urls: [
    "not a url", "https://news.example.org.evil.test/story", "https://news.example.org/status/12",
    page + "?redirect=other", page, "https://news.example.org/later",
  ] }];
  expect(resultPages(approved, results, ["product"])).toEqual([grant]);
  expect(() => resultPages(approved, [{ query: grant.query + " extra", urls: [page] }], ["product"])).toThrow();
  expect(() => resultPages(approved, results, ["unlisted"])).toThrow();
});

it("captures the requested original theme without changing publisher visits or accepting other URLs", async () => {
  const report = await discover([grant], ["product"], async ({ url, colorScheme, publicOnly }) => {
    expect(publicOnly).toBe(true);
    expect(colorScheme).toBe(url === page ? "light" : "dark");
    return { title: "", url, png, text: "Original", postLinks: [link] };
  }, vi.fn(), "dark");
  expect(indexPosts(report)[0]!.embed).toBe(embed + "&theme=dark");
  for (const suffix of ["dark&next=other", "dark#other", "light/other"]) {
    const posts = [{ ...report.posts[0]!, embed: embed + "&theme=" + suffix }];
    expect(() => indexPosts({ ...report, posts })).toThrow();
  }
});
