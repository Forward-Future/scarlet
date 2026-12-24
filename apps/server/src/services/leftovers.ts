import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { engineIsAlive, processIsAlive, type Ctx } from "../context.js";
import { INCOMING_SEND_STALE_MS } from "../devices/incomingSends.js";

const DAY = 24 * 60 * 60 * 1000;

/** What Open backup keeps in the new project's folder until every file is there: the process id of its engine. */
export const OPENING = ".opening";

// Names written by the speech route, dictation, narration, cut review, recording analysis, and the two transcription providers.
function temporaryMedia(name: string) {
  return /^(?:recording|chunk|said|dict|trim|ending)_[a-z0-9]{12}\.wav$/.test(name) ||
    /^wcpp_[a-z0-9]{12}\.(?:wav|json)$/.test(name) || /^speech_[a-z0-9]{12}\.[^./\\]*$/.test(name) ||
    /^(?:recording-|read-back-|narration-)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.wav$/.test(name) ||
    /^review-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:jpg|pcm)$/.test(name) ||
    // A clip made for the model to watch.
    /^watch-[0-9a-f-]{36}\.mp4$/.test(name) ||
    // The frames a screen-text or face read was working through, and a picture whose text was being read.
    /^(?:screen-text|faces|frames-text|still-text)-[0-9a-f-]{36}\.rgb$/.test(name) || /^still-text-[0-9a-f-]{36}$/.test(name) ||
    // The sound a hole reread cut out, and a word alignment's answer written beside its audio.
    /^holes_[A-Za-z0-9_-]+\.wav$/.test(name) ||
    /\.wav\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.align\.json$/.test(name) ||
    // Temporary copies staged for style media/SFX or backdrops.
    /^(?:sfx|sgmedia|sg-backdrop)-[A-Za-z0-9_-]+/.test(name);
}

/**
 * Working files are removed by the job that made them. An engine that is killed never gets to, so the next start
 * removes what it left: temporary audio, and downloads, copies and encodes it hadn't finished. Only files untouched for
 * a day go, so nothing a job is still writing, here or in another engine on the same library, is taken from under it. An
 * editing day leaves thousands of previews and sections in a folder, so each is read once, off the engine's thread.
 *
 * A whole original or voice recording stays, also when the library has no record of it. The editor can have put an
 * older backup of the library back, and the file can be the only copy there is.
 */
