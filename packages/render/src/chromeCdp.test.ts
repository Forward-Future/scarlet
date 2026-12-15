import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { Browser, closePage, evaluate, findChrome, openPage } from "./chromeCdp.js";
import { hasChrome } from "./graphic.js";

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

it.skipIf(!hasChrome())("takes a web page whose picture never arrives, and still waits for one that is only late", async () => {
  const picture = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>`;
  const server = http.createServer((req, res) => {
    if (req.url === "/never.svg") return;
    if (req.url === "/late.svg") {
      setTimeout(() => { res.writeHead(200, { "content-type": "image/svg+xml" }); res.end(picture); }, 700);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><p>Read me</p><img src="${req.url}.svg">`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await Browser.launch(findChrome()!, undefined, 30_000);
  try {
    const look = async (path: string, loadGraceMs: number) => {
      const page = await openPage(browser, base + path, { width: 200, height: 100, scale: 1 }, undefined, { loadGraceMs });
      const seen = await evaluate(browser, page, "[document.body.innerText.trim(), document.readyState, document.images[0].complete]");
      await closePage(browser, page);
      return [page.stillLoading, ...seen as unknown[]];
    };
    expect(await look("/never", 500)).toEqual([true, "Read me", "interactive", false]);
    expect(await look("/late", 20_000)).toEqual([undefined, "Read me", "complete", true]);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
