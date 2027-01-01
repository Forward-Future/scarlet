/**
 * Headless Chrome discovery and DevTools Protocol client over `--remote-debugging-pipe`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, rmSync, statSync } from "node:fs";
import { mkdir, mkdtemp, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, parse, posix } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";
import { fileInDirectoryAsync } from "./assetPath.js";
import { AbortError, logElapsed, logReason, logRender } from "./exec.js";
import { removeTemporary } from "./heldFile.js";
import { pictureStrips } from "./pictureStrips.js";

/** The browser's program name for the log, without its folder: "Google Chrome", "msedge". */
function chromeName(chrome: string): string {
  return parse(chrome.replace(/\\/g, "/")).name || "Chrome";
}

/**
 * Starts Chrome on Linux so that one of its pages that crashes is gone at once. The system may have a program that keeps
 * the memory of whatever crashes, and until that is done nobody hears of the crash. systemd's took over a minute for a page
 * in Chrome's sandbox (Ubuntu 26.04), and the graphic waited until its time was up. A limit of one byte skips it, and
 * Chrome's processes inherit that. Where the limit can't be set, Chrome starts as it would have.
 */
const WITHOUT_CORE = ["-c", 'prlimit --pid $$ --core=1 2>/dev/null; exec "$0" "$@"'];

/** How long Chrome has to start, and a page to load. */
const CHROME_START_MS = 30_000;
const PAGE_LOAD_MS = 30_000;
/** What a page waits for before it says it has loaded, as Chrome names it. A video that plays on is not among them. */
const PAGE_PARTS = new Set<unknown>(["Document", "Stylesheet", "Script", "Image", "Font"]);
/** Whether Chrome draws the page within two seconds. */
const DRAWS_AGAIN = "new Promise(done => { requestAnimationFrame(() => done(true)); setTimeout(done, 2000, false); })";

/** `work`, unless `ms` pass first (an error saying `message`) or `signal` aborts. Leaves no timer or listener behind. */
export async function within<T>(work: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      if (!signal) return;
      onAbort = () => reject(new AbortError());
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    })]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Where Chrome, Chromium, Edge or chrome-headless-shell is usually installed, in the order tried. */
export function chromeCandidates(platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === "darwin") {
    const apps = [
      "Google Chrome.app/Contents/MacOS/Google Chrome",
      "Chromium.app/Contents/MacOS/Chromium",
      "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    ];
    return [...apps.map(app => posix.join("/Applications", app)), ...apps.map(app => posix.join(env.HOME || homedir(), "Applications", app))];
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((d): d is string => !!d);
    const apps = ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe", "Chromium\\Application\\chrome.exe"];
    return roots.flatMap(root => apps.map(app => `${root}\\${app}`));
  }
  const dirs = (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":").filter(Boolean);
  const names = ["chrome-headless-shell", "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"];
  const home = env.HOME || homedir();
  const flatpakBins = ["/var/lib/flatpak/exports/bin", posix.join(home, ".local/share/flatpak/exports/bin")];
  const flatpakApps = ["com.google.Chrome", "org.chromium.Chromium", "com.microsoft.Edge"];
  return [
    ...names.flatMap(name => dirs.map(dir => posix.join(dir, name))),
    "/snap/bin/chromium",
    ...flatpakApps.flatMap(app => flatpakBins.map(dir => posix.join(dir, app))),
  ];
}

export class ChromeNotFound extends Error {
  constructor(readonly tried: string[]) {
    super(`No Chrome, Chromium or Edge was found to draw graphics. Tried SCARLET_CHROME and ${tried.join(", ")}. Install Google Chrome, or set SCARLET_CHROME to a Chrome or chrome-headless-shell executable. Do not retry graphic rendering in this run until a browser is installed.`);
    this.name = "ChromeNotFound";
  }
}

/** A page failed while it was drawn: its own mistake, for its writer to fix. `problems` is what went wrong on it before, such as a file it couldn't load. */
export class GraphicPageError extends Error {
  constructor(message: string, readonly problems: readonly string[]) {
    super(message);
    this.name = "GraphicPageError";
  }
}