export async function sweepLeftovers(ctx: Ctx, now = Date.now()): Promise<number> {
  let removed = 0;
  /** What a folder holds. One that is missing, or that is a link to somewhere else, holds nothing to remove. */
  const list = async (dir: string) => {
    try {
      return (await lstat(dir)).isDirectory() ? await readdir(dir, { withFileTypes: true }) : [];
    } catch {
      return [];
    }
  };
  /**
   * `folder`: a private directory left behind. `copied`: an original being copied in, which keeps its source's modified
   * time and so can look old the moment it lands. `at`: what ages are counted from. Returns what the folder held, for a
   * caller that looks further.
   */
  const sweep = async (dir: string, leftover: (name: string) => boolean,
    { folder, copied, at = now }: { folder?: (name: string) => boolean; copied?: (name: string) => boolean; at?: number } = {}) => {
    const entries = await list(dir);
    for (const entry of entries) {
      const directory = entry.isDirectory();
      const unused = () => directory ? !!folder?.(entry.name) : leftover(entry.name);
      if (!unused()) continue;
      const path = join(dir, entry.name);
      try {
        const info = await lstat(path);
        // A copy's age is from when it landed: its change time is set when it is written or given times, and nothing
        // sets it back.
        const touched = !directory && copied?.(entry.name) ? Math.max(info.mtimeMs, info.ctimeMs) : info.mtimeMs;
        // Ask again: a record that names it may have been saved while its age was read.
        if (!(directory ? info.isDirectory() : info.isFile()) || at - touched < DAY || !unused()) continue;
        await rm(path, { recursive: directory, force: true });
        removed++;
      } catch { /* Another engine removed it, or it can't be read. Leave it. */ }
    }
    return entries;
  };
  const sweepFolders = (dir: string, folder: (name: string) => boolean, at = now) => sweep(dir, () => false, { folder, at });
  // A crash can interrupt a graphic draw, watch-edit clip, preview remux, Learn study, kit or linked copy before its private
  // directory is removed.
  await sweep(ctx.paths.tmp, temporaryMedia, { folder: name => /^(?:graphic|preview-stream|watch-edit|folder-video|learn-(?:clip|audio|thumb)|kit)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name) ||
    /^linked-asset-\w{6}$/.test(name) });
  await sweepFolders(ctx.paths.styleGuidesLibrary, name => /^\.learn-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(name));
  await sweepFolders(ctx.paths.root, name => /^\.elevenlabs-sign-in-\w{6}$/.test(name));
  // What a web video was read or saved into (`webVideo.ts`), what yt-dlp unpacks for a run, the copy a picture is
  // located from, the keys a computer is known by while Scarlet Server is installed on it, and what a render works in,
  // which a stopped engine never gets to clear. They are in the system's temporary folder, beside what other engines
  // still use, so their age is by the real time whatever `now` is.
  await sweepFolders(tmpdir(), name => /^scarlet-(?:web-video|yt-dlp|picture|ssh|graph|concat|captions|sound|loudness|strips)-/.test(name), Date.now());
  // A model or downloaded tool whose download was cut off starts again under a new name.
  await sweep(join(ctx.paths.root, "models"), name => name.endsWith(".part"));
  await sweep(join(ctx.paths.root, "tools"), name => name.endsWith(".part"));
  // A CrisperWhisper setup that was stopped leaves its copy of the model. The next setup clears it, if there is one.
  await sweepFolders(join(ctx.paths.root, "models", "crisperwhisper"), name => name.startsWith(".setup-"));
  // A browser's folder and an engine's HDR and LUT tables are in the system's temporary folder, beside those of every other
  // Scarlet on this computer. One that still runs can need its own however old they are, so each has its process in its name.
  // An earlier version's don't, and go once the computer has started again since. Ages are by the real time, not `now`.
  const owned = /^scarlet-(?:chrome|cap-host|hdr|luts)-(\d+)-\w{6}$/, unnamed = /^scarlet-(?:chrome|cap-host|hdr|luts)-\w{6}$/;
  await sweepFolders(tmpdir(), name => { const owner = owned.exec(name); return !!owner && !processIsAlive(Number(owner[1])); }, Date.now());
  await sweepFolders(tmpdir(), name => unnamed.test(name), Date.now() - uptime() * 1000);
  // Staged resumable transfers from linked computers stay up to a week; untracked orphans go after a day.
  const deviceSendsDir = join(ctx.paths.root, "device-sends");
  const sends = await list(deviceSendsDir);
  if (sends.length) {
    let trackedSend: ((id: string) => unknown) | undefined;
    try {
      const stmt = ctx.db.prepare("SELECT 1 FROM linked_incoming_sends WHERE id = ?");
      trackedSend = (id: string) => stmt.get(id);
    } catch { /* Table not created yet (e.g. engine without linked devices initialized). */ }
    for (const { name } of sends) {
      const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.part$/i.exec(name);
      if (!match) continue;
      const file = join(deviceSendsDir, name);
      try {
        const info = await lstat(file);
        if (!info.isFile()) continue;
        const tracked = !!trackedSend?.(match[1]!);
        const maxAge = tracked ? INCOMING_SEND_STALE_MS : DAY;
        if (now - info.mtimeMs < maxAge) continue;
        await rm(file, { force: true });
        if (tracked) {
          try { ctx.db.prepare("DELETE FROM linked_incoming_sends WHERE id = ?").run(match[1]!); } catch { /* Non-fatal. */ }
        }
        removed++;
      } catch { /* Another engine removed it, or it can't be read. Leave it. */ }
    }
  }
  const library = join(ctx.paths.root, "projects"), projects = await list(library);
  if (!projects.length) return removed;
  const pendingPurge = ctx.db.prepare("SELECT 1 FROM storage_purges WHERE project_id = ?");
  const saved = ctx.db.prepare("SELECT 1 FROM projects WHERE id = ?");
  for (const project of projects) {
    if (ctx.shutdown.aborted) break;
    if (!project.isDirectory()) continue;
    const id = project.name;
    // An older engine may already have deleted the rows for a source still needed by a move or a link.
    // Leave the whole folder to finishPurges, which checks those dependencies before removing anything.
    if (pendingPurge.get(id)) continue;
    // A folder without a project can hold footage newer than the library's records. One a killed engine was still
    // copying a backup into holds nothing the backup doesn't.
    try {
      const folder = join(library, id), opening = join(folder, OPENING);
      const mark = await lstat(opening).catch(() => undefined);
      // Read before the last look at the project's record, which its engine may be saving right now.
      const engine = mark && !saved.get(id) ? Number(await readFile(opening, "utf8")) : undefined;
      if (mark && saved.get(id)) await rm(opening);
      else if (mark) {
        // A power cut can leave the mark empty or as zeros. Its engine went with the power.
        if (engine === undefined || now - mark.mtimeMs < DAY || (engine > 0 && engineIsAlive(ctx, engine))) continue;
        await rm(folder, { recursive: true, force: true });
        removed++;
        continue;
      }
    } catch { /* Another engine removed it, or it can't be read. Leave it. */ }
    await sweep(ctx.paths.media(id), name => {
      const drive = /^\.(?:drive|photos)-([a-f0-9-]{36})\.part$/i.exec(name);
      if (drive && ctx.db.prepare("SELECT 1 FROM connector_imports WHERE project_id = ? AND id = ?").get(id, drive[1])) return false;
      const url = /^\.url-([a-f0-9-]{36})\.part$/i.exec(name);
      if (url && ctx.db.prepare("SELECT 1 FROM url_imports WHERE project_id = ? AND id = ?").get(id, url[1])) return false;
      return /^\..+\.part$/.test(name);
      // A copied original keeps its own ending before the last. A download, `.med_<id>.part`, is as old as its last bytes.
    }, { copied: name => /^\.med_[A-Za-z0-9]+\.[a-z0-9.]+\.part$/.test(name) });
    const clearing = { folder: (name: string) => name.startsWith(".clearing-") };
    // A full source cache keeps its parts in a folder of its own.
    for (const cache of await sweep(ctx.paths.proxies(id), name => name.endsWith(".part.mp4") || name.endsWith(".part.mov")
      || /^color-[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.part$/.test(name), clearing)) {
      if (!cache.isDirectory()) continue;
      if (cache.name.startsWith("source-")) await sweep(join(ctx.paths.proxies(id), cache.name), name => name.endsWith(".part.mp4"));
      else if (cache.name.startsWith("parts-v1-")) await sweep(join(ctx.paths.proxies(id), cache.name), name => /\.(?:part\.mp4|sound\.m4a|ffconcat)$/.test(name));
    }
    // An export or a full preview cut off while its parts were joined: a whole video under a name nothing uses again.
    await sweep(ctx.paths.renders(id), name => name.endsWith(".assembly.mp4"), clearing);
    // A section, a mix, or a loudness measurement (`.part.json`) cut off while it was written.
    await sweep(ctx.paths.segments(id), name => /\.part\.(mp4|m4a|json)$/.test(name), clearing);
    await sweep(ctx.paths.waveforms(id), name =>
      name.endsWith(".part")
      || /^(?:speakers|loudness|sound-levels)-.*\.tmp$/.test(name)
      || /\.(?:screen-text|faces|picture-cuts|screen-motion|screen-moments)\.json\.[0-9a-f-]{36}\.tmp$/.test(name));
  }
  if (removed) ctx.log(`[storage] removed ${removed} leftover working ${removed === 1 ? "file" : "files"} from an earlier session`);
  return removed;
}
