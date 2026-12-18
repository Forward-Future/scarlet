/** Gather a finished task's artifacts from the engine (read-only) and score them. */
import { publishedGradingInputs } from "./gradingEvidence.ts";
import { readJson } from "./paths.ts";
import { createHash } from "node:crypto";
import { removedJoins, type Change, type MediaAsset, type Timeline } from "../../packages/timeline/src/index.ts";
import { NAMED_SLACK, REVISED_CHECK, savedEdits } from "../../packages/shared/src/threadEdits.ts";
import type { Thread } from "../../packages/shared/src/threads.ts";
import type { LoadedCase } from "./case.ts";
import { reviewDecisions, reviewExport } from "./decisions.ts";
import type { Engine, ReviewChangeExport, TaskRecord } from "./engine.ts";
import { mediaEvidence, type StoredEvidence } from "./evidence.ts";
import { loadMoments } from "./moments.ts";
import { DEFAULT_EDGE_OPTIONS, submittedPlans, toolName, type EdgeOptions, type EventLike, type MediaEvidence, type SubmittedPlan } from "./metrics.ts";
import { scoreRun, type Doubt, type Score } from "./score.ts";
import { subtract, total, type Range } from "./intervals.ts";
import { audibleMediaIds, keptSource, type MediaInfo } from "./timeline.ts";

export interface Artifacts {
  task: TaskRecord;
  events: EventLike[];
  projectId: string;
  fps: number;
  media: MediaInfo[];
  changes: Change[];
  applied?: Change;
  /** Every applied part in order; the first is `applied`. */
  parts?: Change[];
  /** Where somebody else's edit landed between two of its changes: the version the pass had left, and the one it went on from. */
  between?: Array<[left: string, found: string]>;
  review?: Change;
  plan?: SubmittedPlan;
  /** Every part's plan, the first being `plan`. */
  plans?: SubmittedPlan[];
  reviewExport?: ReviewChangeExport;
  /** Reviews the task staged on other versions that still wait for the editor. */
  waiting?: ReviewChangeExport[];
  /** The edits the task asked the editor to check. */
  doubts?: Doubt[];
  reviewSource: "engine" | "local" | "none";
  versions: { source: string; applied: string; proposed: string; final?: string };
  timelines: Map<string, Timeline>;
}

export const mediaInfo = (m: { id: string; kind: string; name?: string; duration?: number; hasAudio?: boolean; hash?: string; path?: string }): MediaInfo =>
  ({ id: m.id, kind: m.kind, name: m.name, duration: m.duration, hasAudio: m.hasAudio, hash: m.hash, path: m.path });

/** The kinds of edit that change which footage plays. A doubt about a shot, a caption or the music isn't about what is said under it. */
const FOOTAGE_KINDS = new Set(["cut", "restore", "insert", "move"]);

/**
 * The edits a pass asked the editor to check, read from what Scarlet saved on its changes: a call can leave out the
 * version or name only the edit, a cut can carry its doubt from when it was made, and a doubt taken back is gone there.
 * They are the edits the app lists, so one saved again counts once and a flag's `spot` means the same edit as there.
 * An earlier request's edit isn't among the pass's changes, so a doubt about one is read from the call.
 */
