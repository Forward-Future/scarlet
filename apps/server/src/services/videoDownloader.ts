/**
 * Scarlet's copy of yt-dlp, which reads and downloads videos on the web. It starts on the build pinned here, the one
 * the engine was tested with. Sites change what they serve every few weeks and an old yt-dlp then fails, so when a
 * call fails Scarlet looks for a newer release, fetches it by the checksum its release page gives, runs the call again
 * with it and keeps it from then on. Nobody has to move the pin for the editor's downloads to work again.
 *
 * It is the build that comes as a folder, unpacked here once. The single file unpacks itself on every start, and macOS
 * checks each of those files anew: a search that the site answered in about a second took 9, and a request that looked
 * for clips spent most of ten minutes on 44 such starts (2026-12-21).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, constants, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { pipeline } from "node:stream/promises";
import { removeTemporary, renameWithRetry } from "@scarlet/render";
import { HttpError } from "../errors.js";
import { FfmpegError, run, type RunOptions } from "../render/ffmpeg.js";
import { LocalWhisperModel, type PinnedModel } from "../transcribe/localModel.js";
import { openZip } from "../zip.js";

/** One build of yt-dlp: the release it is from, its file's name there, and its size and checksum. */
export interface DownloaderBuild extends PinnedModel { version: string; asset: string }

const ORIGIN = "https://github.com/yt-dlp/yt-dlp/releases/download/";
const RELEASES = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
/** A failure is as often the video's (private, taken down) as the downloader's: ask what the newest release is once an hour at most. */
const CHECK_EVERY_MS = 60 * 60_000;

const RELEASE = "2026.12.12";
const fileName = (version: string) => `yt-dlp-${version}.zip`;
const pinned = (asset: string, size: number, sha256: string): DownloaderBuild =>
  ({ version: RELEASE, asset, name: fileName(RELEASE), url: `${ORIGIN}${RELEASE}/${asset}`, size, sha256 });

/** The builds the engine was tested with, one for each machine Scarlet runs on. */
export const DOWNLOADERS: Record<string, DownloaderBuild> = {
  "darwin-arm64": pinned("yt-dlp_macos.zip", 55660414, "29148ce37b511c90c7df1972b0c42746b20eef22dfc307224a1364ca3b5e1991"),
  "darwin-x64": pinned("yt-dlp_macos.zip", 55660414, "29148ce37b511c90c7df1972b0c42746b20eef22dfc307224a1364ca3b5e1991"),
  "win32-x64": pinned("yt-dlp_win.zip", 23971608, "838224680e56894d2873fad6441c29a6f52641d96f7ecfd03dd3c799be53a9d7"),
  "win32-arm64": pinned("yt-dlp_win_arm64.zip", 23269836, "90c1380673d50cf1e5d864328e04036c2199d08ea4205a165ddb386fa9364e1f"),
  "linux-x64": pinned("yt-dlp_linux.zip", 41508826, "37490532c844b62736f0625b355ef7af7f9006ffc7a7fcb51a4a0edd07294367"),
  "linux-arm64": pinned("yt-dlp_linux_aarch64.zip", 40894956, "e8d0d7891d24b558aa8d99bcd159b0bc9673c07c85c3fb3ba492df8ebae08d16"),
};

const runnable = (path: string) => access(path, constants.X_OK).then(() => true, () => false);

/** The most one file of a build unpacks to. */
const FILE_MOST_BYTES = 512 * 1024 * 1024;

/**
 * Unpack a build into `folder`, all of it or nothing, and say which file in it starts yt-dlp. A folder an engine that
 * was stopped left half unpacked has another name, so it is never run.
 */
