import { createHash } from "node:crypto";
import { clipMutations, type ClipMutations, type ReviewVersionReader } from "@scarlet/shared";
import { AddMarkerOp, contentHash, emptyTimeline, sameContent, stableStringify, Id, WritableTimeline, type Author, type Change, type Marker, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { sharedVersions, type VersionRow } from "../repo/versions.js";

/** Version id: first 16 hex of sha256 of the stable JSON of the timeline content. */
function versionIdFor(tl: Timeline): string {
  const { version, parent, createdAt, ...content } = tl;
  return createHash("sha256").update(stableStringify(content)).digest("hex").slice(0, 16);
}

type VersionMeta = { parent: string | null; author?: Author; changeId?: string | null; description?: string };

/**
 * Store a timeline as an immutable version. Same content → same id; an
 * existing version is returned untouched (first writer wins on parent).
 */
export function storeVersion(ctx: Ctx, projectId: string, input: Timeline, meta: VersionMeta): Timeline {
  return storeValidatedVersion(ctx, WritableTimeline.parse({ ...input, projectId }), meta).timeline;
}

/** The proposal path has already applied WritableTimeline validation. Hash its result once. */
export function storeValidatedVersion(ctx: Ctx, normalized: Timeline, meta: VersionMeta, differentFrom?: Timeline): VersionRow {
  const { projectId } = normalized;
  if (differentFrom && normalized.name === differentFrom.name && normalized.markers.length === differentFrom.markers.length &&
      sameContent(normalized, differentFrom))
    throw badRequest("no_change", "the proposed timeline is identical to fromVersion");
  const content = versionIdFor(normalized);
  // Identical footage can be reached by different edits on different branches.
  const version = meta.changeId
    ? contentHash({ content, parent: meta.parent, changeId: meta.changeId }).slice(0, 16)
    : content;
  const existing = ctx.repos.versions.get(projectId, version);
  if (existing) return existing;
  const tl = { ...normalized, version, parent: Id.nullable().parse(meta.parent), createdAt: now() };
  return ctx.repos.versions.insert({
    version,
    projectId,
    parent: meta.parent,
    timeline: tl,
    author: meta.author,
    changeId: meta.changeId ?? null,
    description: meta.description,
    createdAt: tl.createdAt!,
  }, true);
}

// Every earlier overlay or zoom follows the same splits through later cuts. Keep just the
// resulting clip IDs for this reader, even when the corresponding timelines have been evicted.
// Stop admitting entries after 32K IDs (charging each entry for its maps and sets too).
function reviewClipMutations(): typeof clipMutations {
  const known = new WeakMap<Change, ClipMutations | undefined>();
  let remaining = 32_768;
  return (change, read) => {
    if (known.has(change)) return known.get(change);
    if (!read || !remaining) return clipMutations(change, read);
    let complete = true;
    const result = clipMutations(change, version => {
      const timeline = read(version);
      if (!timeline) complete = false;
      return timeline;
    });
    // A missing version can hide a generated child. Retry it on the next request for this change.
    if (!complete) return result;
    let cost = 8;
    if (result) {
      cost += result.removed.size + result.replacedMedia.size * 2 + result.disabled.size + result.enabled.size + result.removedTracks.size;
      for (const children of result.splits.values()) cost += 1 + children.length;
    }
    if (cost <= remaining) {
      remaining -= cost;
      known.set(change, result);
    }
    return result;
  };
}

/**
 * Reads a project's versions for its history: `head` as it was given, any other as every reader shares it
 * (`sharedVersions`). Give the head as `sharedTimeline` for what earlier readers worked out about it.
 */
export function reviewTimelines(ctx: Ctx, projectId: string, head?: Timeline): ReviewVersionReader {
  const saved = sharedVersions(ctx.repos.versions, projectId);
  const read = (version: string) => head && head.version === version ? head : saved(version);
  return Object.assign(read, { clipMutations: reviewClipMutations() });
}

/** `timeline` as every reader of its project's history shares it, or itself when it is too large to share. */
export function sharedTimeline(ctx: Ctx, timeline: Timeline): Timeline {
  return sharedVersions(ctx.repos.versions, timeline.projectId)(timeline.version) ?? timeline;
}

/** Resolve "head" / a version id / undefined to a timeline. No head → emptyTimeline. */
export function resolveTimeline(ctx: Ctx, project: Pick<Project, "id" | "head">, version?: string | null): Timeline {
  const v = !version || version === "head" ? project.head : version;
  if (!v) {
    if (version && version !== "head") throw notFound(`version ${version}`);
    return emptyTimeline(project.id);
  }
  const row = ctx.repos.versions.get(project.id, v);
  if (!row) throw notFound(`version ${v}`);
  return row.timeline;
}

/**
 * The two checks on a finished request run together. Each can add To dos to the request while
 * the other is reading it. Only accept a chain of those additions, with all earlier content intact.
 * Undefined means the caller needs a fresh check.
 */
export function reviewTodosSince(ctx: Ctx, task: { id: string; projectId: string }, reviewed: string | undefined, head: string, repairs: ReadonlySet<string> = new Set()) {
  if (!reviewed) return;
  const added: (Marker & { changeId: string })[] = [];
  for (let version = head; version !== reviewed;) {
    const row = ctx.repos.versions.get(task.projectId, version);
    if (!row?.parent || !row.changeId) return;
    const change = ctx.repos.changes.get(row.changeId);
    if (change?.taskId && repairs.has(change.taskId)) {
      version = row.parent;
      continue;
    }
    if (!change?.autoApplied || change.state !== "approved" || change.author.type !== "agent" ||
        change.taskId !== task.id || change.projectId !== task.projectId ||
        change.fromVersion !== row.parent || change.toVersion !== version || !change.ops?.length) return;
    const ops = AddMarkerOp.array().safeParse(change.ops);
    if (!ops.success || ops.data.some(({ marker }) => marker.kind !== "todo" || marker.resolved)) return;
    const parent = ctx.repos.versions.get(task.projectId, row.parent)?.timeline;
    if (!parent || row.timeline.name !== parent.name) return;
    const todos = ops.data.map(op => op.marker);
    const markers = [...parent.markers, ...todos].sort((a, b) => a.time - b.time);
    if (!sameContent(row.timeline, { ...parent, markers })) return;
    added.push(...todos.map(m => ({ ...m, changeId: change.id })));
    version = row.parent;
  }
  return added;
}

/** A note, branch switch or proposal needs the current version id even on a new project. */
export function ensureProjectHead(ctx: Ctx, projectId: string): Omit<Project, "media"> & { head: string } {
  const project = ctx.repos.projects.header(projectId);
  if (!project) throw notFound("project");
  if (project.head && ctx.repos.versions.exists(projectId, project.head)) return { ...project, head: project.head };

  const empty = storeVersion(ctx, projectId, emptyTimeline(projectId), {
    parent: null,
    author: { type: "scarlet", name: "Scarlet" },
    description: "Empty timeline",
  });
  ctx.repos.projects.initializeHead(projectId, project.head, empty.version);
  const current = ctx.repos.projects.header(projectId);
  if (!current?.head || !ctx.repos.versions.exists(projectId, current.head)) throw notFound("project head");
  return { ...current, head: current.head };
}

export function ensureHead(ctx: Ctx, projectId: string): { project: Project; head: string; timeline: Timeline } {
  const header = ensureProjectHead(ctx, projectId);
  const project = ctx.repos.projects.withMedia(header);
  return { project, head: header.head, timeline: resolveTimeline(ctx, header) };
}
