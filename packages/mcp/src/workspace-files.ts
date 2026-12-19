import { spawn } from "node:child_process";
import { realpath, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";

// Resolve only the host-owned ancestors (including /var -> /private/var).
// The helper opens the artifact directory itself without trusting links in it.
async function artifactRoot(workDir: string): Promise<string> {
  const dir = resolve(workDir);
  return join(await realpath(dirname(dir)), basename(dir));
}

function artifactName(workDir: string, root: string, input: string): string {
  const target = resolve(workDir, input);
  const rel = [resolve(workDir), root].map(base => relative(base, target))
    .find(part => part && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
  if (!rel) throw new Error("File must be inside the task artifact directory");
  if (rel.split(sep).some(part => part.startsWith(".") || (process.platform === "win32" && /[:]|[ .]$/.test(part)))) {
    throw new Error("Invalid artifact path");
  }
  return rel;
}

// Node cannot anchor mkdir, open, rename and cleanup to directory handles on
// every desktop. Use the same Go implementation in the app and standalone MCP.
// Never fall back to a path-based operation or search the task's PATH.
export function confinedFileHelper(): { program: string; prefix: string[] } {
  const ext = process.platform === "win32" ? ".exe" : "";
  return isSea()
    ? { program: join(dirname(process.execPath), "scarlet-net" + ext), prefix: ["artifact"] }
    : { program: fileURLToPath(new URL("../dist/scarlet-artifacts" + ext, import.meta.url)), prefix: [] };
}

function run(operation: string[], data?: string | Uint8Array): Promise<Buffer<ArrayBuffer>> {
  const { program, prefix } = confinedFileHelper();
  const args = [...prefix, ...operation];
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      windowsHide: true,
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
    });
    const chunks: Buffer[] = [];
    let error = "";
    child.once("error", reject);
    child.stdout.once("error", reject);
    child.stderr.once("error", reject);
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.stderr.setEncoding("utf8").on("data", line => { error += line; });
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      // An early refusal closes stdin. Report its reason from stderr on close.
      if (err.code !== "EPIPE") reject(err);
    });
    child.once("close", code => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(error.trim() || "Could not access the task artifact directory"));
    });
    child.stdin.end(data);
  });
}

export async function readArtifact(workDir: string, input: string): Promise<Buffer<ArrayBuffer>> {
  const root = await artifactRoot(workDir);
  return run(["read", root, artifactName(workDir, root, input)]);
}

export async function writeArtifact(workDir: string, output: string, data: string | Uint8Array): Promise<string> {
  const root = await artifactRoot(workDir);
  const name = artifactName(workDir, root, output);
  await run(["write", root, name, String(Buffer.byteLength(data))], data);
  return join(root, name);
}

/** Remove the session's own files except the exports the editor was given. */
export async function removeSessionFiles(dir: string, keep: ReadonlySet<string>): Promise<void> {
  const root = await artifactRoot(dir);
  const names = [...keep].map(path => artifactName(dir, root, path));
  await run(["clean", root], JSON.stringify(names));
  if (!names.length) await rmdir(root);
}

export function guessKind(name: string): "video" | "audio" | "image" | "graphic" {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (["mp4", "mov", "mkv", "webm", "avi", "m4v", "mts", "mxf"].includes(ext)) return "video";
  if (["wav", "mp3", "aac", "m4a", "flac", "ogg", "oga", "aif", "aiff", "opus", "caf", "wma", "weba"].includes(ext)) return "audio";
  if (["png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "avif", "bmp", "tif", "tiff", "ico"].includes(ext)) return "image";
  if (["svg", "json", "lottie"].includes(ext)) return "graphic";
  return "video";
}

export function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, "_");
}