/** The browser that draws graphics: an explicit path, then `SCARLET_CHROME` (the one Scarlet ships), then a standard install. */
export function findChrome(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const usable = (file: string) => { try { return statSync(file).isFile(); } catch { return false; } };
  for (const file of [explicit, env.SCARLET_CHROME]) {
    if (!file) continue;
    if (usable(file)) return file;
    throw new ChromeNotFound([file]);
  }
  const tried = chromeCandidates(process.platform, env);
  const found = tried.find(usable);
  if (!found) throw new ChromeNotFound(tried);
  return found;
}

/** Whether a browser to draw graphics with is installed here. */
export function hasChrome(): boolean {
  try { findChrome(); return true; } catch { return false; }
}

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
  sessionId?: string;
}

export interface GraphicPageOptions {
  /** The page to draw: an HTML file on disk. Relative links in it resolve beside it. */
  htmlFile: string;
  width: number;
  height: number;
  /** Explicit browser; otherwise `findChrome`. */
  chromePath?: string;
  signal?: AbortSignal;
  /** How long the page has to answer each thing it is asked (default 120 s). Past it the drawing fails and Chrome is closed. */
  answerMs?: number;
}

/** How long a page may take over each answer, and what is said of one that takes longer. `when` names the moment it was asked for. */
export interface AnswerLimit {
  ms: number;
  message: (when?: string) => string;
}

export interface CdpPage {
  targetId: string;
  sessionId: string;
  problems: string[];
  /** Without one, whoever asks keeps a limit of their own. */
  limit?: AnswerLimit;
  /** The files it draws that it has asked for and doesn't have yet: the address of each, by request. */
  loading?: Map<string, string>;
  /** Something it asked for was still loading when it was taken as it stood (`loadGraceMs`). */
  stillLoading?: true;
  dispose?: () => void;
}

/** How long a broken pipe waits for Chrome's exit to say why it broke. */
const PIPE_EXIT_GRACE_MS = 1_000;

/** One headless Chrome, its temporary profile, and the DevTools protocol over its pipe. */
export class Browser {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(m: CdpMessage) => void>();
  /** The pieces of a message still arriving. A 4K frame comes as hundreds of them, and they are joined once, at its end. */
  private parts: Buffer[] = [];
  private exited: Error | undefined;
  private rejectGone: (error: Error) => void = () => undefined;
  /** Rejects once Chrome has exited or been closed, with why. */
  readonly gone = new Promise<never>((_, reject) => { this.rejectGone = reject; });

  private constructor(private readonly child: ChildProcess, private readonly profile: string, private readonly stderr: string[]) {
    this.gone.catch(() => undefined);
    const out = child.stdio[4] as Readable;
    out.on("data", (chunk: Buffer) => this.read(chunk));
    out.on("error", error => this.pipeBroke(error));
    (child.stdio[3] as Writable).on("error", error => this.pipeBroke(error));
    child.on("exit", (code, sig) => {
      if (!this.closing) logRender(`[graphics] Chrome exited by itself (${sig ?? code}) while it was drawing`, "chrome-exit");
      this.fail(new Error(`Chrome exited (${sig ?? code}) while drawing the graphic${this.stderr.length ? `: ${this.stderr.join("").slice(-600)}` : ""}`));
    });
    child.on("error", error => this.fail(error));
  }

  /** Set once Scarlet starts closing it, so its exit is expected. */
  private closing = false;

