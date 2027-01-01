// @vitest-environment happy-dom
import { spawn } from "node:child_process";
import { measureLayoutBinary } from "../../../test/measureLayout";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildGraphicPreviewDocument } from "./HtmlGraphicPreview";

const shell = readFileSync(join(import.meta.dirname, "../../../index.html"), "utf8");
const policy = shell.match(/<meta http-equiv="Content-Security-Policy"[^>]*>/i)?.[0] ?? "";

it("restricts frame destinations in the document that owns the preview", () => {
  expect(policy).toContain("frame-src 'none'");
  expect(shell.indexOf(policy)).toBeLessThan(shell.indexOf("<script"));
});

function webKit(html: string, opts: { waitFor?: string; settleMilliseconds?: number } = {}): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(measureLayoutBinary());
    let out = "", err = "";
    child.stdout.on("data", data => { out += data; });
    child.stderr.on("data", data => { err += data; });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error(err));
      try { resolve(JSON.parse(out)); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ html, measure: "window.messages", ...opts }));
  });
}

it.runIf(process.platform === "darwin")("keeps live srcdoc scripts working but blocks navigation in native WebKit", async () => {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url!);
    response.setHeader("content-type", "text/html");
    response.end(`<!doctype html><script>parent.postMessage("navigated:" + location.pathname, "*")</script>`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback port");
    const url = `http://127.0.0.1:${address.port}`;
    const frame = (html: string) => {
      const doc = buildGraphicPreviewDocument({ html, mode: "loop", reducedMotion: false, token: "test" });
      return `<iframe sandbox="allow-scripts" srcdoc="${doc.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
    };
    const frames = `<script>window.messages = []; onmessage = e => { if (typeof e.data === 'string') messages.push(e.data); }</script>`
      + frame(`<script>parent.postMessage("running", "*"); location.replace("${url}/script")</script>`)
      + frame(`<meta http-equiv="refresh" content="0;url=${url}/refresh">`);
    // Check that the recorder sees a real navigation without the enclosing policy.
    await webKit(frames, { waitFor: "window.messages.includes('navigated:/script')", settleMilliseconds: 200 });
    expect(hits).toContain("/script");
    hits.length = 0;
    expect(await webKit(policy + frames, { waitFor: "window.messages.includes('running')", settleMilliseconds: 800 })).toContain("running");
    expect(hits).toEqual([]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}, 90_000);
