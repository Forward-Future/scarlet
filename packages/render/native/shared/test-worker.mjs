import assert from "node:assert/strict";
import { spawn } from "node:child_process";

/** Starts a native frame worker and exposes a buffered fixed-length stdout reader. */
export function startWorker(worker, { captureStderr = false } = {}) {
  const child = spawn(worker, [], { stdio: ["pipe", "pipe", captureStderr ? "pipe" : "inherit"] });
  let waiting = Buffer.alloc(0), errors = "";
  if (captureStderr) child.stderr.on("data", text => { errors += text; });
  const stream = child.stdout[Symbol.asyncIterator]();
  async function read(length) {
    while (waiting.length < length) {
      const { value, done } = await stream.next();
      if (done) {
        if (captureStderr) throw new Error("the worker stopped: " + errors);
        assert.fail("the worker stopped");
      }
      waiting = Buffer.concat([waiting, value]);
    }
    const out = waiting.subarray(0, length);
    waiting = waiting.subarray(length);
    return out;
  }
  return { child, read, errors: () => errors };
}