async function unpack(zip: string, folder: string, signal?: AbortSignal): Promise<string> {
  const parent = dirname(folder);
  const making = await mkdtemp(join(parent, ".unpacking-"));
  const archive = await openZip(zip);
  try {
    const inside = (name: string) => {
      const path = normalize(name);
      if (/^(?:[\\/]|[A-Za-z]:|\.\.(?:[\\/]|$))/.test(path)) throw new Error("a file in it is outside its folder");
      return path;
    };
    const links: Array<[to: string, at: string]> = [];
    for (const name of archive.names) {
      signal?.throwIfAborted();
      const at = join(making, inside(name));
      if (name.endsWith("/")) { await mkdir(at, { recursive: true }); continue; }
      await mkdir(dirname(at), { recursive: true });
      const mode = archive.mode(name);
      if ((mode & 0o170000) === 0o120000) {
        const to = (await archive.read(name, 4096)).toString("utf8");
        if (/^(?:[\\/]|[A-Za-z]:)/.test(to)) throw new Error("a link in it points outside its folder");
        inside(join(dirname(name), to));
        links.push([to, at]);
      } else await pipeline(await archive.stream(name, FILE_MOST_BYTES), createWriteStream(at, { mode: mode & 0o111 || starts(name) ? 0o755 : 0o644 }), { signal });
    }
    for (const [to, at] of links) await symlink(to, at);
    const program = archive.names.filter(starts).sort((a, b) => a.length - b.length)[0];
    if (!program) throw new Error("it holds no yt-dlp");
    await writeFile(join(making, PROGRAM), inside(program));
    await rm(folder, { recursive: true, force: true });
    await renameWithRetry(making, folder, signal ?? new AbortController().signal);
    return join(folder, inside(program));
  } finally {
    await archive.close();
    await rm(making, { recursive: true, force: true }).catch(() => {});
  }
}

/** Names the file that starts yt-dlp. Written last, so a folder that has it was unpacked whole. */
const PROGRAM = ".program";
/** What the program says when it can't start for want of its own files. */
const DAMAGED = /\[PYI-\d+:ERROR\]|ModuleNotFoundError: |Failed to load Python/;
/** yt-dlp's own program, beside the folder of what it runs on. */
const starts = (name: string) => /^(?:\.\/)?(?:[^/]+\/)?yt-dlp[^/.]*(?:\.exe)?$/.test(name) && !name.includes("_internal/");

/** How long yt-dlp has to end after each signal before the next one. */
const NEXT_SIGNAL_MS = 1_000;

/**
 * Stop yt-dlp and what it started. One of the machine's own (`YT_DLP_PATH`) can be a single file, which is a launcher: it
 * unpacks the program, runs it, passes signals on to it and removes the unpacked files once it has ended. SIGKILL can't
 * be passed on, so by itself it leaves the program at work.
 * On the first SIGINT yt-dlp waits for its ffmpeg to finish, which lasts as long as a stalled connection does, and on
 * the second it ends it. Windows has no signals to pass on: there `taskkill /T /F` ends them all at once.
 */
export function stopDownloader(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  // Whatever outlives the launcher holds the output open, and the stopped call would wait for it.
  const letGo = () => { child.stdout?.destroy(); child.stderr?.destroy(); };
  // The system may have given its process id to another program by now.
  if (child.exitCode !== null || child.signalCode !== null) return letGo();
  child.once("exit", letGo);
  if (platform === "win32") {
    const killer = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    // Where taskkill can't end them, the launcher at least ends. One that has ended already is left alone.
    for (const done of ["error", "exit"]) killer.once(done, () => child.kill());
    return;
  }
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGINT", "SIGTERM", "SIGKILL"];
  let later: NodeJS.Timeout | undefined;
  const next = () => {
    child.kill(signals.shift());
    later = signals.length ? setTimeout(next, NEXT_SIGNAL_MS) : undefined;
  };
  child.once("exit", () => clearTimeout(later));
  next();
}

/** `limitMs`: how long one run may work. Fetching yt-dlp itself, tens of megabytes the first time, doesn't count. */
type DownloaderRunOptions = RunOptions & { limitMs?: number };

/** A run that was still at work when its time was up. A newer yt-dlp isn't looked for: the site is as likely the slow one. */
export class DownloaderTimeout extends Error {
  constructor(limitMs: number) { super(`it timed out after ${Math.round(limitMs / 1000)} s.`); }
}

/** One run of yt-dlp, with a temp folder of its own: one that is ended by force leaves its files there. */
async function start(bin: string, args: string[], { limitMs, ...opts }: DownloaderRunOptions): Promise<Buffer> {
  const temp = await mkdtemp(join(tmpdir(), "scarlet-yt-dlp-"));
  const limit = limitMs === undefined ? undefined : AbortSignal.timeout(limitMs);
  const signals = [opts.signal, limit].filter(signal => signal !== undefined);
  try {
    return await run(bin, args, { ...opts, signal: signals.length ? AbortSignal.any(signals) : undefined,
      env: { ...(opts.env ?? process.env), TMPDIR: temp, TEMP: temp, TMP: temp }, stop: stopDownloader });
  } catch (error) {
    if (limit?.aborted && !opts.signal?.aborted) throw new DownloaderTimeout(limitMs!);
    throw error;
  } finally {
    await removeTemporary(temp);
  }
}

