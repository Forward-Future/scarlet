import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

/** A protobuf field holding text or another message. */
const field = (number: number, body: string | number[]): number[] => [number << 3 | 2, body.length, ...(typeof body === "string" ? Buffer.from(body) : body)];
/** The smallest model ONNX Runtime opens: it hands back the one number it is given. */
function tinyModel() {
  const port = (name: string) => [...field(1, name), ...field(2, field(1, [8, 1, ...field(2, field(1, [8, 1]))]))];
  const node = [...field(1, "in"), ...field(2, "out"), ...field(4, "Identity")];
  const graph = [...field(1, node), ...field(2, "tiny"), ...field(11, port("in")), ...field(12, port("out"))];
  return Buffer.from([8, 8, ...field(7, graph), ...field(8, [16, 13])]);
}

it.for(["idle", "busy"])("goes quietly when the engine does, with a model still loaded (%s)", async (state, { onTestFinished }) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-audio-worker-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const model = join(dir, "tiny.onnx");
  await writeFile(model, tinyModel());
  // The real helper in its own process: how native code goes down with a process can't be seen from inside one.
  // Node's own warnings are off, since version 22 has one about the proxy settings in the environment.
  const helper = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
    const { loadRuntime } = await import(${JSON.stringify(import.meta.resolve("./uhm.ts"))});
    const { serveAudioWorker } = await import(${JSON.stringify(import.meta.resolve("./audioWorker.ts"))});
    globalThis.session = await loadRuntime().InferenceSession.create(${JSON.stringify(model)});
    serveAudioWorker();
    // A model at work holds the process, so it hears that the engine has gone only once it has answered.
    process.on("message", () => { process.send("busy"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); });
    process.send("idle");
  `], { stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  onTestFinished(() => { helper.kill("SIGKILL"); });
  let wrote = "";
  helper.stderr!.on("data", (data: Buffer) => { wrote += data.toString("utf8"); });
  // Not "close", which never comes once this end has disconnected.
  const gone = Promise.all([once(helper, "exit"), once(helper.stderr!, "end")]);
  const said = (word: string) => Promise.race([
    new Promise<void>(resolve => helper.on("message", message => { if (message === word) resolve(); })),
    gone.then(() => { throw new Error(`The helper stopped before it was ${word}: ${wrote}`); }),
  ]);
  await said("idle");
  if (state === "busy") {
    helper.send({ id: 1, kind: "faces", frames: "", width: 9999, height: 1, model });
    await said("busy");
  }

  helper.disconnect();

  const [[, signal]] = await gone;
  // macOS keeps a crash report for each process that aborts.
  expect({ wrote, crashed: signal === "SIGABRT" }).toEqual({ wrote: "", crashed: false });
});