  /** Start Chrome. One that doesn't answer in time, or a stop meanwhile, leaves no process or profile behind. */
  static async launch(chrome: string, signal?: AbortSignal, timeoutMs = CHROME_START_MS, extraArgs: readonly string[] = []): Promise<Browser> {
    signal?.throwIfAborted();
    const started = Date.now();
    // Snap-confined Chromium uses a private /tmp namespace; place its profile under XDG cache instead.
    const profileRoot = chrome.startsWith("/snap/")
      ? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "scarlet")
      : tmpdir();
    if (profileRoot !== tmpdir()) await mkdir(profileRoot, { recursive: true });
    // A killed engine leaves this behind. The name says whose it is, so that a later start can clear it (`leftovers.ts`).
    const profile = await mkdtemp(join(profileRoot, `scarlet-chrome-${process.pid}-`));
    const args = [
      "--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`,
      "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-default-apps",
      "--disable-background-networking", "--disable-component-update", "--disable-domain-reliability", "--metrics-recording-only",
      "--disable-breakpad", "--disable-crash-reporter", "--no-pings", "--disable-client-side-phishing-detection",
      "--safebrowsing-disable-auto-update", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--mute-audio", "--hide-scrollbars", "--force-color-profile=srgb", "--font-render-hinting=none",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      "--disable-features=Translate,MediaRouter,OptimizationHints,DialMediaRouteProvider",
      "--password-store=basic", "--use-mock-keychain",
      // Chrome puts off decoding a large picture marked decoding="async", and shows the page without it meanwhile.
      "--disable-checker-imaging",
      // Not --incognito, though it spares a disk 60 small files a time: on Windows a page then never gave its picture now
      // and then. 68 of 23,600 small graphics got stuck on GitHub's computers with it on 2026-12-19, and 0 of 5,500 without.
      ...extraArgs,
      "about:blank",
    ];
    let browser: Browser | undefined;
    try {
      const [program, ...given] = process.platform === "linux" ? ["/bin/sh", ...WITHOUT_CORE, chrome, ...args] : [chrome, ...args];
      const child = spawn(program!, given, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: true });
      const stderr: string[] = [];
      child.stderr?.on("data", (chunk: Buffer) => { stderr.push(chunk.toString("utf8")); if (stderr.length > 40) stderr.shift(); });
      browser = new Browser(child, profile, stderr);
      await within(browser.send("Browser.getVersion"), timeoutMs, `Chrome didn't start within ${Math.round(timeoutMs / 1000)} s.`, signal);
      const took = Date.now() - started;
      if (took >= 5_000) logRender(`[graphics] ${chromeName(chrome)} was slow to start: ${logElapsed(took)}`);
      return browser;
    } catch (error) {
      if (!signal?.aborted) logRender(() => `[graphics] ${chromeName(chrome)} didn't start after ${logElapsed(Date.now() - started)}: ${logReason(error)}`, "chrome-start");
      if (browser) await browser.close();
      else await removeTemporary(profile);
      throw error;
    }
  }

  private read(chunk: Buffer) {
    let from = 0;
    for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, from)) {
      this.parts.push(chunk.subarray(from, end));
      const message = JSON.parse((this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts)).toString("utf8")) as CdpMessage;
      this.parts = [];
      from = end + 1;
      if (message.id !== undefined) {
        const waiter = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) waiter?.reject(new Error(message.error.message));
        else waiter?.resolve(message.result ?? {});
      } else for (const listen of this.listeners) listen(message);
    }
    if (from < chunk.length) this.parts.push(chunk.subarray(from));
  }

  /**
   * The pipe to Chrome broke. That usually means Chrome is going, and its exit says why, with what it printed as it
   * went, where the pipe says only "read ECONNRESET" or "write EPIPE". Which of the two Node hears first varies: on
   * Linux CI the pipe often went first, and a crash read as a broken connection (2026-11-29). So the pipe's error
   * stands only if Chrome hasn't exited a moment later.
   */
  private pipeBroke(error: Error) {
    if (this.exited) return;
    const timer = setTimeout(() => this.fail(error), PIPE_EXIT_GRACE_MS);
    timer.unref?.();
    this.child.once("exit", () => clearTimeout(timer));
  }

  /** Give up on Chrome: everything it has been asked, and is asked from now on, fails with `error`. */
  fail(error: Error) {
    if (this.exited) return;
    this.exited = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    this.rejectGone(error);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.exited) return Promise.reject(this.exited);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      (this.child.stdio[3] as Writable).write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + "\0");
    });
  }

  on(listen: (m: CdpMessage) => void) {
    this.listeners.add(listen);
    return () => this.listeners.delete(listen);
  }

  isAlive(): boolean {
    return !this.exited && !this.closing && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Whether this process stays running for it. One that waits for work must not keep a finished process from ending. */
  hold(on: boolean): void {
    for (const handle of [this.child, ...this.child.stdio]) {
      if (handle === this.child || handle instanceof Socket) (handle as ChildProcess | Socket)[on ? "ref" : "unref"]();
    }
  }

  /** Synchronous best-effort cleanup for process exit hooks. */
  disposeSync(): void {
    this.closing = true;
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
    }
    this.fail(new Error("Chrome closed"));
    try { rmSync(this.profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  async close() {
    this.closing = true;
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const gone = new Promise(resolve => this.child.once("exit", resolve));
      this.child.kill("SIGKILL");
      await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 3000))]);
    }
    this.fail(new Error("Chrome closed"));
    await removeTemporary(this.profile);
  }
}