interface Options {
  /** Where the copies are kept. */
  folder: string;
  /** The build to start on; none on a machine yt-dlp has no build for. */
  pinned: DownloaderBuild | undefined;
  /** A yt-dlp of the machine's own (`YT_DLP_PATH`): used as it is, and never replaced. */
  own?: string;
  log(message: string): void;
  /** The engine closing, which ends the fetch of a newer build. A stopped call only stops waiting for it. */
  shutdown?: AbortSignal;
  /** Where the newest release is described, and where its files may come from. The tests' own. */
  releases?: string;
  origin?: string;
  now?: () => number;
}

/** The program of a build that was unpacked here, or nothing where any of that is missing. */
async function unpacked(folder: string): Promise<string | undefined> {
  const program = await readFile(join(folder, PROGRAM), "utf8").catch(() => undefined);
  if (!program) return;
  const file = join(folder, program);
  return (await stat(file).catch(() => undefined))?.isFile() && await runnable(file) ? file : undefined;
}

/** Wait for work that other calls wait for too: one that is stopped leaves, and the work goes on. */
function whileWanted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const leave = () => reject(signal.reason);
    if (signal.aborted) return leave();
    signal.addEventListener("abort", leave, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
  });
}

export class VideoDownloader {
  private readonly copies = new Map<string, LocalWhisperModel>();
  private readonly unpacking = new Map<string, Promise<string>>();
  private newer?: Promise<DownloaderBuild | undefined>;
  private updating?: Promise<boolean>;
  private checked = -Infinity;

  constructor(private readonly options: Options) {}

  private get record() { return join(this.options.folder, "yt-dlp-newer.json"); }

