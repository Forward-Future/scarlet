import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { isSea } from "node:sea";
import { promisify } from "node:util";
import { confinedFileHelper } from "@scarlet/mcp/workspace-files";

const exec = promisify(execFile);

export type WindowsHeadlessCode =
  | "changed"
  | "exists"
  | "reparse"
  | "hardlink"
  | "notfound"
  | "invalid"
  | "nospace"
  | "denied"
  | "aborted"
  | "failed";

export class WindowsHeadlessError extends Error {
  constructor(readonly code: WindowsHeadlessCode) {
    super(code);
  }
}

type HelperReply = {
  ok?: boolean;
  code?: WindowsHeadlessCode;
  dev?: string;
  ino?: string;
  size?: number;
  space?: number;
};

type SpaceCheck = (remaining: number) => Promise<void>;

function requireHelper() {
  const helper = confinedFileHelper();
  if (!existsSync(helper.program)) {
    throw new Error(isSea()
      ? "Headless folder safety checks require scarlet-net.exe beside scarlet-engine.exe."
      : "Headless folder safety checks require the workspace file helper. Run pnpm --filter @scarlet/mcp build first.");
  }
  return helper;
}

function helperProcessOptions() {
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  return {
    // Keep the helper's working directory out of caller and temp folders, and avoid inheriting PATH or secrets.
    cwd: systemRoot || undefined,
    env: systemRoot ? { SystemRoot: systemRoot } : {},
    windowsHide: true,
  };
}

function parseReply(text: string): HelperReply | undefined {
  const line = text.trim();
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" ? parsed as HelperReply : undefined;
  } catch {
    return undefined;
  }
}

function parseIdentity(reply: HelperReply | undefined): { dev: bigint; ino: bigint } {
  if (!reply?.ok || typeof reply.dev !== "string" || typeof reply.ino !== "string") {
    throw new WindowsHeadlessError(reply?.code ?? "failed");
  }
  try {
    return { dev: BigInt(reply.dev), ino: BigInt(reply.ino) };
  } catch {
    throw new WindowsHeadlessError("failed");
  }
}

/** Windows PowerShell can fail on deep paths. Accept only a complete, read-only check by the
 * packaged helper, which walks by handles without following junctions or changing permissions. */
