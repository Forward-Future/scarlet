/** The native host runs the same ACP client as the standalone host, through Scarlet's bundled engine. */
import { killStoppedNow } from "../processTree.js";
import { runOpenCode } from "./opencode.js";
import type { RunAgentOptions } from "./types.js";

export async function runOpenCodeDesktop() {
  const stop = new AbortController();
  const abort = () => stop.abort();
  // The desktop signals both this process group and this PID. Stay alive to reap the separate ACP group.
  process.on("SIGTERM", abort);
  process.on("SIGINT", abort);
  // The desktop owns this process. Never keep spending on a request if that process has gone away.
  const parent = process.ppid;
  const watch = setInterval(() => { if (process.ppid !== parent) abort(); }, 1000).unref();
  try {
    process.stdin.setEncoding("utf8");
    let request = "";
    for await (const part of process.stdin) request += part;
    const { bin, model, resumeSession, systemPrompt, instruction, mcp, stallMs } = JSON.parse(request) as RunAgentOptions;
    const result = await runOpenCode({
      agent: "opencode", bin, model, resumeSession, systemPrompt, instruction, mcp, stallMs, cwd: process.cwd(), signal: stop.signal,
      onEvent: event => process.stdout.write(JSON.stringify({ event }) + "\n"),
    });
    process.stdout.write(JSON.stringify({ result }) + "\n");
  } finally {
    clearInterval(watch);
    killStoppedNow();
    process.off("SIGTERM", abort);
    process.off("SIGINT", abort);
  }
}
