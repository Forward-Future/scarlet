// Keep access to a real library read-only and brief. Both benchmarks render from this one saved version.
import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MediaAsset, ProjectSettings, Timeline, clipEnd, timelineDuration } from "@scarlet/timeline";

export function integer(value, max = 1000) {
  const n = Number(value);
  assert(Number.isInteger(n) && n >= 0 && n <= max, "Invalid benchmark count or size");
  return n;
}

export async function readFixture(args) {
  const support = process.platform === "darwin" ? join(homedir(), "Library", "Application Support")
    : process.platform === "win32" ? process.env.APPDATA : process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  const data = await realpath(args.data ?? join(support, "com.forwardfuture.scarlet", "data"));

  // Read a consistent snapshot in a short transaction, releasing it before any media work.
  function snapshot() {
    const db = new DatabaseSync(join(data, "scarlet.db"), { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON; BEGIN");
      const row = db.prepare("SELECT id, settings, head FROM projects WHERE deleted_at IS NULL AND head IS NOT NULL " +
        "AND (? IS NULL OR id=?) ORDER BY updated_at DESC, id LIMIT 1").get(args.project ?? null, args.project ?? null);
      assert(row, "No matching active project");
      const head = db.prepare("SELECT json FROM timeline_versions WHERE project_id=? AND version=?")
        .get(row.id, args.version ?? row.head);
      assert(head, "Missing timeline version");
      const media = db.prepare("SELECT json FROM media WHERE project_id=? ORDER BY id").all(row.id)
        .map(r => MediaAsset.parse(JSON.parse(r.json)));
      return { project: { id: row.id, settings: ProjectSettings.parse(JSON.parse(row.settings)), media },
        timeline: Timeline.parse(JSON.parse(head.json)), mediaRoot: join(data, "projects", row.id, "media") };
    } finally { db.close(); }
  }
  const { project, timeline, mediaRoot } = snapshot();
  const { width, height, fps } = project.settings;
  const longest = Math.max(width, height);
  const total = Math.ceil(timelineDuration(timeline) * fps - 1e-6);
  assert(total > 0, "Empty timeline");
  const tracks = timeline.tracks.filter(t => t.kind === "video" && !t.hidden);
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const layers = tracks.flatMap(t => t.clips.filter(c => c.enabled !== false && c.kind === "media")
    .map(c => ({ from: Math.ceil(c.timelineIn * fps - 1e-6), to: Math.ceil(clipEnd(c) * fps - 1e-6), asset: media.get(c.mediaId) })));
  const graphics = layers.filter(c => c.asset?.hasAlpha && c.to > c.from);
  const main = tracks.find(t => t.clips.some(c => c.enabled !== false && c.kind === "media"));
  const cuts = [...new Set((main?.clips ?? []).filter(c => c.enabled !== false && c.kind === "media")
    .map(c => Math.ceil(c.timelineIn * fps - 1e-6)).filter(n => n > 0 && n < total))];
  return { data, project, timeline, mediaRoot, width, height, fps, longest, total, tracks, layers, graphics, cuts };
}

export async function privateOutput(data, filename) {
  const out = filename ? resolve(filename) : join(await mkdtemp(join(tmpdir(), "scarlet-frame-results-")), "private.json");
  const rel = relative(data, await realpath(dirname(out)));
  assert(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel), "Keep benchmark output outside the library");
  return out;
}

export function stats(values) {
  if (!values.length) return null;
  const sorted = values.map(v => v === "inf" ? Infinity : v).sort((a, b) => a - b);
  const at = q => {
    const n = sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)];
    return n === Infinity ? "inf" : n;
  };
  return { min: at(0), p5: at(0.05), median: at(0.5), p95: at(0.95) };
}

export function qualityStats(samples, key) {
  return Object.fromEntries(["all", "y", "u", "v"].map((k, i) => [k, stats(samples.map(f => f[key][i]))]));
}