  /** A build as the release page describes it, or nothing when any part of that is missing: a file with no checksum is never run. */
  private build(version: unknown, asset: { name?: unknown; size?: unknown; digest?: unknown; sha256?: unknown; browser_download_url?: unknown; url?: unknown }): DownloaderBuild | undefined {
    const from = this.options.pinned;
    const url = asset.browser_download_url ?? asset.url;
    const sha256 = typeof asset.digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(asset.digest)?.[1] : asset.sha256;
    if (!from || typeof version !== "string" || !/^\d{4}\.\d{2}\.\d{2}(\.\d+)?$/.test(version) || version <= from.version) return;
    if (typeof url !== "string" || !url.startsWith(this.options.origin ?? ORIGIN) || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return;
    if (typeof asset.size !== "number" || !Number.isSafeInteger(asset.size) || asset.size <= 0) return;
    return { version, asset: from.asset, name: fileName(version), url, size: asset.size, sha256 };
  }

  /** The build in use: the newest one an earlier failure fetched, else the pinned one. */
  private async current(): Promise<DownloaderBuild> {
    const from = this.options.pinned;
    if (!from) throw new HttpError(501, "no_downloader", "Scarlet has no video downloader for this kind of machine. Set YT_DLP_PATH to a yt-dlp on it.");
    this.newer ??= readFile(this.record, "utf8").then(saved => {
      const build = JSON.parse(saved) as DownloaderBuild;
      // Until 2026-12-21 it was the single file, which this engine doesn't run.
      return build.asset === from.asset ? this.build(build.version, build) : undefined;
    }).catch(() => undefined);
    return await this.newer ?? from;
  }

  /** The program of a build, fetched and unpacked first if this machine doesn't have it yet. */
  private async file(build: DownloaderBuild, signal: AbortSignal): Promise<string> {
    const folder = join(this.options.folder, build.name.replace(/\.zip$/, ""));
    const have = await unpacked(folder);
    if (have) return have;
    // Calls that begin together wait for one unpacking, which goes on for the others when one of them is stopped.
    let work = this.unpacking.get(build.name);
    if (!work) {
      let copy = this.copies.get(build.name);
      if (!copy) this.copies.set(build.name, copy = new LocalWhisperModel(this.options.folder, build, this.options.log));
      const zip = await copy.get(signal);
      work = this.unpacking.get(build.name);
      if (!work) {
        work = (async () => {
          const file = await unpacked(folder) ?? await unpack(zip, folder, this.options.shutdown);
          await this.clear(build);
          return file;
        })().finally(() => this.unpacking.delete(build.name));
        this.unpacking.set(build.name, work);
        work.catch(() => {});
      }
    }
    return whileWanted(work, signal);
  }

  /** Remove the archive that was unpacked and the builds before it, which are never run again. */
  private async clear(build: DownloaderBuild) {
    const keep = build.name.replace(/\.zip$/, "");
    for (const name of await readdir(this.options.folder).catch(() => [])) {
      const version = /^yt-dlp-(\d{4}\.\d{2}\.\d{2}(?:\.\d+)?)(?:\.zip|\.exe)?(?:\.part)?$/.exec(name)?.[1];
      if (version && name !== keep && version <= build.version) await rm(join(this.options.folder, name), { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Where yt-dlp is, fetched first if this machine doesn't have it yet. */
  async path(signal: AbortSignal): Promise<string> {
    if (this.options.own) return this.options.own;
    const build = await this.current();
    return this.file(build, signal).catch((error: Error) => {
      if (signal.aborted) throw error;
      throw new HttpError(502, "no_downloader", `Scarlet couldn't fetch its video downloader (${(error.cause as Error | undefined)?.message ?? error.message}). Try again once the machine is online.`);
    });
  }

  /**
   * Move to the newest release, if there is one newer than the build in use. True once it is fetched, checked and
   * in use. A release that can't be read, checked or downloaded leaves the build in use where it was.
   */
  update(signal: AbortSignal): Promise<boolean> {
    if (this.options.own || !this.options.pinned) return Promise.resolve(false);
    const now = (this.options.now ?? Date.now)();
    if (this.updating) return whileWanted(this.updating, signal);
    if (now - this.checked < CHECK_EVERY_MS) return Promise.resolve(false);
    this.checked = now;
    // Every later call needs the newer build too, and none of them looks for it again within the hour.
    const stop = this.options.shutdown ?? new AbortController().signal;
    const updating = (async () => {
      const using = await this.current();
      const res = await fetch(this.options.releases ?? RELEASES, { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.any([stop, AbortSignal.timeout(20_000)]) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const latest = await res.json() as { tag_name?: unknown; assets?: Array<Record<string, unknown>> };
      const found = latest.assets?.find(asset => asset.name === using.asset);
      const build = found && this.build(latest.tag_name, found);
      if (!build || build.version <= using.version) return false;
      this.options.log(`[tools] yt-dlp ${using.version} failed and ${build.version} is out: fetching it`);
      await this.file(build, stop);
      await mkdir(this.options.folder, { recursive: true });
      await writeFile(this.record, JSON.stringify(build));
      this.newer = Promise.resolve(build);
      this.options.log(`[tools] yt-dlp ${build.version} is in use`);
      return true;
    })().catch((error: Error) => {
      if (!stop.aborted) this.options.log(`[tools] yt-dlp: couldn't move to a newer release: ${error.message}`);
      return false;
    }).finally(() => { if (this.updating === updating) this.updating = undefined; });
    this.updating = updating;
    return whileWanted(updating, signal);
  }

  /** Run yt-dlp. A call that fails is run once more when a newer yt-dlp could be had, or another call just fetched one. */
  async run(args: string[], opts: DownloaderRunOptions = {}): Promise<Buffer> {
    const signal = opts.signal ?? new AbortController().signal;
    const bin = await this.path(signal);
    try {
      return await start(bin, args, opts);
    } catch (error) {
      if (signal.aborted || !(error instanceof FfmpegError) || this.options.own) throw error;
      // A file of its folder is gone or damaged: unpack it anew rather than look for a newer release.
      if (DAMAGED.test(error.stderr)) {
        await rm(dirname(bin), { recursive: true, force: true }).catch(() => {});
        return start(await this.path(signal), args, opts);
      }
      const updated = await this.update(signal) || await this.path(signal).then(now => now !== bin, () => false);
      if (!updated) throw error;
      return start(await this.path(signal), args, opts);
    }
  }
}