/** What Chrome calls the files that appear in the picture by themselves once they arrive. "Other" is an icon out of an SVG file. A clip goes on loading while it plays. */
const DRAWN_FILES = new Set<unknown>(["Image", "Font", "Stylesheet", "Document", "Other"]);

/**
 * Open `url` in a tab of its own. With a `limit`, a page that crashes or takes too long to answer fails its whole
 * browser, so it needs one to itself. With `followFiles`, `loading` holds the files it is still waiting for.
 */
export async function openPage(
  browser: Browser,
  url: string,
  size: { width: number; height: number; scale: number },
  signal?: AbortSignal,
  opts?: { beforeNavigateScript?: string; allowRequest?: (url: string) => boolean | Promise<boolean>; newWindow?: boolean; pauseAnimations?: boolean; colorScheme?: "light" | "dark"; limit?: AnswerLimit; followFiles?: boolean;
    /**
     * Take the page as it stands once its document is read and nothing more of it has come for this long, or after 30 s
     * in all. For a page from the web, where something it asks for may never finish: a graphic drawn before its own
     * files have loaded would be wrong, so without this it fails.
     */
    loadGraceMs?: number },
): Promise<CdpPage> {
  const { targetId } = await browser.send("Target.createTarget", {
    url: "about:blank",
    ...(opts?.newWindow && { newWindow: true }),
  }) as { targetId: string };
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
  const problems: string[] = [];
  const note = (line: string) => { if (problems.length < 10 && !problems.includes(line)) problems.push(line.slice(0, 300)); };
  const loading = opts?.followFiles ? new Map<string, string>() : undefined;
  // The load of the navigation started below, by its loader: the first page, about:blank, may still report its own.
  const loads = new Set<string>(), reads = new Set<string>();
  let loaderId: string | undefined;
  // A missing thumbnail or a blocked embed is not the HTTP status of the page itself.
  type DocumentResponse = { status: number; mimeType?: string };
  const documents = new Map<string, DocumentResponse>();
  let firstDocument: DocumentResponse | undefined;
  let loaded: () => void = () => undefined, read: () => void = () => undefined;
  // What the page itself is made of. A script that asks its server for news again and again would never be done.
  const parts = new Set<unknown>();
  let heardAt = 0;
  const load = new Promise<void>(resolve => { loaded = resolve; }), document = new Promise<void>(resolve => { read = resolve; });
  // A script it puts off holds DOMContentLoaded back until it comes. A page that shows something and is all here itself, by
  // its own request, which has its loader's id, is there to read without it.
  const shown = new Set<unknown>(), whole = new Set<unknown>();
  const readable = () => { if (shown.has(loaderId) && whole.has(loaderId)) read(); };
  const unlisten = browser.on(m => {
    if (m.sessionId !== sessionId) return;
    if (m.method === "Fetch.requestPaused" && opts?.allowRequest) {
      const requestId = m.params?.requestId as string | undefined;
      const reqUrl = (m.params?.request as { url?: string } | undefined)?.url ?? "";
      if (requestId) {
        void Promise.resolve(opts.allowRequest(reqUrl))
          .catch(() => false)
          .then(allowed => browser.send(
            allowed ? "Fetch.continueRequest" : "Fetch.failRequest",
            allowed ? { requestId } : { requestId, errorReason: "BlockedByClient" },
            sessionId,
          ))
          .catch(() => undefined);
      }
      return;
    }
    if (m.method === "Page.lifecycleEvent" && (m.params?.name === "load" || m.params?.name === "DOMContentLoaded") && typeof m.params.loaderId === "string") {
      const [seen, reached] = m.params.name === "load" ? [loads, loaded] : [reads, read];
      seen.add(m.params.loaderId);
      if (m.params.loaderId === loaderId) reached();
    }
    else if (m.method === "Page.lifecycleEvent" && m.params?.name === "firstContentfulPaint") {
      shown.add(m.params.loaderId);
      readable();
    }
    else if (m.method === "Network.responseReceived" || m.method === "Network.dataReceived") {
      if (opts?.loadGraceMs !== undefined && m.params?.type === "Document" && m.params.response) {
        const { status, mimeType } = m.params.response as DocumentResponse;
        firstDocument ??= { status, mimeType };
        if (typeof m.params.loaderId === "string") documents.set(m.params.loaderId, { status, mimeType });
      }
      if (PAGE_PARTS.has(m.params?.type)) parts.add(m.params?.requestId);
      if (parts.has(m.params?.requestId)) heardAt = performance.now();
    }
    else if (m.method === "Runtime.exceptionThrown") {
      const details = m.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
      note(`Script error: ${details?.exception?.description?.split("\n")[0] ?? details?.text ?? "unknown"}`);
    } else if (m.method === "Log.entryAdded") {
      const entry = m.params?.entry as { level?: string; text?: string; url?: string } | undefined;
      if (entry?.level === "error") note(`${entry.text ?? "Error"}${entry.url ? ` (${entry.url})` : ""}`);
    } else if (m.method === "Runtime.consoleAPICalled" && m.params?.type === "error") {
      const args = (m.params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
      note(`console.error: ${args.map(a => a.value ?? a.description ?? "").join(" ")}`);
    } else if (m.method === "Page.javascriptDialogOpening") {
      // The page stands still until somebody answers, and nobody is there to.
      note(`The page opened a message box, which was closed: ${m.params?.message}`);
      void browser.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => undefined);
    } else if (m.method === "Inspector.targetCrashed" && opts?.limit) {
      browser.fail(new GraphicPageError("The graphic's page crashed while it was drawn. Very large pictures or canvases can take more memory than Chrome has.", problems));
    } else if (m.method === "Network.requestWillBeSent" && DRAWN_FILES.has(m.params?.type)) {
      loading?.set(m.params?.requestId as string, (m.params?.request as { url: string }).url);
    } else if (m.method === "Network.loadingFinished" || m.method === "Network.loadingFailed") {
      loading?.delete(m.params?.requestId as string);
      if (m.method === "Network.loadingFinished") whole.add(m.params?.requestId);
      readable();
    }
  });
  try {
    await Promise.all([
      browser.send("Page.enable", {}, sessionId), browser.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId),
      browser.send("Runtime.enable", {}, sessionId), browser.send("Log.enable", {}, sessionId),
      browser.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: size.scale, mobile: false }, sessionId),
      browser.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } }, sessionId),
      ...(opts?.colorScheme ? [browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: opts.colorScheme }] }, sessionId)] : []),
      ...(opts?.pauseAnimations ? [browser.send("Animation.setPlaybackRate", { playbackRate: 0 }, sessionId)] : []),
      ...(opts?.allowRequest ? [browser.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId)] : []),
      ...(opts?.limit ? [browser.send("Inspector.enable", {}, sessionId)] : []),
      ...(loading || opts?.loadGraceMs !== undefined ? [browser.send("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, sessionId)] : []),
      ...(opts?.beforeNavigateScript ? [browser.send("Page.addScriptToEvaluateOnNewDocument", { source: opts.beforeNavigateScript }, sessionId)] : []),
    ]);
    signal?.throwIfAborted();
    const asked = performance.now();
    const navigated = await within(browser.send("Page.navigate", { url }, sessionId), PAGE_LOAD_MS,
      "The graphic's page didn't finish loading within 30 s.", signal) as { errorText?: string; loaderId?: string; isDownload?: boolean };
    // Downloads and no-content responses can abort navigation before Chrome supplies a loader id.
    const checkResponse = (reply?: DocumentResponse) => {
      if (reply && (reply.status >= 400 || reply.status === 204 || reply.status === 205)) {
        throw new Error(`The page returned HTTP ${reply.status}. Check the public address or try another source.`);
      }
    };
    const reply = documents.get(navigated.loaderId ?? "") ?? firstDocument;
    checkResponse(reply);
    const answer = reply?.mimeType;
    if (navigated.isDownload || (navigated.errorText === "net::ERR_ABORTED" && answer)) {
      const file = !answer ? "a file" : /pdf/i.test(answer) ? "a PDF" : `a file (${answer})`;
      throw new Error(`Chrome couldn't open the graphic's page: that address is ${file} to download, not a web page. Download it and turn the part you need into a picture, or open a page that shows it.`);
    }
    if (navigated.errorText) throw new Error(`Chrome couldn't open the graphic's page: ${navigated.errorText}`);
    loaderId = navigated.loaderId;
    if (!loaderId || loads.has(loaderId)) loaded();
    if (loaderId && reads.has(loaderId)) read();
    readable();
    // Chrome exiting or a stop ends the wait at once, with its own reason.
    const wait = <T>(work: Promise<T>, ms = PAGE_LOAD_MS) => within(Promise.race([work, browser.gone]), ms, "The graphic's page didn't finish loading within 30 s.", signal);
    const graceMs = opts?.loadGraceMs;
    let stillLoading = false;
    if (graceMs === undefined) await wait(load);
    else {
      await wait(Promise.race([load, document]));
      let look: ReturnType<typeof setInterval> | undefined;
      const readAt = heardAt = performance.now(), last = Math.max(asked + PAGE_LOAD_MS, readAt + graceMs);
      const quiet = new Promise<boolean>(resolve => {
        look = setInterval(() => { if (performance.now() >= Math.min(heardAt + graceMs, last)) resolve(true); }, Math.min(100, graceMs));
      });
      try { stillLoading = await wait(Promise.race([load.then(() => false), quiet]), PAGE_LOAD_MS + 2 * graceMs); }
      finally { clearInterval(look); }
    }
    checkResponse(documents.get(loaderId ?? ""));
    const page: CdpPage = { targetId, sessionId, problems, limit: opts?.limit, loading, ...(stillLoading && { stillLoading }), dispose: () => { unlisten(); } };
    // While a stylesheet in its head is on its way, Chrome draws nothing of a page, so then loading is given up on. Only
    // then: a page that hears its requests have failed may say so in place of what it shows, and lose a late picture.
    if (stillLoading && !await within(evaluate<boolean>(browser, page, DRAWS_AGAIN), 10_000, "", signal).catch(() => { signal?.throwIfAborted(); return true; })) {
      await browser.send("Page.stopLoading", {}, sessionId).catch(() => undefined);
    }
    return page;
  } catch (error) {
    unlisten();
    // The caller never hears of this tab. Chrome's answer isn't waited for: it may have stopped giving any.
    void browser.send("Target.closeTarget", { targetId }).catch(() => undefined);
    throw error;
  }
}

