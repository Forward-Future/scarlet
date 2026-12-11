import { createHash } from "node:crypto";
import { AddMarkerOp, contentHash, emptyTimeline, sameContent, stableStringify, Id, WritableTimeline, type Author, type Marker, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import type { VersionRow } from "../repo/versions.js";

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

/**
 * One read-only review of a project's edit history. Several requests can refer to the same
 * saved version. Decode it once and release the whole map when this review is finished.
 */
export function reviewTimelines(ctx: Ctx, projectId: string, head?: Timeline) {
  const versions = new Map<string, Timeline | undefined>();
  if (head) versions.set(head.version, head);
  return (version: string) => {
    if (!versions.has(version)) versions.set(version, ctx.repos.versions.get(projectId, version)?.timeline);
    return versions.get(version);
  };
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
export function reviewTodosSince(ctx: Ctx, task: { id: string; projectId: string }, reviewed: string | undefined, head: string) {
  if (!reviewed) return;
  const added: (Marker & { changeId: string })[] = [];
  for (let version = head; version !== reviewed;) {
    const row = ctx.repos.versions.get(task.projectId, version);
    if (!row?.parent || !row.changeId) return;
    const change = ctx.repos.changes.get(row.changeId);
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
