import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, parse, relative, resolve } from "node:path";
import { restrictWindowsAccess } from "./privateStorage.js";

/**
 * Just before the desktop handshake, a previous engine or a scanner can still have a private
 * file open on Windows. Retry the synchronous setup step, never an already-open database or a
 * running server. A persistent denial must still prevent the engine from reporting ready.
 */
export function startupFileAccess<T>(stage: "library" | "token" | "session", run: () => T, log: (line: string) => void) {
  if (process.platform !== "win32") return run();
  for (let attempt = 0; ; attempt++) {
    try { return run(); } catch (error) {
      const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
      if (code !== "EACCES" && code !== "EPERM" && code !== "EBUSY") throw error;
      // A spawn error's syscall can include an executable's path. Only log known file operations.
      const operation = syscall && ["open", "mkdir", "scandir", "lstat", "stat", "realpath", "rename", "link", "unlink"].includes(syscall)
        ? syscall : "unknown";
      const delay = operation === "unknown" ? undefined : [50, 150, 350][attempt];
      log(`[lifecycle] startup-access stage=${stage} operation=${operation} code=${code} delayMs=${delay ?? 0}`);
      if (delay === undefined) throw error;
      // These calls run synchronously before the ready handshake. Wait at most 550 ms per step.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

const chooseLibrary = "Choose an empty directory or an existing Scarlet library for --data so its files can be made private.";

function canTightenLibraryPermissions(path: string) {
  const root = realpathSync(path);
  const shared = [parse(root).root, homedir(), tmpdir(), process.cwd()].some(dir => existsSync(dir) && realpathSync(dir) === root);
  if (shared) throw new Error(chooseLibrary);
  const entries = readdirSync(root);
  if (!entries.length) return true;
  // A restored database can be on its own. A copy saved among unrelated documents isn't a library.
  if (entries.some(name => !/^scarlet\.db(?:-wal|-shm)?$/.test(name)) &&
      !["tmp", "skills"].every(name => lstatSync(join(root, name), { throwIfNoEntry: false })?.isDirectory())) return false;
  const db = join(root, "scarlet.db");
  if (lstatSync(db, { throwIfNoEntry: false })?.isFile()) {
    const fd = openSync(db, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const header = Buffer.alloc(16);
      if (fstatSync(fd).isFile() && readSync(fd, header, 0, header.length, 0) === header.length &&
          header.equals(Buffer.from("SQLite format 3\0"))) return true;
    } finally { closeSync(fd); }
  }
  return false;
}

function ensureDirectory(path: string, root?: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory()) {
    const where = root ? relative(root, path) : basename(path);
    const kind = info.isSymbolicLink() ? "symbolic link" : info.isFile() ? "file" : "non-directory";
    throw new Error(`Expected a directory inside the Scarlet library (${where || "."} is a ${kind}).`);
  }
}

/** Project storage layout under the --data directory. */
export class Paths {
  readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }
  get db() {
    return join(this.root, "scarlet.db");
  }
  /** The local access token (plain text, owner-only permissions). */
  get accessToken() {
    return join(this.root, "access-token");
  }
  /** Encrypted YouTube OAuth tokens and optional custom client config (owner-only permissions). */
  get youtubeAuth() {
    return join(this.root, "youtube-auth.json");
  }
  /** Local symmetric key protecting `youtube-auth.json` at rest (owner-only permissions). */
  get youtubeKey() {
    return join(this.root, "youtube-auth.key");
  }
  /** The random id anonymous usage reports are sent under. See docs/telemetry.md. */
  get telemetryId() {
    return join(this.root, "telemetry-id");
  }
  /** An empty marker: this install has reported a finished export. See docs/telemetry.md. */
  get telemetryExported() {
    return join(this.root, "telemetry-exported");
  }
  /** Which project and request the sample became, once it was made (see services/sampleProject.ts). */
  get sampleProject() {
    return join(this.root, "sample-project.json");
  }
  /** Engine-owned list of linked external media files allowed for desktop hand-off export (owner-only permissions). */
  get linkedMediaAllowlist() {
    return join(this.root, "linked-media.json");
  }
  get skills() {
    return join(this.root, "skills");
  }
  /** Global imported custom video transition packs shared across all projects. */
  get transitions() {
    return join(this.root, "transitions");
  }
  /** LUTs the editor saved for every project (services/luts.ts). */
  get luts() {
    return join(this.root, "luts");
  }
  /** The library folders, besides a project's media, that a `lut` effect's file may be in. */
  get lutRoots(): string[] {
    return [this.styleGuidesLibrary, this.luts];
  }
  /** Reusable visual style guides: assets (fonts, logos, references) and rendered previews. */
  get styleGuidesLibrary() {
    return join(this.root, "style-guides");
  }
  styleGuideDir(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid style guide directory.");
    return join(this.styleGuidesLibrary, id);
  }
  styleGuideAssets(id: string) {
    return join(this.styleGuideDir(id), "assets");
  }
  styleGuideGraphics(id: string) {
    return join(this.styleGuideDir(id), "graphics");
  }
  styleGuidePreview(id: string) {
    return join(this.styleGuideDir(id), "preview");
  }
  styleGuideBackdrop(id: string) {
    return join(this.styleGuideDir(id), "backdrop");
  }
  /** Learn mode sessions: reference videos, key frames, graphic thumbs and draft style previews. */
  get learnLibrary() {
    return join(this.root, "learn");
  }
  learnDir(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid learn session directory.");
    return join(this.learnLibrary, id);
  }
  learnVideos(id: string) {
    return join(this.learnDir(id), "videos");
  }
  learnFrames(id: string) {
    return join(this.learnDir(id), "frames");
  }
  learnPreview(id: string) {
    return join(this.learnDir(id), "preview");
  }
  learnGraphics(id: string) {
    return join(this.learnDir(id), "graphics");
  }
  get tmp() {
    return join(this.root, "tmp");
  }
  project(id: string) {
    return join(this.root, "projects", id);
  }
  media(projectId: string) {
    return join(this.project(projectId), "media");
  }
  proxies(projectId: string) {
    return join(this.project(projectId), "proxies");
  }
  waveforms(projectId: string) {
    return join(this.project(projectId), "waveforms");
  }
  renders(projectId: string) {
    return join(this.project(projectId), "renders");
  }
  segments(projectId: string) {
    return join(this.project(projectId), "segments");
  }
  /** Files the editor attached to messages, one folder each: `attachments/<id>/<name>`. */
  attachments(projectId: string) {
    return join(this.project(projectId), "attachments");
  }
  /** The pages graphics were drawn from, one folder each with the files they link to. */
  /** Pages captured from the web for B-roll, kept to show where a picture came from. */
  sources(projectId: string) {
    return join(this.project(projectId), "sources");
  }
  graphics(projectId: string) {
    return join(this.project(projectId), "graphics");
  }
  /** Images generated by the image-generation helper for this project, one folder per job. */
  generatedImages(projectId: string) {
    return join(this.project(projectId), "generated-images");
  }
  /** The project's style guide file, when it is a file. */
  styleGuides(projectId: string) {
    return join(this.project(projectId), "style-guide");
  }
  /** Older projects can contain recordings saved with their notes. */
  notes(projectId: string) {
    return join(this.project(projectId), "notes");
  }
  ensureProject(projectId: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(projectId)) throw new Error("Invalid project directory.");
    for (const d of [
      join(this.root, "projects"),
      this.project(projectId),
      this.media(projectId),
      this.proxies(projectId),
      this.waveforms(projectId),
      this.renders(projectId),
      this.segments(projectId),
    ]) {
      ensureDirectory(d, this.root);
    }
  }
  ensureRoot() {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.root).isDirectory()) throw new Error("The library must be a directory, not a link.");
    if (process.platform === "win32") {
      restrictWindowsAccess(this.root, "Directory", canTightenLibraryPermissions(this.root) ? undefined : chooseLibrary);
    } else {
      // The directory protects existing projects and SQLite sidecars as well as future files.
      const fd = openSync(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        if (fstatSync(fd).mode & 0o077) {
          if (!canTightenLibraryPermissions(this.root)) throw new Error(chooseLibrary);
          fchmodSync(fd, 0o700);
        }
      } finally { closeSync(fd); }
    }
    ensureDirectory(this.tmp, this.root);
    ensureDirectory(this.skills, this.root);
    ensureDirectory(this.transitions, this.root);
    ensureDirectory(this.luts, this.root);
    ensureDirectory(this.styleGuidesLibrary, this.root);
    ensureDirectory(this.learnLibrary, this.root);
  }
}