/** Dispose listeners and close a page target so probe tabs don't linger beside render workers. */
export async function closePage(browser: Browser, page: CdpPage): Promise<void> {
  page.dispose?.();
  await browser.send("Target.closeTarget", { targetId: page.targetId }).catch(() => undefined);
}

/** The page's own script failed. */
export class PageError extends GraphicPageError {}

/** The page never answered, so nothing more can be drawn from it. */
export class PageStuck extends GraphicPageError {}

/**
 * Ask the page something, for as long as its limit allows. One that takes longer never answers, whatever it is asked
 * next, so it is given up on. `when` names the moment for that error.
 */
export async function ask(browser: Browser, page: CdpPage, method: string, params: Record<string, unknown> = {}, when?: string): Promise<Record<string, unknown>> {
  const { limit } = page;
  const timer = limit && setTimeout(() => browser.fail(new PageStuck(limit.message(when), page.problems)), limit.ms);
  try {
    return await browser.send(method, params, page.sessionId);
  } catch (error) {
    // A page that crashes while its picture is taken only fails to give one. Asked anything more, it says it crashed.
    if (limit) await browser.send("Runtime.evaluate", { expression: "0" }, page.sessionId);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Wait up to `ms` for every file the page is loading. False when that wasn't enough. */
export async function filesArrive(browser: Browser, page: CdpPage, ms: number): Promise<boolean> {
  const { loading } = page;
  if (!loading?.size) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unlisten: (() => void) | undefined;
  try {
    return await Promise.race([browser.gone, new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), ms);
      // The page's own listener came first, so a file that has arrived is already off its list.
      unlisten = browser.on(() => { if (!loading.size) resolve(true); });
    })]);
  } finally {
    clearTimeout(timer);
    unlisten?.();
  }
}

