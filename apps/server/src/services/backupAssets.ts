import { lstat, realpath } from "node:fs/promises";
import { basename, extname } from "node:path";
import { resolveFontFile, resolveLutFile, resolveWebFontFile, restoredTransitionNames, type CaptionFontWeight } from "@scarlet/render";
import type { Effect, Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { digest, relativeFile } from "../devices/files.js";
import type { Manifest, SnapshotFile } from "../devices/projectSnapshot.js";
import { conflict } from "../errors.js";
import { getTransitionPack } from "./transitions.js";
import { isInsideDir } from "./videoFolderScan.js";

type Face = { family: string; weight?: CaptionFontWeight };

// Include disabled effects and clips too. A later edit can re-enable them or return to a different branch.
function dependencies(timelines: Iterable<Timeline>) {
  const luts = new Set<string>(), packs = new Set<string>(), fonts = new Map<string, Face>();
  const collect = (effects: Effect[] = []) => {
    for (const { type, params } of effects) {
      if (type !== "lut") continue;
      const name = typeof params.file === "string" ? params.file : params.path;
      if (typeof name === "string" && name) luts.add(relativeFile(name));
    }
  };
  for (const timeline of timelines) {
    for (const track of timeline.tracks) {
      collect(track.effects);
      for (const clip of track.clips) {
        if (clip.kind === "media") {
          collect(clip.effects);
          if (clip.transitionIn?.type === "pack" && clip.transitionIn.packId) packs.add(clip.transitionIn.packId);
        } else if (clip.kind === "caption") {
          const family = clip.style?.fontFamily ?? track.captionStyle?.fontFamily ?? timeline.captionStyle?.fontFamily ?? "Inter";
          const weight = clip.style?.fontWeight ?? track.captionStyle?.fontWeight ?? timeline.captionStyle?.fontWeight;
          fonts.set(JSON.stringify([family, weight]), { family, weight });
        }
      }
    }
  }
  return { luts, packs, fonts };
}

const missingLut = () => conflict("missing_lut", "A color look used by a saved edit is missing. Restore its LUT file and try again.");
const missingPack = () => conflict("missing_pack", "A transition used by a saved edit is missing. Restore its transition pack and try again.");

// An untrusted backup must contain its own dependencies. Never resolve its references against this computer.
export function validateBackupAssets(timeline: Timeline, files: ReadonlyMap<string, number>) {
  const { luts, packs } = dependencies([timeline]);
  for (const name of luts) if (!files.has("media/" + name)) throw missingLut();
  for (const id of packs) if (!restoredTransitionNames(id).some(name => files.has("media/" + name))) throw missingPack();
}

// Place shared dependencies where the renderer already reads project files. No global style or pack is installed.
export async function addBackupAssets(ctx: Ctx, manifest: Manifest, files: SnapshotFile[]) {
  function* savedTimelines(): Iterable<Timeline> {
    for (const row of manifest.rows.timeline_versions ?? []) yield JSON.parse(String(row.json));
  }
  const { luts, packs, fonts } = dependencies(savedTimelines());
  const listed = new Map(files.map(f => [f.name.normalize("NFC"), f]));
  const copied = new Set(files.map(f => f.name));
  const add = async (name: string, file: string) => {
    if (copied.has(name)) return;
    const info = await lstat(file);
    if (!info.isFile()) throw conflict("missing_asset", "A file used by an edit has changed. Check the original and try again.");
    files.push({ name, file, size: info.size, stamp: info.mtimeMs });
    copied.add(name);
  };
  for (const name of luts) {
    if (copied.has("media/" + name)) continue;
    // A Mac can list the accents of the project's own copy apart from their letters. It goes by the name the edits have.
    const own = listed.get(("media/" + name).normalize("NFC"));
    if (own && !luts.has(own.name.slice("media/".length))) {
      own.name = "media/" + name;
      continue;
    }
    const file = resolveLutFile(name, ctx.paths.media(manifest.project), ctx.paths.lutRoots);
    if (!file) throw missingLut();
    await add("media/" + name, file);
  }
  for (const id of packs) {
    const names = restoredTransitionNames(id);
    if (names.some(name => copied.has("media/" + name))) continue;
    const hit = getTransitionPack(ctx, id);
    const name = hit && names.find(name => extname(name) === extname(hit.pack.path).toLowerCase());
    if (!hit || !name) throw missingPack();
    await add("media/" + name, hit.file);
  }
  if (!fonts.size) return;
  const library = await realpath(ctx.paths.styleGuidesLibrary);
  const options = { fontDirs: [library, ctx.paths.attachments(manifest.project)] };
  for (const { family, weight } of fonts.values()) {
    const web = resolveWebFontFile(family, options, weight);
    const native = resolveFontFile(family, options, false, weight);
    for (const file of [web, native?.exact && native.file]) {
      // Project attachments are already in the snapshot. OS fonts stay on their own computer.
      if (!file || !isInsideDir(library, file) || !/\.(?:woff2?|ttf|otf|ttc)$/i.test(file)) continue;
      await add("attachments/backup-font-" + digest(file).slice(0, 16) + "/" + basename(file), file);
    }
  }
}
