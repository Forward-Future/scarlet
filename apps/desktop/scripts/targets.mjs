// Shared by the scripts that fetch or build the desktop app's bundled tools.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

/** The Rust target each supported Node platform and architecture builds for. */
export const HOST_TRIPLES = {
  "win32-x64": "x86_64-pc-windows-msvc",
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
};

/** This machine's Rust target, or undefined when Scarlet doesn't build for it. */
export function hostTripleOrNone() {
  return HOST_TRIPLES[`${process.platform}-${process.arch}`];
}

export function hostTriple() {
  const triple = hostTripleOrNone();
  if (!triple) throw new Error(`no default target for ${process.platform}-${process.arch}; pass --target`);
  return triple;
}

/** The value after `name` in `args`, as in `--target <triple>`. */
export function option(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** HTTP status codes worth retrying on transient upstream outages or rate limits. */
export function isRetryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function retryDelayMs(attempt, baseDelayMs, maxDelayMs, retryAfterHeader) {
  const seconds = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.round(seconds * 1000), maxDelayMs);
  return Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
}

/** Fetch a URL, retrying transient network errors and 408/429/5xx responses with backoff. */
export async function fetchWithRetry(url, {
  attempts = 5,
  baseDelayMs = 1500,
  maxDelayMs = 30_000,
  redirect = "follow",
  fetchImpl = fetch,
  sleep = defaultSleep,
  log = console.warn,
  label = "[download]",
} = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchImpl(url, { redirect });
      if (res.ok) return res;
      const status = res.status;
      const retryAfter = res.headers?.get?.("retry-after");
      await res.body?.cancel?.().catch(() => {});
      const error = new Error(`download failed (${status}): ${url}`);
      error.retryable = isRetryableStatus(status);
      if (!error.retryable || attempt === attempts) throw error;
      const delay = retryDelayMs(attempt, baseDelayMs, maxDelayMs, retryAfter);
      log(`${label} attempt ${attempt}/${attempts} failed (HTTP ${status}) for ${url}; retrying in ${delay}ms`);
      await sleep(delay);
    } catch (error) {
      if (error?.retryable === false || attempt === attempts) throw error;
      const delay = retryDelayMs(attempt, baseDelayMs, maxDelayMs, null);
      log(`${label} attempt ${attempt}/${attempts} failed (${error?.message ?? error}) for ${url}; retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
}

/** Download a URL to `dest` and verify its SHA-256, retrying transient HTTP, stream, or truncation errors. */
export async function downloadVerifiedFile(url, dest, expectedSha256, {
  attempts = 5,
  baseDelayMs = 1500,
  maxDelayMs = 30_000,
  redirect = "follow",
  fetchImpl = fetch,
  sleep = defaultSleep,
  log = console.warn,
  label = "[download]",
} = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let retryAfter = null;
    try {
      const res = await fetchImpl(url, { redirect });
      if (!res.ok) {
        retryAfter = res.headers?.get?.("retry-after");
        await res.body?.cancel?.().catch(() => {});
        const error = new Error(`download failed (${res.status}): ${url}`);
        error.retryable = isRetryableStatus(res.status);
        throw error;
      }
      if (!res.body) throw new Error(`download returned empty body: ${url}`);
      const hash = createHash("sha256");
      await pipeline(res.body, async function* (source) {
        for await (const chunk of source) {
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(dest));
      const sum = hash.digest("hex");
      if (sum !== expectedSha256) {
        throw new Error(`checksum mismatch for ${url}\n  expected ${expectedSha256}\n  got      ${sum}`);
      }
      return dest;
    } catch (error) {
      rmSync(dest, { force: true });
      if (error?.retryable === false || attempt === attempts) throw error;
      const delay = retryDelayMs(attempt, baseDelayMs, maxDelayMs, retryAfter);
      log(`${label} attempt ${attempt}/${attempts} failed (${String(error?.message ?? error).split("\n")[0]}); retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
}

/** bsdtar reads zips on Windows 10+ and macOS; Git Bash's GNU tar does not, hence the explicit path. */
export function unzip(zip, dest) {
  mkdirSync(dest, { recursive: true });
  if (process.platform === "win32") {
    const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    execFileSync(tar, ["-xf", zip, "-C", dest], { stdio: "inherit" });
  } else if (existsSync("/usr/bin/unzip")) {
    execFileSync("/usr/bin/unzip", ["-q", "-o", zip, "-d", dest], { stdio: "inherit" });
  } else {
    execFileSync("tar", ["-xf", zip, "-C", dest], { stdio: "inherit" });
  }
}
