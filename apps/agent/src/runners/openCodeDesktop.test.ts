import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

// macOS and Linux signal the bridge twice, once as a group and once by PID. OpenCode owns a separate process group.
it.skipIf(process.platform === "win32")("reaps a stubborn ACP process before the desktop kills its bridge", async () => {
  const home = await mkdtemp(join(tmpdir(), "scarlet-acp-stop-"));
  const cwd = join(home, "task");
  await mkdir(cwd);
  const bin = join(home, "fake.cjs");
  const cancelled = join(home, "cancelled");
  await writeFile(bin, `#!${process.execPath}
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { method, id } = JSON.parse(line);
      if (method === "session/cancel") require("node:fs").writeFileSync(${JSON.stringify(cancelled)}, "true");
      if (method === "initialize") console.log(JSON.stringify({ id, result: { protocolVersion: 1 } }));
      if (method === "session/new") console.log(JSON.stringify({ id, result: { sessionId: String(process.pid) } }));
    });
  `, { mode: 0o700 });
  const source = new URL("./openCodeDesktop.ts", import.meta.url);
  const bridge = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e",
    `import {runOpenCodeDesktop} from "${source.href}"; await runOpenCodeDesktop();`],
  { cwd, env: { HOME: home, PATH: process.env.PATH }, detached: true });
  let pid: number | undefined;
  onTestFinished(async () => {
    if (pid) { try { process.kill(-pid, "SIGKILL"); } catch { /* already stopped */ } }
    if (!bridge.signalCode && bridge.exitCode === null) bridge.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  });
  const done = once(bridge, "close");
  let output = "";
  bridge.stdout.on("data", chunk => { output += chunk; });
  bridge.stdin.end(JSON.stringify({ bin, mcp: { command: "engine", args: ["mcp"], env: {} }, systemPrompt: "rules", instruction: "edit" }));
  await vi.waitFor(() => expect(output).toContain("OpenCode started"), { timeout: 4000 });
  pid = Number(JSON.parse(output.split("\n")[0]!).event.data.sessionId);
  expect(pid).toBeGreaterThan(1);
  process.kill(-bridge.pid!, "SIGTERM");
  await vi.waitFor(async () => expect(await readFile(cancelled, "utf8")).toBe("true"));
  bridge.kill("SIGTERM");
  await vi.waitFor(() => expect(bridge.exitCode).toBe(0), { timeout: 4500 });
  await done;
  expect(output).toContain('"aborted":true');
  expect(() => process.kill(pid!, 0)).toThrow();
  pid = undefined;
}, 12_000);
