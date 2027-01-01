import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { textEntry, writeZip } from "../zip.js";
import { type DownloaderBuild, DOWNLOADERS, stopDownloader, VideoDownloader } from "./videoDownloader.js";

// Two stand-ins for yt-dlp: the build the engine shipped with, which a site has stopped answering, and the release after it.
const OLD = "#!/bin/sh\necho 'ERROR: [youtube] agents: Sign in to confirm you are not a bot' >&2\nexit 1\n";
const NEW = "#!/bin/sh\necho \"read $1\"\n";
/** A build as its release page has it: a folder in an archive, with the program and what it runs on. */
const packed = async (program: string, ...others: Array<[name: string, text: string]>) => {
  const chunks: Buffer[] = [];
  for await (const chunk of writeZip([textEntry("yt-dlp_test", program), textEntry("_internal/yt-dlp", "not the program"), ...others.map(([name, text]) => textEntry(name, text))])) chunks.push(chunk);
  return Buffer.concat(chunks);
};
const OLD_ZIP = await packed(OLD), NEW_ZIP = await packed(NEW);
const sha256 = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");

let folder: string;
let server: Server;
let base: string;
let asked: string[];
let latest: Record<string, unknown>;
let files: Record<string, Buffer>;
let clock: number;
let logged: string[];
/** Set, the new build arrives half at first and the rest when the test lets it. */
let slow: { half: PromiseWithResolvers<void>; rest: PromiseWithResolvers<void> } | undefined;

const pinned = (): DownloaderBuild => ({ version: "2026.10.26", asset: "yt-dlp_test", name: "yt-dlp-2026.10.26.zip", url: `${base}/files/old`, size: OLD_ZIP.length, sha256: sha256(OLD_ZIP) });
const release = (version: string, about: Record<string, unknown> = {}) =>
  ({ tag_name: version, assets: [{ name: "yt-dlp_other", size: 4, digest: `sha256:${sha256("else")}`, browser_download_url: `${base}/files/other` },
    { name: "yt-dlp_test", size: NEW_ZIP.length, digest: `sha256:${sha256(NEW_ZIP)}`, browser_download_url: `${base}/files/new`, ...about }] });
const tool = (options: Partial<ConstructorParameters<typeof VideoDownloader>[0]> = {}) =>
  new VideoDownloader({ folder, pinned: pinned(), log: line => logged.push(line), releases: `${base}/latest`, origin: `${base}/files/`, now: () => clock, ...options });
