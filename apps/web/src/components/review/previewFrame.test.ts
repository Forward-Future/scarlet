import { afterEach, expect, it, vi } from "vitest";
import { fetchFrame } from "./previewFrame";

afterEach(() => vi.unstubAllGlobals());

it("shares a frame until the last reader leaves, even when the poster goes away first", async () => {
  const picture = new Blob(["picture"]);
  let finish!: (response: Response) => void;
  const request = vi.fn<typeof fetch>(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", request);
  const poster = new AbortController();
  const first = fetchFrame("frame", poster.signal);
  const second = fetchFrame("frame", new AbortController().signal);
  expect(request).toHaveBeenCalledOnce();
  poster.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(request.mock.calls[0]![1]!.signal!.aborted).toBe(false);
  finish({ ok: true, blob: async () => picture } as Response);
  await expect(second).resolves.toBe(picture);
  request.mockResolvedValueOnce(new Response("updated"));
  await fetchFrame("frame", new AbortController().signal);
  expect(request).toHaveBeenCalledTimes(2);
});

it("aborts obsolete work immediately without affecting a replacement request for the same frame", async () => {
  const request = vi.fn<typeof fetch>((_, init) => new Promise((_, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
  }));
  vi.stubGlobal("fetch", request);
  const group = new AbortController();
  const first = fetchFrame("same", group.signal);
  const second = fetchFrame("same", group.signal);
  group.abort();
  expect(request.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  const replacement = new AbortController();
  const third = fetchFrame("same", replacement.signal);
  await Promise.all([first, second].map(p => expect(p).rejects.toMatchObject({ name: "AbortError" })));
  const fourth = fetchFrame("same", replacement.signal);
  expect(request).toHaveBeenCalledTimes(2);
  replacement.abort();
  await Promise.all([third, fourth].map(p => expect(p).rejects.toMatchObject({ name: "AbortError" })));
  expect(request.mock.calls[1]![1]!.signal!.aborted).toBe(true);
});
