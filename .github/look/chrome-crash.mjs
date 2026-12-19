// Temporary: how the packaged browser goes when a page of it crashes on this computer.
import { spawn, execSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const chrome = process.env.SCARLET_CHROME;
const sh = c => { try { return execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); } catch (e) { return `(${String(e.message).split("\n")[0]})`; } };
console.log(sh("uname -r"), "| core:", sh("cat /proc/sys/kernel/core_pattern"), "| limit", sh("bash -c 'ulimit -c'"), "| dumpable", sh("cat /proc/sys/fs/suid_dumpable"), "| pipe limit", sh("cat /proc/sys/kernel/core_pipe_limit"));
const ARGS = ["--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-breakpad", "--disable-crash-reporter", "--mute-audio", "--incognito"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function look(name, { args = ARGS, how = "Page.crash", watch = 12_000 } = {}) {
  console.log(`\n===== ${name}`);
  const child = spawn(chrome, [...args, `--user-data-dir=${mkdtempSync(join(tmpdir(), "crash-"))}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  let id = 0, rest = "", stderr = ""; const waiting = new Map(), t0 = Date.now(); let quiet = true;
  const at = () => ((Date.now() - t0) / 1000).toFixed(2);
  child.stderr.on("data", d => { stderr += d; });
  child.stdio[4].on("data", d => { const parts = (rest + d).split("\0"); rest = parts.pop(); for (const p of parts) { const m = JSON.parse(p); if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id); } else if (!quiet) console.log(at(), "event", m.method, JSON.stringify(m.params).slice(0, 160)); } });
  child.stdio[3].on("error", () => {});
  const send = (method, params = {}, sessionId) => new Promise(r => { const n = ++id; waiting.set(n, r); child.stdio[3].write(JSON.stringify({ id: n, method, params, sessionId }) + "\0"); });
  const processes = () => sh(`ps -eo pid,ppid,stat,wchan:32,etimes,args | grep -- 'chrome-headless-shell' | grep -v grep | sed -E 's/(--type=[a-z-]+).*/\\1/' | cut -c1-150`);
  try {
    const { result: { targetId } } = await send("Target.createTarget", { url: "about:blank" });
    const { result: { sessionId } } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId); await send("Runtime.enable", {}, sessionId); await send("Inspector.enable", {}, sessionId); await send("Target.setDiscoverTargets", { discover: true });
    await send("Page.navigate", { url: "data:text/html,One" }, sessionId); await sleep(1500);
    const { result: { processInfo } } = await send("SystemInfo.getProcessInfo");
    console.log("processes by Chrome:", processInfo.map(p => `${p.type} ${p.id}`).join(", ")); console.log(processes());
    quiet = false; console.log(at(), "crash now");
    const asked = how === "Page.crash" ? send("Page.crash", {}, sessionId) : how === "chrome://crash" ? send("Page.navigate", { url: "chrome://crash" }, sessionId) : undefined;
    void asked?.then(m => console.log(at(), "answer", JSON.stringify(m).slice(0, 200)));
    if (!asked) { const pids = sh(`ps -eo pid,args | grep -- '--type=renderer' | grep -v grep | awk '{print $1}'`).split(/\s+/); for (const pid of pids) console.log("kill", how, pid, sh(`kill -${how} ${pid}`)); }
    await sleep(1500); console.log(at(), "after 1.5 s\n" + processes()); console.log("handlers:", sh("ps -eo pid,stat,etimes,args | grep -iE 'apport|coredump' | grep -v grep | cut -c1-160"));
    await sleep(watch - 1500); console.log(at(), "at the end\n" + processes());
    const alive = await Promise.race([send("Runtime.evaluate", { expression: "1+1" }, sessionId), sleep(2000).then(() => "no answer")]);
    console.log("asked 1+1:", JSON.stringify(alive).slice(0, 160));
  } catch (e) { console.log("failed", e); }
  console.log("stderr:", stderr.split("\n").filter(l => !/dbus|gcm/i.test(l)).slice(0, 25).join("\n").slice(0, 2500));
  child.kill("SIGKILL"); await sleep(300);
}
if (process.argv[2] === "try") { await look("try", { watch: 3000 }); process.exit(0); }
await look("as Scarlet starts it");
await look("without its sandbox", { args: [...ARGS, "--no-sandbox"] });
await look("with its crash reporter", { args: ARGS.filter(a => !/breakpad|crash-reporter/.test(a)) });
await look("chrome://crash", { how: "chrome://crash" });
await look("killed by a fault", { how: "SEGV" });
await look("killed outright", { how: "KILL" });
await look("as Scarlet starts it, for longer", { watch: 60_000 });
process.exit(0);