function doubtsOf(changes: readonly Change[], task: TaskRecord, events: readonly EventLike[], read: (v: string) => Timeline | undefined, fps: number): Doubt[] {
  const calls = events.flatMap(e => e.type === "tool" && toolName(String(e.data?.tool ?? "")) === "edit_flag" && e.data?.input
    ? [e.data.input as { check?: string; changeId?: string; spot?: number; withdraw?: boolean; version?: string; range?: Range }] : []);
  const saved = [...changes].sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const own = savedEdits({ changes: saved, tasks: [task] as unknown as Thread["tasks"] }, () => true, read, fps).flatMap((edit): Doubt[] => {
    const change = changes.find(c => c.id === edit.changeId)!;
    const { kind = edit.kind, range } = (edit.named && change.timelineEdits?.[edit.spot]) || edit;
    const footage = !!kind && FOOTAGE_KINDS.has(kind);
    const checks: NonNullable<typeof edit.savedChecks> = edit.savedChecks ?? (edit.check && edit.check !== REVISED_CHECK ? [{ check: edit.check }] : []);
    // Scarlet's own checks save flags under the pass too. One on a cut is about that cut. One on a shot, or on a clip the
    // pass put in, can be about its picture alone, as the warning that a crop shows too much is.
    const asked = checks.filter(c => !c.at || (footage && kind !== "insert") || calls.some(call => call.check?.trim() === c.check));
    // A To do is work for the editor, not an edit to check.
    if (!asked.length || edit.marker) return [];
    const places = asked.flatMap(c => c.location ?? []);
    if (kind !== "cut") return [[...(footage ? [{ version: edit.version, range }] : []), ...places]];
    if (edit.beforeCut) return [[{ version: edit.beforeCut.version, range: edit.beforeCut.removed }, ...places]];
    // One edit can have made several cuts.
    const from = change.leftOut?.version ?? change.fromVersion, before = read(change.fromVersion), after = read(change.toVersion);
    const joins = change.leftOut?.version ? change.leftOut.joins : before && after ? removedJoins(before, after, fps) : [];
    return [[...joins.filter(j => j.at >= range.start - NAMED_SLACK && j.at <= range.end + NAMED_SLACK).map(j => ({ version: from, range: j.removed })), ...places]];
  });
  const others = new Map<string, Doubt>();
  for (const { changeId, spot, withdraw, version, range } of calls) {
    if (!changeId || changes.some(c => c.id === changeId)) continue;
    const edit = `${changeId} ${spot}`;
    if (withdraw) others.delete(edit);
    else others.set(edit, [...others.get(edit) ?? [], ...(version && range ? [{ version, range }] : [])]);
  }
  return [...own, ...others.values()];
}

type Decide = (review: Change, timeline: (v: string) => Promise<Timeline>) => Promise<{ source: "engine" | "local"; changes: ReviewChangeExport[] }>;