const failure = (running: Promise<unknown>) => running.then(() => "ran", (error: Error) => error.message);
const kept = () => readdirSync(folder).sort();

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "scarlet-downloader-test-"));
  asked = [], logged = [], clock = 1_000_000, slow = undefined;
  files = { old: OLD_ZIP, new: NEW_ZIP };
  server = createServer((req, res) => {
    asked.push(req.url!);
    if (req.url === "/latest") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(latest));
    const body = files[req.url!.replace("/files/", "")];
    if (body === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { "content-length": body.length });
    if (!slow || req.url !== "/files/new") return void res.end(body);
    res.write(body.subarray(0, 5));
    slow.half.resolve();
    void slow.rest.promise.then(() => res.end(body.subarray(5)));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  latest = release("2026.11.20");
});
afterEach(async () => {
  slow?.rest.resolve();
  await new Promise(resolve => server.close(resolve));
  rmSync(folder, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("Scarlet's video downloader", () => {
  it("removes what yt-dlp unpacked once a program that holds a file of it lets go", async () => {
    const own = join(folder, "own"), remove = vi.spyOn(fs, "rm");
    writeFileSync(own, NEW, { mode: 0o755 });
    remove.mockRejectedValueOnce(Object.assign(new Error("EBUSY: held"), { code: "EBUSY" }));
    syncBuiltinESMExports();
    try {
      expect((await tool({ own }).run(["page"])).toString()).toBe("read page\n");
      const [[temp]] = remove.mock.calls as [[string]];
      expect([temp.includes("scarlet-yt-dlp-"), existsSync(temp)]).toEqual([true, false]);
      // Without Node's own tries: those start anew in every folder inside, over six minutes for a file two folders deep.
      expect(remove.mock.calls).toEqual(Array(2).fill([temp, { recursive: true, force: true }]));
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  });

  it("moves to the newest release when a call fails, runs the call again with it, and keeps it", async () => {
    const first = tool();
    expect((await first.run(["page"])).toString()).toBe("read page\n");
    expect(asked).toEqual(["/files/old", "/latest", "/files/new"]);
    // The build that failed is gone, and the newer one is remembered by its size and checksum.
    expect(kept()).toEqual(["yt-dlp-2026.11.20", "yt-dlp-newer.json"]);
    expect(logged.filter(line => line.startsWith("[tools]"))).toEqual(["[tools] yt-dlp 2026.10.26 failed and 2026.11.20 is out: fetching it", "[tools] yt-dlp 2026.11.20 is in use"]);
    // After a restart the engine starts on the newer build, with nothing fetched and nothing asked.
    asked = [];
    const restarted = tool();
    expect((await restarted.run(["again"])).toString()).toBe("read again\n");
    expect([await restarted.path(new AbortController().signal), asked]).toEqual([join(folder, "yt-dlp-2026.11.20", "yt-dlp_test"), []]);
  });

  it("unpacks a build once for calls that begin together, removes the single files of before, and drops a record of one", async () => {
    const mine = { ...pinned(), url: `${base}/files/new`, size: NEW_ZIP.length, sha256: sha256(NEW_ZIP) };
    for (const name of ["yt-dlp-2026.09.01", "yt-dlp-2026.10.26", "yt-dlp-2026.10.20.exe"]) writeFileSync(join(folder, name), OLD, { mode: 0o755 });
    writeFileSync(join(folder, "yt-dlp-newer.json"), JSON.stringify({ ...mine, version: "2026.11.01", asset: "yt-dlp_single", name: "yt-dlp-2026.11.01" }));
    const using = tool({ pinned: mine });
    expect((await Promise.all([using.run(["a"]), using.run(["b"])])).map(String)).toEqual(["read a\n", "read b\n"]);
    expect(asked).toEqual(["/files/new"]);
    expect(kept()).toEqual(["yt-dlp-2026.10.26", "yt-dlp-newer.json"]);
    // The next engine finds it unpacked.
    expect((await tool({ pinned: mine }).run(["c"])).toString()).toBe("read c\n");
    expect(asked).toEqual(["/files/new"]);
  });

  it("times a run from when yt-dlp starts, not while it is fetched, and takes one that hangs for no reason to look for a newer one", async () => {
    slow = { half: Promise.withResolvers(), rest: Promise.withResolvers() };
    const first = tool({ pinned: { ...pinned(), url: `${base}/files/new`, size: NEW_ZIP.length, sha256: sha256(NEW_ZIP) } }).run(["page"], { limitMs: 1_000 });
    await slow.half.promise;
    await new Promise(resolve => setTimeout(resolve, 1_200));
    slow.rest.resolve();
    expect((await first).toString()).toBe("read page\n");

    const hung = await packed("#!/bin/sh\nexec sleep 30\n");
    files.old = hung;
    asked = [];
    const late = tool({ folder: join(folder, "hung"), pinned: { ...pinned(), size: hung.length, sha256: sha256(hung) } }).run(["page"], { limitMs: 1_000 });
    expect([await failure(late), asked]).toEqual(["it timed out after 1 s.", ["/files/old"]]);
  });

  it("unpacks a build again when a file it runs on is gone", async () => {
    const needs = await packed('#!/bin/sh\n[ -f "$(dirname "$0")/_internal/base" ] || { echo "[PYI-12:ERROR] Failed to load Python" >&2; exit 255; }\necho "read $1"\n', ["_internal/base", "x"]);
    files.old = needs;
    const using = tool({ pinned: { ...pinned(), size: needs.length, sha256: sha256(needs) } });
    expect((await using.run(["a"])).toString()).toBe("read a\n");
    rmSync(join(folder, "yt-dlp-2026.10.26", "_internal"), { recursive: true });
    expect((await using.run(["b"])).toString()).toBe("read b\n");
    expect(asked).toEqual(["/files/old", "/files/old"]);
  });

  it("refuses a build with a file outside its folder", async () => {
    const bad = await packed(NEW, ["../escape", "x"]);
    files.old = bad;
    expect(await failure(tool({ pinned: { ...pinned(), size: bad.length, sha256: sha256(bad) } }).run(["a"]))).toContain("outside its folder");
    expect([existsSync(join(folder, "..", "escape")), kept().filter(name => !name.endsWith(".zip"))]).toEqual([false, []]);
  });

  it("reports the failure as it is when no newer release is out, and asks again only after an hour", async () => {
    latest = release("2026.10.26");
    const using = tool();
    expect(await failure(using.run(["page"]))).toContain("Sign in to confirm you are not a bot");
    expect(await failure(using.run(["page"]))).toContain("Sign in to confirm you are not a bot");
    expect(asked.filter(url => url === "/latest").length).toBe(1);
    // A release came out since: the next failure after the hour finds it.
    latest = release("2026.11.20");
    clock += 59 * 60_000;
    expect(await failure(using.run(["page"]))).toContain("Sign in");
    clock += 2 * 60_000;
    expect((await using.run(["page"])).toString()).toBe("read page\n");
    expect(asked.filter(url => url === "/latest").length).toBe(2);
  });

  it("gives one newer build to calls that fail together", async () => {
    const using = tool();
    expect((await Promise.all([using.run(["a"]), using.run(["b"]), using.run(["c"])])).map(String)).toEqual(["read a\n", "read b\n", "read c\n"]);
    expect([asked.filter(url => url === "/latest").length, asked.filter(url => url === "/files/new").length]).toEqual([1, 1]);
  });

  it.each(["the next call", "a call that waits for it too"])("goes on fetching a newer build when the call that asked for it is stopped, for %s", async who => {
    slow = { half: Promise.withResolvers(), rest: Promise.withResolvers() };
    const using = tool(), stop = new AbortController();
    const read = (signal?: AbortSignal) => using.run(["page"], { signal }).then(String, (error: Error) => error.message);
    const stopped = read(stop.signal);
    await slow.half.promise;
    const beside = who === "the next call" ? undefined : read();
    // Time for that call to fail with the old build as well.
    if (beside) await new Promise(resolve => setTimeout(resolve, 200));
    stop.abort();
    await stopped;
    slow.rest.resolve();
    expect(await (beside ?? read())).toBe("read page\n");
    expect([asked.filter(url => url === "/latest").length, asked.filter(url => url === "/files/new").length]).toEqual([1, 1]);
  });

  it("stops fetching a newer build when the engine closes", async () => {
    slow = { half: Promise.withResolvers(), rest: Promise.withResolvers() };
    const engine = new AbortController();
    const call = failure(tool({ shutdown: engine.signal }).run(["page"]));
    await slow.half.promise;
    engine.abort();
    expect(await Promise.race([call, new Promise(resolve => setTimeout(resolve, 10_000, "still fetching"))])).toContain("Sign in");
  });

  it("never runs a release it can't check: no checksum, another site's file, or bytes that differ from the checksum", async () => {
    for (const about of [{ digest: undefined }, { digest: "sha256:abc" }, { browser_download_url: "https://example.com/yt-dlp_test" }, { size: 0 }]) {
      latest = release("2026.11.20", about);
      expect(await failure(tool().run(["page"])), JSON.stringify(about)).toContain("Sign in");
    }
    expect(asked).not.toContain("/files/new");
    latest = release("2026.11.20");
    files.new = Buffer.from(NEW_ZIP).fill(0, 40, 44);
    expect(await failure(tool().run(["page"]))).toContain("Sign in");
    expect(kept()).toEqual(["yt-dlp-2026.10.26"]);
    expect(logged.at(-1)).toMatch(/^\[tools\] yt-dlp: couldn't move to a newer release: /);
    // An older or malformed "newest" is no reason to move either.
    for (const version of ["2026.09.01", "nightly", "v2026.11.20"]) {
      latest = release(version);
      files.new = NEW_ZIP;
      expect(await failure(tool().run(["page"])), version).toContain("Sign in");
    }
    expect(kept()).toEqual(["yt-dlp-2026.10.26"]);
  });

  it("leaves a yt-dlp of the machine's own as it is", async () => {
    const own = join(folder, "own-yt-dlp");
    writeFileSync(own, OLD);
    chmodSync(own, 0o755);
    expect(await failure(tool({ own }).run(["page"]))).toContain("Sign in");
    expect([asked, existsSync(join(folder, "yt-dlp-newer.json"))]).toEqual([[], false]);
  });

  it("says so on a machine yt-dlp has no build for", async () => {
    expect(await failure(tool({ pinned: undefined }).run(["page"]))).toBe("Scarlet has no video downloader for this kind of machine. Set YT_DLP_PATH to a yt-dlp on it.");
  });

  /** Stops a call while a stand-in for yt-dlp runs, which has noted the process id of the ffmpeg it started. */
  const stopped = async (standIn: string, check: (said: unknown, runs: () => boolean) => Promise<void>) => {
    const own = join(folder, "own-yt-dlp"), noted = join(folder, "ffmpeg");
    writeFileSync(own, standIn);
    chmodSync(own, 0o755);
    const stop = new AbortController();
    const call = failure(tool({ own }).run([noted], { signal: stop.signal }));
    await vi.waitFor(() => expect(readFileSync(noted, "utf8")).toMatch(/\n$/), { timeout: 20_000 });
    const ffmpeg = Number(readFileSync(noted, "utf8"));
    const runs = () => { try { return process.kill(ffmpeg, 0); } catch { return false; } };
    try {
      stop.abort();
      await check(await Promise.race([call, new Promise(resolve => setTimeout(resolve, 10_000, "still waiting"))]), runs);
    } finally {
      if (runs()) process.kill(ffmpeg, "SIGKILL");
      await call;
    }
  };

  // yt-dlp asks its ffmpeg to finish on the first interrupt and ends it on the second. While its connection is stalled
  // ffmpeg doesn't get to finishing.
  it("ends the ffmpeg of a stopped download too, when it is stuck", () => stopped(`#!/usr/bin/env node
const ffmpeg = require("node:child_process").spawn("sleep", ["60"], { stdio: "inherit" });
let asked = false;
process.on("SIGINT", () => { if (asked) { ffmpeg.kill("SIGKILL"); process.exit(1); } asked = true; });
require("node:fs").writeFileSync(process.argv[2], ffmpeg.pid + "\\n");
`, async (said, runs) => {
    expect(said).toContain("cancelled");
    await vi.waitFor(() => expect(runs()).toBe(false));
  }));

  it("ends a stopped call though something yt-dlp left running holds its output", () => stopped('#!/bin/sh\nsleep 60 &\necho $! > "$1"\nwait\n',
    async said => expect(said).toContain("cancelled")));

  it("ends everything it started at once on Windows, where no signal is passed on", async () => {
    const system = join(folder, "System32"), told = join(folder, "told");
    mkdirSync(system);
    writeFileSync(join(system, "taskkill.exe"), `#!/bin/sh\necho "$@" > '${told}'\nkill -KILL "$2"\n`);
    chmodSync(join(system, "taskkill.exe"), 0o755);
    vi.stubEnv("SystemRoot", folder);
    const stop = async () => {
      const child = spawn("sleep", ["60"]);
      stopDownloader(child, "win32");
      return { pid: child.pid, ended: await once(child, "exit") };
    };
    try {
      const { pid, ended } = await stop();
      expect([ended, readFileSync(told, "utf8")]).toEqual([[null, "SIGKILL"], `/PID ${pid} /T /F\n`]);
      // On a machine where taskkill can't run, the file that was started ends at least.
      rmSync(system, { recursive: true });
      expect((await stop()).ended).toEqual([null, "SIGTERM"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe.skipIf(!process.env.SCARLET_TEST_WEB_VIDEO)("the real release page", () => {
  it("names a build for this machine that passes its own checksum and runs", async () => {
    const mine = DOWNLOADERS[`${process.platform}-${process.arch}`]!;
    // As if the engine had shipped with an earlier build: the newest release is then the one to move to.
    const using = new VideoDownloader({ folder, pinned: { ...mine, version: "2026.01.01" }, log: line => logged.push(line) });
    const signal = new AbortController().signal;
    expect(await using.update(signal)).toBe(true);
    const path = await using.path(signal);
    expect(path).toMatch(/yt-dlp-\d{4}\.\d{2}\.\d{2}/);
    expect((await using.run(["--version"])).toString().trim()).toMatch(/^\d{4}\.\d{2}\.\d{2}/);
  }, 300_000);
});
