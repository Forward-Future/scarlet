import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, vi } from "vitest";
import * as cdp from "./chromeCdp.js";
import { renderGraphic } from "./graphic.js";

const atOnce = Number(process.env.LOOK_AT_ONCE ?? 1), minutes = Number(process.env.LOOK_MINUTES ?? 16);
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const windows = process.platform === "win32";
type Seen = { pid: number; mode: string; closeMs: number; closedAt: number; helpers: { id: number; type: string }[] };

function describe(ids: number[]): Promise<string> {
  const script = `$ErrorActionPreference='SilentlyContinue'; foreach ($i in ${ids.join(",")}) { $c = Get-CimInstance Win32_Process -Filter "ProcessId=$i"; $p = Get-Process -Id $i; ` +
    `if (!$c -and !$p) { "$i gone"; continue }; $w = ($p.Threads | Group-Object { "$($_.ThreadState)/$($_.WaitReason)" } | ForEach-Object { "$($_.Name)x$($_.Count)" }) -join ' '; ` +
    `$k = [regex]::Match($c.CommandLine, '--(type|utility-sub-type)=\\S+').Value; "$i $($c.Name) $k parent=$($c.ParentProcessId) made=$($c.CreationDate.ToString('HH:mm:ss')) cpu=$($p.CPU) handles=$($p.HandleCount) threads=$w" }; "now $((Get-Date).ToString('HH:mm:ss'))"`;
  return new Promise(done => execFile("powershell.exe", ["-NoProfile", "-Command", script], { windowsHide: true, timeout: 60_000 }, (e, out) => done(e ? "no answer: " + e.message.slice(0, 80) : out.trim().replace(/\r?\n/g, " || "))));
}

it("counts how long a graphic's Chrome leaves programs running", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "left-")), end = Date.now() + minutes * 60_000;
  const seen = new Map<cdp.Browser, Seen>(), times: Record<string, number[]> = {}, closes: Record<string, number[]> = {};
  const open = cdp.openPage, close = cdp.Browser.prototype.close;
  const crashing = new WeakSet<cdp.Browser>();
  let made = 0, bad = 0;
  vi.spyOn(cdp, "openPage").mockImplementation(async (browser, url, ...rest) => {
    const page = await open(browser, url, ...rest);
    const { processInfo } = await browser.send("SystemInfo.getProcessInfo") as { processInfo: { id: number; type: string }[] };
    const was = seen.get(browser) ?? { pid: (browser as any).child.pid, mode: "", closeMs: 0, closedAt: 0, helpers: [] };
    for (const p of processInfo) if (!was.helpers.some(h => h.id === p.id)) was.helpers.push(p);
    seen.set(browser, was);
    if (String(url).includes("crash") && !crashing.has(browser)) {
      crashing.add(browser);
      const send = cdp.Browser.prototype.send.bind(browser);
      vi.spyOn(browser, "send").mockImplementation((method, ...asked) => {
        if (method === "Page.captureScreenshot") void send("Page.crash", {}, page.sessionId).catch(() => undefined);
        return send(method, ...asked);
      });
    }
    return page;
  });
  const follows: Promise<void>[] = [];
  vi.spyOn(cdp.Browser.prototype, "close").mockImplementation(async function (this: cdp.Browser) {
    const was = seen.get(this), child = (this as any).child, began = Date.now(), mode = made % 4 < 2 ? "today" : "tree";
    if (mode === "tree" && windows && child.exitCode === null && child.signalCode === null) {
      (this as any).closing = true;
      const killer = spawn(path.join(process.env.SystemRoot!, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      await new Promise(r => { killer.once("exit", r); killer.once("error", r); });
    }
    await close.call(this);
    if (!was || was.closedAt) return;
    was.mode = mode; was.closeMs = Date.now() - began; was.closedAt = Date.now();
    follows.push((async () => {
      const kind = crashing.has(this) ? "crashed" : "ordinary", key = `${mode} ${kind}`;
      let told = 0;
      for (;;) {
        const left = was.helpers.filter(h => running(h.id)), ms = Date.now() - began;
        if (!left.length) { (times[key] ??= []).push(ms); (closes[key] ??= []).push(was.closeMs); if (ms > 5000) console.error("LEFT gone after", ms, key, "close", was.closeMs); return; }
        if (ms > 240_000) { bad++; (times[key] ??= []).push(ms); console.error("LEFT NEVER", key, left.map(h => `${h.type} ${h.id}`).join(", ")); return; }
        if (ms > [5000, 20_000, 60_000, 180_000, Infinity][told]!) { told++; console.error("LEFT", ms, key, "browser", was.pid, left.map(h => `${h.type} ${h.id}`).join(", "), "::", windows ? await describe([was.pid, ...left.map(h => h.id)]) : ""); }
        await wait(100);
      }
    })());
  });
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (Date.now() < end) {
      const n = made++, crash = n % 2 === 0, file = path.join(dir, `${crash ? "crash" : "fine"}${n}.html`);
      await fs.writeFile(file, "<!doctype html><p>Hi</p>");
      await renderGraphic({ htmlFile: file, width: 160, height: 80, fps: 10, duration: 0.3, autoFormat: true, output: path.join(dir, `g${n}.mov`), signal: AbortSignal.timeout(90_000), checkLegibility: () => {} })
        .then(() => crash && console.error("LEFT no crash"), e => { if (!crash) console.error("LEFT failed", (e as Error).message.slice(0, 160)); });
      await fs.rm(file, { force: true });
    }
  }));
  await Promise.all(follows);
  const at = (list: number[], q: number) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))];
  for (const key of Object.keys(times).sort()) console.error("LEFT total", key, "n", times[key]!.length, "| gone after ms: half", at(times[key]!, 0.5), "9 of 10", at(times[key]!, 0.9), "99%", at(times[key]!, 0.99), "longest", at(times[key]!, 1), "| closing took: half", at(closes[key] ?? [0], 0.5), "longest", at(closes[key] ?? [0], 1));
  console.error("LEFT made", made, "never gone", bad);
}, 40 * 60_000);