async function assemble(task: TaskRecord, events: EventLike[], changes: Change[], project: { id: string; fps: number; media: MediaInfo[]; head?: string },
  load: (v: string) => Promise<Timeline>, decide: Decide, partial = false): Promise<Artifacts> {
  const owned = changes.filter(c => !c.taskId || c.taskId === task.id);
  const requested = owned.filter(c => c.intent === "requested" && c.state === "approved")
    .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const reviews = owned.filter(c => c.intent === "suggestion" && c.ops?.length)
    .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  // Every change of its own that landed, the staged cuts it applied with its picks among them.
  const landed = owned.filter(c => c.state === "approved" && (c.appliedVersion ?? (c.intent === "requested" ? c.toVersion : undefined)));
  const base = (c: Change) => c.appliedOnto ?? c.fromVersion, made = (c: Change) => c.appliedVersion ?? c.toVersion;
  const timelines = new Map<string, Timeline>();
  const timeline = async (v: string) => {
    const tl = timelines.get(v) ?? await load(v);
    timelines.set(v, tl);
    return tl;
  };
  const readAll = async (versions: string[]) => { for (const v of new Set(versions)) if (!timelines.has(v)) await timeline(v).catch(() => undefined); };
  // The versions those changes lead between. A case built before they were all read may not hold them.
  await readAll(landed.flatMap(c => [base(c), c.fromVersion, c.toVersion, made(c)]));
  // In the order they went in. A staged cut can wait a while, so the version it made says when.
  const savedAt = (v: string) => timelines.get(v)?.createdAt ?? landed.find(c => made(c) === v)?.createdAt ?? "";
  landed.sort((a, b) => savedAt(made(a)).localeCompare(savedAt(made(b))));
  const submitted = submittedPlans(events);
  // Some runs assemble the raw footage themselves. Grade the cut from that assembly.
  const first = requested.find(c => c.cutReasons?.length);
  let source = first?.appliedOnto ?? first?.fromVersion ?? submitted[0]?.version ?? reviews[0]?.fromVersion
    ?? requested[0]?.appliedOnto ?? requested[0]?.fromVersion ?? task.context.version;
  if (!source) throw new Error(`Task ${task.id} produced no dialogue cut to evaluate and names no source version.`);
  // A pass that cut with an ordinary edit before its first dialogue submission is graded from where it was asked to
  // start, or that cut counts as the recording: one pass's "Removed the opening setup and retakes" went unscored, and its
  // two trials were graded from different sources (2026-11-20). Only a pass that added footage is graded from its assembly.
  // "head" follows the project after the run. It cannot identify an earlier starting point
  // when the saved change or submitted plan names an exact version.
  const requestedOn = task.context.version === "head" ? undefined : task.context.version;
  if (requestedOn && requestedOn !== source) {
    // Another request or the editor may have changed the video between the asking and the pass's turn. Those edits aren't
    // its own, so it began on the version its own changes lead back to.
    const back = (version: string) => {
      const versions = [version];
      for (;;) {
        const own = landed.find(c => made(c) === versions.at(-1) && !versions.includes(base(c)));
        if (!own) return versions;
        versions.push(base(own));
      }
    };
    const began = back(source).includes(requestedOn) ? requestedOn
      : back(landed[0] ? base(landed[0]) : reviews[0]?.fromVersion ?? requestedOn).at(-1)!;
    const [from, at] = await Promise.all([load(began), load(source)]).catch(() => [undefined, undefined]);
    if (from && at) {
      const asked = keptSource(from, project.media);
      if (![...keptSource(at, project.media)].some(([id, rs]) => total(subtract(rs, asked.get(id) ?? [])) > 0.05)) source = began;
    }
  }
  // A normal timeline edit can polish the pass after its last dialogue submission.
  let appliedVersion = source;
  const parts: Change[] = [], between: Array<[left: string, found: string]> = [];
  await readAll([source]);
  const reached = new Set([source, ...landed.map(made)]);
  // The change it made next after a version, when that starts on one none of its own made: somebody else edited in
  // between, and the pass went on from there.
  const resumedAfter = (left: string) => {
    const at = landed.findLastIndex(c => made(c) === left);
    const next = landed.find((c, i) => i > at && savedAt(made(c)) >= savedAt(left));
    return next && !reached.has(base(next)) && [left, base(next), next.fromVersion, made(next)].every(v => timelines.has(v)) ? next : undefined;
  };
  for (const change of requested) {
    if (base(change) !== appliedVersion) {
      // The parts end where a staged cut of its own went in, whoever edited in between.
      if (!parts.length || resumedAfter(appliedVersion) !== change) continue;
      between.push([appliedVersion, base(change)]);
    }
    parts.push(change);
    appliedVersion = made(change);
  }
  const applied = parts[0];
  // A staged version from an earlier head would also undo the later changes in a proposed score.
  // One staged on an earlier part is applied onto the head the pass had reached by then.
  const review = reviews.filter(c => c.fromVersion === appliedVersion || (c.state === "approved" && c.appliedOnto === appliedVersion)).at(-1);
  // What the task left playing: every change of its own that landed, in order, the staged cuts it applied with its picks
  // and the closing check's repairs among them. A pass applied eleven held cuts and made six repairs after the version
  // scored as applied, and its restarts and silences were counted as if it had done neither (2026-11-16).
  let finalVersion = appliedVersion;
  for (const seen = new Set(parts.map(c => c.id));;) {
    const next = landed.find(c => !seen.has(c.id) && base(c) === finalVersion) ?? resumedAfter(finalVersion);
    if (!next) break;
    if (base(next) !== finalVersion) between.push([finalVersion, base(next)]);
    seen.add(next.id);
    finalVersion = made(next);
  }
  // The task's branch ends where the task left it. When the walk above stops short of that head and one of the task's
  // own changes made it, the head is what it left playing: a run scored a version from nine minutes before it ended.
  if (project.head && project.head !== finalVersion && landed.some(c => made(c) === project.head)) finalVersion = project.head;
  // The last submission on each version of the chain is the plan that version's part applied.
  const chain = [...new Set([source, ...parts.flatMap(p => [base(p), made(p)])])];
  const plans = chain.flatMap(v => submitted.filter(p => p.version === v).slice(-1));
  if (!plans.length && submitted.length) plans.push(submitted.at(-1)!);
  const plan = plans[0];
  const proposed = review?.toVersion ?? appliedVersion;
  for (const v of new Set([source, appliedVersion, proposed, finalVersion, review?.fromVersion, ...chain, ...parts.map(p => p.fromVersion), ...plans.map(p => p.version)].filter((v): v is string => !!v))) {
    if (partial) await timeline(v).catch(() => undefined);
    else await timeline(v);
  }
  // Versions the run checked joins on, to compare those checks with later parts. A case may not store them.
  const checked = events.flatMap(e => e.type === "tool" && toolName(String(e.data?.tool ?? "")) === "dialogue_check_join"
    && typeof (e.data?.input as { version?: unknown } | undefined)?.version === "string" ? [(e.data!.input as { version: string }).version] : []);
  // And the versions that show the edits it had doubts about, to place each in the recordings.
  const doubts = doubtsOf(owned, task, events, v => timelines.get(v), project.fps);
  await readAll([...checked, ...doubts.flat().map(place => place.version)]);
  let reviewExport: ReviewChangeExport | undefined, reviewSource: Artifacts["reviewSource"] = "none";
  if (review && !(partial && (!timelines.has(review.fromVersion) || !timelines.has(review.toVersion)))) {
    const result = await decide(review, timeline);
    reviewExport = result.changes.find(c => c.id === review.id);
    reviewSource = reviewExport ? result.source : "none";
  }
  // Staged cuts on earlier versions the editor has yet to decide go in with the editor's calls.
  const waiting: ReviewChangeExport[] = [];
  for (const change of reviews.filter(c => c.state === "ready" && c.id !== review?.id)) {
    if (partial && (!timelines.has(change.fromVersion) || !timelines.has(change.toVersion))) continue;
    const item = (await decide(change, timeline).catch(() => undefined))?.changes.find(c => c.id === change.id);
    if (item) waiting.push(item);
  }
  return { task, events, projectId: project.id, fps: project.fps, media: project.media, changes, applied, parts, between, review, plan, plans, reviewExport, waiting, doubts, reviewSource,
    versions: { source, applied: appliedVersion, proposed, ...(finalVersion !== appliedVersion && { final: finalVersion }) }, timelines };
}

