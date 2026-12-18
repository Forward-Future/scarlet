import { existsSync } from "node:fs";
import fs, { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { Browser, closePage, evaluate, findChrome, hasChrome, openPage, within } from "./chromeCdp.js";

let dir: string | undefined;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = undefined; });

/**
 * A crashing Chrome's pipe can break a moment before Node hears it exit. On Linux CI it did: the crash read as "read
 * ECONNRESET", with nothing of why (2026-11-29). macOS doesn't break the pipe that way, so the test breaks it as Linux did,
 * just before the stand-in, which answers Scarlet's first request, prints why and is killed. (Not SIGSEGV: Node catches that
 * one itself on Linux, and the stand-in outlived the wait.)
 */
it.skipIf(process.platform === "win32")("says Chrome exited, with what it printed, when its pipe breaks just before it exits", async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-chrome-pipe-"));
  const script = join(dir, "chrome.cjs"), chrome = join(dir, "chrome");
  await writeFile(script, `
const fs = require("node:fs");
const asked = fs.createReadStream(null, { fd: 3 });
let buffer = "";
asked.on("data", chunk => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf("\\0")) >= 0; buffer = buffer.slice(end + 1)) {
    const { id } = JSON.parse(buffer.slice(0, end));
    fs.writeSync(4, JSON.stringify({ id, result: {} }) + "\\0");
    setTimeout(() => { process.stderr.write("GPU process crashed\\n"); setTimeout(() => process.kill(process.pid, "SIGKILL"), 100); }, 100);
  }
});
`);
  await writeFile(chrome, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const browser = await Browser.launch(chrome, undefined, 5_000);
  try {
    const pipe = (browser as unknown as { child: ChildProcess }).child.stdio[4] as Readable;
    pipe.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    await expect(browser.gone).rejects.toThrow(/^Chrome exited \(SIGKILL\) while drawing the graphic: GPU process crashed/);
  } finally { await browser.close(); }
});

it.skipIf(process.platform === "win32")("deletes Chrome's folder once a program that holds a file in it lets go", async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-chrome-held-"));
  const chrome = join(dir, "chrome");
  // Answers the first thing it is asked, as a Chrome that has started does.
  await writeFile(chrome, `#!/bin/sh\nprintf '{"id":1,"result":{}}\\0' >&4\nexec sleep 60\n`, { mode: 0o755 });
  const browser = await Browser.launch(chrome, undefined, 5_000);
  const { profile } = browser as unknown as { profile: string };
  const remove = vi.spyOn(fs, "rm").mockRejectedValueOnce(Object.assign(new Error("EBUSY: held"), { code: "EBUSY" }));
  syncBuiltinESMExports();
  try {
    await browser.close();
    expect(existsSync(profile)).toBe(false);
    // Without Node's own tries: those start anew in every folder inside, and a file two folders deep held this up for 51 s.
    expect(remove.mock.calls).toEqual(Array(2).fill([profile, { recursive: true, force: true }]));
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(profile, { recursive: true, force: true });
  }
});

it.skipIf(!hasChrome())("takes a web page whose picture, stylesheet or script never arrives, and still waits for a picture that is late or slow and for the page itself", async () => {
  const picture = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>`;
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/never.")) return;
    if (req.url === "/late.svg") {
      setTimeout(() => { res.writeHead(200, { "content-type": "image/svg+xml" }); res.end(picture); }, 700);
      return;
    }
    if (req.url === "/slow.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      let sent = 0;
      const more = setInterval(() => { res.write(picture[sent++]!); if (sent === picture.length) { clearInterval(more); res.end(); } }, 75);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    // Nothing of a page is drawn while a stylesheet in its head is on its way.
    if (req.url === "/unstyled") res.end(`<!doctype html><html><head><link rel="stylesheet" href="/never.css"></head><body><p>Read me</p><img src="/late.svg"></body></html>`);
    else if (req.url === "/deferred") res.end(`<!doctype html><p>Read me</p><img src="/late.svg"><script defer src="/never.js"></script>`);
    else if (req.url === "/unfinished") res.write(`<!doctype html>${"<p>Read me</p>".repeat(200)}<img src="/late.svg">`);
    else res.end(`<!doctype html><p>Read me</p><img src="${req.url}.svg"><script>
      setInterval(() => fetch("/news"), 100);
      setTimeout(() => alert("Subscribe!"), 100);
      fetch("/never.svg").catch(() => { document.querySelector("p").textContent = "Connection lost"; });
    </script>`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await Browser.launch(findChrome()!, undefined, 30_000);
  try {
    const look = async (path: string, loadGraceMs: number, signal?: AbortSignal) => {
      const page = await openPage(browser, base + path, { width: 200, height: 100, scale: 1 }, signal, { loadGraceMs });
      const [text, width] = await evaluate<[string, number]>(browser, page, "[document.body.innerText.trim(), document.images[0].naturalWidth]");
      const { data } = await within(browser.send("Page.captureScreenshot", { format: "png" }, page.sessionId), 20_000, "Nothing was drawn.") as { data: string };
      await closePage(browser, page);
      return [page.stillLoading, text, width, data.length > 100];
    };
    // Its script goes on asking for news, which doesn't make the page any more complete, and hears nothing of the wait.
    const asked = performance.now();
    expect(await look("/never", 500)).toEqual([true, "Read me", 0, true]);
    expect(performance.now() - asked).toBeLessThan(20_000);
    // This one takes five seconds in all, and is never quiet for long.
    expect(await look("/slow", 3000)).toEqual([undefined, "Read me", 10, true]);
    expect(await look("/late", 20_000)).toEqual([undefined, "Read me", 10, true]);
    expect(await look("/unstyled", 3000)).toEqual([true, "Read me", 10, true]);
    expect(await look("/deferred", 3000)).toEqual([true, "Read me", 10, true]);
    await expect(look("/unfinished", 500, AbortSignal.timeout(4000))).rejects.toThrow(/abort|timeout/i);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

it.skipIf(!hasChrome() || !/headless[-_]shell/i.test(basename(findChrome())))("writes nothing of a page to disk, and lets the page save what it likes while it is open", async () => {
  const server = http.createServer((_, res) => { res.writeHead(200, { "content-type": "text/html", "set-cookie": "biscuit=1" }); res.end("<!doctype html><p>Hi</p>"); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await Browser.launch(findChrome());
  const { profile } = browser as unknown as { profile: string };
  try {
    const page = await openPage(browser, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, { width: 64, height: 64, scale: 1 });
    expect(await evaluate(browser, page, `(localStorage.setItem("note", "saved"), localStorage.getItem("note") + " " + document.cookie)`)).toBe("saved biscuit=1");
    const files = (await readdir(profile, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name);
    expect(files.filter(name => /cookies|\.log$|index|data_|\.db$|^LOCK$/i.test(name) && name !== "chrome_debug.log")).toEqual([]);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

it.skipIf(!hasChrome())("leaves the other pages of a Chrome alone when one of them crashes, as captions share theirs", async () => {
  const browser = await Browser.launch(findChrome());
  try {
    const size = { width: 64, height: 64, scale: 1 };
    const [crashing, other] = [await openPage(browser, "data:text/html,One", size), await openPage(browser, "data:text/html,Other", size)];
    const crashed = new Promise(resolve => browser.on(m => { if (m.method === "Inspector.targetCrashed") resolve(m.sessionId); }));
    void browser.send("Page.crash", {}, crashing.sessionId).catch(() => undefined);
    expect(await crashed).toBe(crashing.sessionId);
    expect(await evaluate(browser, other, "document.body.textContent")).toBe("Other");
  } finally { await browser.close(); }
});