/** What `expression` gives in the page. `when` names the moment for the error when the page never answers. */
export async function evaluate<T>(browser: Browser, page: CdpPage, expression: string, when?: string): Promise<T> {
  const result = await ask(browser, page, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, when) as {
    result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (result.exceptionDetails) {
    throw new PageError(`The graphic's page failed: ${result.exceptionDetails.exception?.description?.split("\n")[0] ?? result.exceptionDetails.text}`, page.problems);
  }
  return result.result?.value as T;
}

/** Run `work` in a fresh headless Chrome that the signal closes. It's checked once more after `work` returns, an
 * abort turns any failure into an AbortError, and the browser always closes. */
export async function inBrowser<T>(
  opts: { chromePath?: string; signal?: AbortSignal; extraArgs?: readonly string[] },
  work: (browser: Browser) => Promise<T>,
): Promise<T> {
  const browser = await Browser.launch(findChrome(opts.chromePath), opts.signal, CHROME_START_MS, opts.extraArgs);
  const abort = () => void browser.close();
  opts.signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await work(browser);
    opts.signal?.throwIfAborted();
    return result;
  } catch (error) {
    if (opts.signal?.aborted) throw new AbortError();
    throw error;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    await browser.close();
  }
}

const ASSET_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/**
 * Ephemeral loopback HTTP server that exposes ONLY files inside `rootDir` (verified with `fileInDirectoryAsync`)
 * and refuses proxy/CONNECT requests to any other origin or port, isolating untrusted graphic HTML from both
 * the local filesystem and every other loopback/network service. Every address starts with a name only this render
 * knows, so another account on this computer can't read the files while they are served.
 */