/** Everything a finished task produced, read from the engine. */
export async function gatherTask(engine: Engine, taskId: string, cached?: (v: string) => Timeline | undefined): Promise<Artifacts> {
  const { task: record, events } = await engine.task(taskId);
  const usage = await engine.taskUsage(record.projectId, taskId);
  const task = usage ? { ...record, usage } : record;
  const project = await engine.project(task.projectId);
  const changes = await Promise.all(task.changeIds.map(id => engine.change(id)));
  const branch = typeof task.context.branch === "string" ? task.context.branch : undefined;
  const head = branch ? (await engine.branches(task.projectId).catch(() => [])).find(b => b.name === branch)?.head : undefined;
  return assemble(task, events, changes, { id: project.id, fps: project.settings.fps, media: project.media.map(mediaInfo), head },
    async v => cached?.(v) ?? engine.timeline(task.projectId, v),
    (review, timeline) => reviewDecisions(engine, task.projectId, [review], timeline, project.media, taskId));
}

/** The run a case was built from, entirely from the case folder. `partial` reads a case that stores only some of the run's versions: a replay needs the plan's own. */
export async function artifactsFromCase(loaded: LoadedCase, opts: { partial?: boolean } = {}): Promise<Artifacts> {
  const origin = loaded.origin();
  if (!origin) throw new Error(`Case ${loaded.file.id} was not built with --from-task; it has no stored run.`);
  const load = async (v: string) => {
    const tl = loaded.timeline(v);
    if (!tl) throw new Error(`Case ${loaded.file.id} is missing timeline ${v}. Rebuild it with --force.`);
    return tl;
  };
  const media = loaded.file.media as unknown as MediaAsset[];
  return assemble(origin.task, origin.events, origin.changes, { id: loaded.file.projectId, fps: loaded.file.fps, media: loaded.file.media }, load,
    async (review, timeline) => {
      const item = reviewExport(review, await timeline(review.fromVersion), await timeline(review.toVersion), media);
      return { source: "local", changes: item ? [item] : [] };
    }, opts.partial);
}

export interface Evaluation {
  gradingSha256?: string;
  schema: 1;
  kind: "task";
  generatedAt: string;
  taskId: string;
  projectId: string;
  caseId?: string;
  config: { agent?: string; model?: string; effort?: string };
  instruction: string;
  reviewDecisionsFrom: Artifacts["reviewSource"];
  evidence: Array<{ mediaId: string; words: number; levels?: string }>;
  edgeOptions: EdgeOptions;
  score: Score;
}

export interface EvaluateOptions {
  loaded?: LoadedCase;
  referenceVersion?: string;
  edgeOptions?: EdgeOptions;
  refreshEvidence?: boolean;
}