export function verifyPrivateLibrary(root: string): boolean {
  try {
    const { program, prefix } = requireHelper();
    const stdout = execFileSync(program, [...prefix, "headless", "verify-library", root], {
      ...helperProcessOptions(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return parseReply(stdout)?.ok === true;
  } catch {
    return false;
  }
}

export function inspectWindowsHeadlessDir(root: string, writable: boolean): { dev: bigint; ino: bigint } {
  const { program, prefix } = requireHelper();
  const args = [...prefix, "headless", "inspect-dir", root, ...(writable ? ["writable"] : [])];
  let stdout: string;
  try {
    stdout = execFileSync(program, args, { ...helperProcessOptions(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const output = (error as { stdout?: string | Buffer }).stdout;
    const reply = output !== undefined ? parseReply(String(output)) : undefined;
    throw new WindowsHeadlessError(reply?.code ?? "failed");
  }
  return parseIdentity(parseReply(stdout));
}

export async function inspectWindowsImport(root: string, relPath: string): Promise<{ dev: bigint; ino: bigint; size: number }> {
  const { program, prefix } = requireHelper();
  const args = [...prefix, "headless", "inspect-import", root, relPath];
  let stdout: string;
  try {
    ({ stdout } = await exec(program, args, { ...helperProcessOptions(), encoding: "utf8" }));
  } catch (error) {
    const output = (error as { stdout?: string | Buffer }).stdout;
    const reply = output !== undefined ? parseReply(String(output)) : undefined;
    throw new WindowsHeadlessError(reply?.code ?? "failed");
  }
  const reply = parseReply(stdout);
  const id = parseIdentity(reply);
  if (typeof reply?.size !== "number" || !Number.isSafeInteger(reply.size) || reply.size < 0) {
    throw new WindowsHeadlessError("failed");
  }
  return { ...id, size: reply.size };
}

function createLineReader(stream: NodeJS.ReadableStream) {
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  const lines: string[] = [];
  const waiters: Array<(line: string | null) => void> = [];
  let ended = false;
  rl.on("line", line => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  });
  rl.once("close", () => {
    if (ended) return;
    ended = true;
    while (waiters.length) waiters.shift()!(null);
  });
  return {
    next(): Promise<string | null> {
      if (lines.length) return Promise.resolve(lines.shift()!);
      if (ended) return Promise.resolve(null);
      return new Promise(resolve => waiters.push(resolve));
    },
    close() {
      rl.close();
    },
  };
}

const STOP_TIMEOUT_MS = 5_000;

async function openSession(args: string[]) {
  const { program, prefix } = requireHelper();
  const child = spawn(program, [...prefix, "headless", ...args], {
    ...helperProcessOptions(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {});
  child.stderr.resume();
  const reader = createLineReader(child.stdout);
  const exited = new Promise<void>(resolve => {
    child.once("error", () => {
      reader.close();
      resolve();
    });
    child.once("close", () => resolve());
  });
  let stdinEnded = false;
  const send = (payload: object) => {
    if (!stdinEnded && child.stdin.writable && !child.stdin.destroyed) {
      child.stdin.write(JSON.stringify(payload) + "\n");
    }
  };
  const endStdin = () => {
    if (stdinEnded) return;
    stdinEnded = true;
    if (!child.stdin.destroyed) child.stdin.end();
  };
  const waitForExit = async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      await exited;
      return;
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, STOP_TIMEOUT_MS);
    timer.unref();
    try { await exited; }
    finally { clearTimeout(timer); }
  };
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      send({ op: "close" });
      endStdin();
      try { await waitForExit(); }
      finally { reader.close(); }
    })();
    return closing;
  };
  const readJson = async () => {
    const line = await reader.next();
    return line === null ? undefined : parseReply(line);
  };

  const first = await readJson();
  if (!first?.ok) {
    await close();
    throw new WindowsHeadlessError(first?.code ?? "failed");
  }

  const transfer = async (command: object, signal: AbortSignal | undefined, checkSpace: SpaceCheck) => {
    signal?.throwIfAborted();
    let spaceError: unknown;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      send({ op: "abort" });
      endStdin();
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }, STOP_TIMEOUT_MS);
      killTimer.unref();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let final: HelperReply | undefined;
    try {
      send(command);
      for (;;) {
        const reply = await readJson();
        if (!reply) break;
        if (typeof reply.space === "number") {
          if (!signal?.aborted && spaceError === undefined) {
            try { await checkSpace(reply.space); }
            catch (error) { spaceError = error; }
          }
          if (signal?.aborted || spaceError !== undefined) {
            send({ op: "abort" });
            endStdin();
          } else {
            send({ op: "go" });
          }
          continue;
        }
        final = reply;
        break;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (killTimer) clearTimeout(killTimer);
      endStdin();
      await waitForExit();
      reader.close();
    }
    if (final?.ok) return;
    signal?.throwIfAborted();
    if (spaceError !== undefined) throw spaceError;
    throw new WindowsHeadlessError(final?.code ?? "failed");
  };

  return { first, transfer, close };
}

export async function openWindowsImport(root: string, relPath: string, dev: bigint, ino: bigint) {
  const session = await openSession(["open-import", root, relPath, dev.toString(), ino.toString()]);
  const size = session.first.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    await session.close();
    throw new WindowsHeadlessError("failed");
  }
  return {
    handle: { close: session.close },
    size,
    copyTo: (dest: string, signal: AbortSignal, checkSpace: SpaceCheck) =>
      session.transfer({ op: "copy", dest }, signal, checkSpace),
  };
}

export async function openWindowsExport(root: string, dev: bigint, ino: bigint, requested: string) {
  const session = await openSession(["open-export", root, dev.toString(), ino.toString(), requested]);
  return {
    publish: (source: string, signal: AbortSignal | undefined, checkSpace: SpaceCheck) =>
      session.transfer({ op: "publish", source }, signal, checkSpace),
    close: session.close,
  };
}