async function startGraphicAssetServer(rootDir: string, ffmpegPath?: string): Promise<{ origin: string; urlFor: (fileName: string) => string; close: () => Promise<void> }> {
  const sockets = new Set<Duplex>();
  const stopStrips = new AbortController();
  /** Large pictures in strips (pictureStrips.ts), each made once for every browser drawing the page. */
  const strips = new Map<string, Promise<Buffer | undefined>>();
  const inStrips = (file: string) => {
    const made = strips.get(file) ?? pictureStrips(file, { ffmpegPath, signal: stopStrips.signal }).catch(error => {
      // The picture itself still draws, only slower.
      if (!stopStrips.signal.aborted) logRender(() => `[graphics] a large picture was not cut into strips: ${logReason(error)}`);
      return undefined;
    });
    strips.set(file, made);
    return made;
  };
  const folder = `/${randomBytes(16).toString("hex")}/`;
  let ownOrigin = "";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { connection: "close" });
        res.end();
        return;
      }
      const rawUrl = req.url ?? "/";
      let pathname: string;
      if (rawUrl.startsWith("/")) {
        try { pathname = new URL(rawUrl, ownOrigin).pathname; }
        catch { res.writeHead(400); res.end(); return; }
      } else {
        let parsed: URL;
        try { parsed = new URL(rawUrl); } catch { res.writeHead(400); res.end(); return; }
        if (parsed.origin !== ownOrigin) {
          res.writeHead(403, { connection: "close" });
          res.end("Forbidden");
          return;
        }
        pathname = parsed.pathname;
      }
      if (pathname === "/favicon.ico") { res.writeHead(204, { "cache-control": "no-store" }); res.end(); return; }
      let rel: string;
      try { rel = pathname.startsWith(folder) ? decodeURIComponent(pathname.slice(folder.length)) : ""; }
      catch { res.writeHead(400); res.end(); return; }
      if (!rel || rel.includes("\0") || rel.includes("\\")) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const file = await fileInDirectoryAsync(rootDir, rel);
      if (!file) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const contentType = ASSET_MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
      // Only where the page shows it as a picture: a script that fetches the file reads the file.
      const striped = contentType === "image/png" && req.headers["sec-fetch-dest"] === "image" ? await inStrips(file) : undefined;
      if (striped) {
        res.writeHead(200, { "content-type": "image/svg+xml", "content-length": String(striped.length), "cache-control": "no-store" });
        res.end(req.method === "HEAD" ? undefined : striped);
        return;
      }
      const headers = { "content-type": contentType, "accept-ranges": "bytes", "cache-control": "no-store" };
      // Chrome can only move through a clip whose parts it can ask for.
      const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "") ?? [];
      const part = Boolean(from || to);
      const start = from ? Number(from) : to ? Math.max(0, info.size - Number(to)) : 0;
      const end = from && to ? Math.min(info.size - 1, Number(to)) : info.size - 1;
      if (part && start > end) {
        res.writeHead(416, { ...headers, "content-range": `bytes */${info.size}` });
        res.end();
        return;
      }
      res.writeHead(part ? 206 : 200, { ...headers, "content-length": String(end - start + 1), ...(part && { "content-range": `bytes ${start}-${end}/${info.size}` }) });
      if (req.method === "HEAD" || !info.size) { res.end(); return; }
      const stream = createReadStream(file, { start, end });
      stream.on("error", () => res.destroy());
      res.once("close", () => stream.destroy());
      stream.pipe(res);
    })();
  });
  server.headersTimeout = 10_000;
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("clientError", (_err, socket) => {
    if (!socket.destroyed) socket.destroy();
  });
  server.on("connect", (_req, socket: Duplex) => {
    socket.on("error", () => undefined);
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  ownOrigin = `http://127.0.0.1:${port}`;
  return {
    origin: ownOrigin,
    urlFor: (fileName: string) => ownOrigin + folder + encodeURIComponent(fileName),
    close: async () => {
      stopStrips.abort();
      for (const s of sockets) s.destroy();
      await Promise.all(strips.values());
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

/**
 * Serves the graphic's folder over one ephemeral loopback asset server and lets the caller open one or more
 * isolated single-tab headless Chrome instances against it, closing every browser and the server on exit or abort.
 * `browsers` start together, for the caller to open as it needs them.
 */
export async function withGraphicBrowsers<T>(
  opts: GraphicPageOptions & { extraArgs?: readonly string[]; ffmpegPath?: string; browsers?: number },
  run: (browser: Browser, url: string, openBrowser: () => Promise<Browser>) => Promise<T>,
): Promise<T> {
  if (!existsSync(opts.htmlFile)) throw new Error(`No graphic page at ${opts.htmlFile}`);
  const server = await startGraphicAssetServer(dirname(opts.htmlFile), opts.ffmpegPath);
  const chrome = findChrome(opts.chromePath);
  const extraArgs = [`--proxy-server=${server.origin}`, "--proxy-bypass-list=<-loopback>", ...(opts.extraArgs ?? [])];
  const browsers: Array<Promise<Browser>> = [];
  // One can still be starting when the others have drawn everything, or failed.
  const over = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, over.signal]) : over.signal;
  const close = () => Promise.all(browsers.map(b => b.then(b => b.close(), () => undefined)));
  const abort = () => void close();
  opts.signal?.addEventListener("abort", abort, { once: true });
  const start = () => {
    signal.throwIfAborted();
    const browser = Browser.launch(chrome, signal, CHROME_START_MS, extraArgs);
    // Whoever opens it hears why it didn't start.
    browser.catch(() => undefined);
    browsers.push(browser);
  };
  let opened = 0;
  const openBrowser = async (): Promise<Browser> => {
    if (opened === browsers.length) start();
    const browser = await browsers[opened++]!;
    signal.throwIfAborted();
    return browser;
  };
  try {
    for (let i = 0; i < (opts.browsers ?? 1); i++) start();
    const first = await openBrowser();
    const result = await run(first, server.urlFor(basename(opts.htmlFile)), openBrowser);
    opts.signal?.throwIfAborted();
    return result;
  } catch (error) {
    if (opts.signal?.aborted) throw new AbortError();
    throw error;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
    over.abort();
    await close();
    await server.close();
  }
}