export async function evaluateTask(engine: Engine, taskId: string, opts: EvaluateOptions = {}): Promise<Evaluation> {
  const a = await gatherTask(engine, taskId, opts.loaded?.timeline);
  const evidence = new Map<string, MediaEvidence>();
  for (const id of audibleMediaIds(a.timelines.get(a.versions.source)!, a.media)) {
    evidence.set(id, opts.loaded?.evidence.get(id) ?? await mediaEvidence(engine, a.projectId, a.media.find(m => m.id === id)!, opts.refreshEvidence));
  }
  if (opts.loaded?.file.gradingEvidence) {
    const grading = publishedGradingInputs(opts.loaded);
    if (!grading) throw new Error("Fixed grading evidence requires a verified published reference.");
    const mediaId = opts.loaded.file.gradingEvidence.mediaId;
    evidence.set(mediaId, readJson<StoredEvidence>(grading.evidence));
  }
  let reference: ReferenceInput | undefined;
  if (opts.referenceVersion) {
    reference = { label: `version ${opts.referenceVersion}`, timeline: await engine.timeline(a.projectId, opts.referenceVersion) };
  } else if (opts.loaded?.file.reference) {
    const r = opts.loaded.file.reference;
    reference = { label: r.label, timeline: r.version ? opts.loaded.timeline(r.version) ?? await engine.timeline(a.projectId, r.version) : undefined, labels: r.labels, published: r.published };
  }
  return evaluateArtifacts(a, evidence, reference, opts);
}

/** Re-score the run stored in a case, offline. */
export async function evaluateCaseOrigin(loaded: LoadedCase, opts: Omit<EvaluateOptions, "loaded" | "referenceVersion"> = {}): Promise<Evaluation> {
  const a = await artifactsFromCase(loaded);
  const r = loaded.file.reference;
  const reference = r && { label: r.label, timeline: r.version ? loaded.timeline(r.version) : undefined, labels: r.labels, published: r.published };
  return evaluateArtifacts(a, loaded.evidence, reference, { ...opts, loaded });
}

type ReferenceInput = NonNullable<Parameters<typeof scoreRun>[0]["reference"]>;

function evaluateArtifacts(a: Artifacts, evidence: ReadonlyMap<string, MediaEvidence>, reference: ReferenceInput | undefined, opts: EvaluateOptions = {}): Evaluation {
  const edgeOptions = opts.edgeOptions ?? DEFAULT_EDGE_OPTIONS;
  const moments = opts.loaded?.dir ? loadMoments(opts.loaded.dir) : undefined;
  const score = scoreRun({
    media: a.media,
    timelines: { source: a.timelines.get(a.versions.source)!, applied: a.timelines.get(a.versions.applied)!, proposed: a.timelines.get(a.versions.proposed)!,
      reviewBase: a.review ? a.timelines.get(a.review.fromVersion) : undefined, plan: a.plan ? a.timelines.get(a.plan.version) : undefined,
      final: a.versions.final ? a.timelines.get(a.versions.final) : undefined },
    appliedChange: a.applied, reviewChange: a.review, review: a.reviewExport, waiting: a.waiting, plan: a.plan,
    appliedParts: a.parts?.map(change => ({ change, from: a.timelines.get(change.fromVersion)! })),
    plans: a.plans?.map(plan => ({ plan, timeline: a.timelines.get(plan.version)! })),
    timelineAt: v => a.timelines.get(v),
    between: a.between?.map(([left, found]) => ({ left: a.timelines.get(left)!, found: a.timelines.get(found)! })),
    doubts: a.doubts,
    evidence, reference, task: a.task, events: a.events, edgeOptions,
    moments,
  });
  return {
    gradingSha256: createHash("sha256").update(JSON.stringify([a.versions.source, edgeOptions, reference, moments, [...evidence].sort(([first], [second]) => first.localeCompare(second))])).digest("hex"),
    schema: 1, kind: "task", generatedAt: new Date().toISOString(), taskId: a.task.id, projectId: a.projectId, caseId: opts.loaded?.file.id,
    config: { agent: a.task.agent, model: a.task.model, effort: a.task.effort },
    instruction: String(a.task.context.message ?? a.task.instruction).slice(0, 500),
    reviewDecisionsFrom: a.reviewSource,
    evidence: [...evidence.values()].map(e => ({ mediaId: e.mediaId, words: e.words?.length ?? 0,
      levels: e.levels ? (e as StoredEvidence).levelSource ?? `${Math.round(e.levels.step * 1000)} ms` : undefined })),
    edgeOptions, score,
  };
}
