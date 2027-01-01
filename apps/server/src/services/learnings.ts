import { isDeepStrictEqual } from "node:util";
import { ADD_MESSAGE, isLearningCheck, isSkillEdit, limitSparesModel, namedTimelineEdits, REJECT_MESSAGE, sameRun, savedLearningIds, type ApproveLearningRequest, type ClarifyLearningRequest, type Learning, type LearningClarification, type LearningDecision, type ReviseLearningRequest, type RunChoice, type Skill, type SuggestLearningRequest, type TaskSkillDraft, type Task, type User } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { stripFrontmatter, type LearningCheckContext } from "@scarlet/mcp/prompt";
import { clock, newId } from "@scarlet/timeline";
import { hostsWithOnline } from "./modelValidation.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { clip } from "../logText.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { flaggedCheckOf } from "./changes/editReviews.js";
import { latestSkillEdit } from "./skills.js";
import { projectSpotMapper } from "./taskQueue.js";
import { createTask, editsDialogue, FINISHED_TASK } from "./tasks.js";
import { taskFailureReason } from "../telemetry/failureReason.js";

/**
 * Learnings: standing rules Scarlet picked up from the editor's requests and decisions. Every request is read for one
 * as it is sent, by a learning check: a short run beside the request that sees what they said, what they decided lately
 * on the cuts and edits Scarlet made, and their skills, and offers a rule, with what the skill already says that it
 * would change, or does nothing. The editor finishing what a request left them to decide starts one too, when they
 * decided something no check has read. A rule from their decisions cites them, and the editor sees them under it. Each rule waits for the editor, who
 * approves or declines it. Approving one has an agent revise the skill around it, as a skill edit, on the model the
 * editor has chosen when they approve it; a skill's edits run one at a time, so a second approval for the same skill
 * starts when the first has saved.
 */

function save(ctx: Ctx, learning: Learning): Learning {
  const saved = ctx.repos.learnings.put(learning);
  ctx.bus.publish({ type: "learning.updated", projectId: saved.projectId, learning: saved });
  return saved;
}

/** The ones the editor hasn't settled: waiting for their call, or being saved. */
export function openLearnings(ctx: Ctx, projectId: string): Learning[] {
  return ctx.repos.learnings.select("project_id = ? AND state IN ('suggested', 'saving')", [projectId], "created_at ASC, rowid ASC");
}

/** What the editor said in the request, as they said it. */
function wordsOf(task: Task): string {
  return (task.context.message ?? task.instruction).trim();
}

const enabledSkills = (ctx: Ctx) => ctx.repos.skills.select("1=1", [], "name ASC").filter(s => s.enabled);

/** Whether at least one skill is enabled without parsing full SKILL.md rows (`enabled` defaults to true). */
export const hasEnabledSkill = (ctx: Ctx) =>
  Boolean(ctx.db.prepare("SELECT 1 FROM skills WHERE coalesce(json_extract(json, '$.enabled'), 1) = 1 LIMIT 1").get());

/** A message that only names a skill to run ("/name") says nothing about how the editor wants it done. */
const ONLY_A_SKILL = /^\/[\w-]+$/;

/** Persistent assistant/account failure categories that make a background learning check doomed to repeat the error. */
const PERSISTENT_ASSISTANT_FAILURES: ReadonlySet<string> = new Set([
  "agent_not_installed",
  "agent_not_signed_in",
  "agent_incompatible",
  "model_unavailable",
  "rate_limited",
]);
const RECENT_ASSISTANT_FAILURE_MS = 15 * 60 * 1000;

/**
 * Skip spawning a background learning check when every registered host reports the assistant unavailable
 * or when its latest finished task recently failed with a setup, model, or rate-limit error.
 */
function assistantUnavailableForLearning(ctx: Ctx, agent: string, model?: string): boolean {
  const hosts = hostsWithOnline(ctx);
  if (hosts.length > 0) {
    const ready = hosts.some(h => h.agents.some(a => a.id === agent && a.installed && a.loggedIn !== false));
    if (!ready) return true;
  }
  const latest = ctx.repos.tasks.select(
    "agent = ? AND state IN ('done', 'failed') AND kind != 'transcribe'",
    [agent],
    "json_extract(json, '$.finishedAt') DESC, rowid DESC LIMIT 1",
  )[0];
  if (!latest || latest.state !== "failed") return false;
  const finishedAt = Date.parse(latest.finishedAt ?? "");
  if (!Number.isFinite(finishedAt) || Date.now() - finishedAt > RECENT_ASSISTANT_FAILURE_MS) return false;
  const reason = taskFailureReason(latest);
  if (!PERSISTENT_ASSISTANT_FAILURES.has(reason)) return false;
  if (reason === "model_unavailable" && model && latest.model && latest.model !== model) return false;
  return !limitSparesModel(latest, model);
}

/**
 * Read what the editor just asked for a standing rule. The check is a run of its own with the request's agent and
 * model: it starts with the request, outside the project's queue, and edits nothing. A request Scarlet made itself, a
 * resumed run and a message with no words of the editor's aren't read, and none is while the editor has learning
 * checks off (`learningChecks`). One sent while editing is paused waits for Resume, as the request does.
 */
export function startLearningCheck(ctx: Ctx, task: Task): Task | undefined {
  if (!editsDialogue(task.kind) || task.createdBy.type !== "human" || task.resumeRootId || task.agent === "api") return;
  // The editor turned learning checks off: no run reads what they asked.
  if (!ctx.settings().learningChecks) return;
  // The check is Scarlet's own. Whatever goes wrong starting it, the request it reads is already saved and runs.
  try {
    const words = wordsOf(task);
    // Built-in action labels ("Reject edit", "Add it") carry no words of the editor's; decision patterns are read separately.
    if (!words || words === REJECT_MESSAGE || words === ADD_MESSAGE || ONLY_A_SKILL.test(words) || !hasEnabledSkill(ctx)) return;
    if (assistantUnavailableForLearning(ctx, task.agent, task.model)) return;
    return createTask(ctx, {
      projectId: task.projectId, kind: "learning_check", agent: task.agent, model: task.model, effort: task.effort, fast: task.fast, serviceTier: task.serviceTier,
      instruction: words, context: { checksTaskId: task.id }, createdBy: task.createdBy,
    });
  } catch (err) {
    ctx.log(`[learning] ${task.id} wasn’t read for a rule: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const RECENT_REQUESTS = 12;
const KNOWN_RULES = 30;
/** How many of the editor's latest decisions a check reads, and how far back a cited one is looked for. */
const RECENT_DECISIONS = 40;
const CITABLE_DECISIONS = 200;
/** How many changes of each kind are read for decisions, newest first. */
const DECISION_CHANGES = 40;

/**
 * A decision as a check reads it: what it was about, what Scarlet measured, which skills made it and when it was made.
 * `locate` finds its time when that takes reading the saved versions, so only a decision a rule cites is asked.
 */
interface Decided extends LearningDecision { at: string; details: string[]; changeId?: string; locate?: () => number | undefined }

const seconds = (s: number) => `${s < 10 ? s.toFixed(2) : s.toFixed(1)} s`;
const LIVE_PROJECT = "project_id IN (SELECT id FROM projects WHERE deleted_at IS NULL)";
const IS_REJECT = "json_extract(json, '$.rejects') = 1";
const IS_CUT_CHOICES = "state = 'approved' AND json_extract(json, '$.cutChoices') IS NOT NULL";

/** Per-call lookup memoizer that retains `null` misses. */
function cached<T>(cache: Map<string, T>, key: string, load: (key: string) => T): T {
  if (cache.has(key)) return cache.get(key) as T;
  const value = load(key);
  cache.set(key, value);
  return value;
}

/** What Scarlet said of an edit it made: why, and what it asked the editor to check. */
function editDetails(edit: { reason?: string; check?: string } | undefined): string[] {
  return [edit?.reason && `Scarlet’s reason: “${clip(edit.reason, 200)}”`, edit?.check && `it asked the editor to check: “${clip(edit.check, 120)}”`]
    .filter((d): d is string => !!d);
}

/**
 * The editor's decisions on cuts and edits Scarlet made, in every project, newest first: the edits they kept and the
 * ones they rejected, their calls on a pass's cuts once it went in, and the revisions they asked of one. Each has an id
 * a rule cites it by, and what Scarlet measured and said of it, so a check can tell a pattern from a coincidence.
 */
function recentDecisions(
  ctx: Ctx,
  limit: number,
  changes = new Map<string, Change | null>(),
  tasks?: Map<string, Task | null>,
): Decided[] {
  const out: Decided[] = [];
  const changeOf = (id: string) => cached(changes, id, key => ctx.repos.changes.get(key));
  const named = new Map<string, Change["timelineEdits"]>();
  const edits = (change: Change) => {
    if (!named.has(change.id)) named.set(change.id, namedTimelineEdits(change));
    return named.get(change.id);
  };
  const kept = ctx.repos.changes.select(
    `${LIVE_PROJECT} AND json_extract(json, '$.kept') IS NOT NULL`,
    [],
    `json_extract(json, '$.updatedAt') DESC, rowid DESC LIMIT ${DECISION_CHANGES}`,
  );
  for (const change of kept) changes.set(change.id, change);
  for (const change of kept) {
    for (const k of change.kept ?? []) {
      const edit = edits(change)?.[k.spot];
      const check = flaggedCheckOf(change, k.spot, k.check);
      // Keeping an unflagged safe edit only clears the review list; it isn't a decision on a doubt Scarlet raised.
      if (!check && !k.recheck) continue;
      out.push({ id: `kept:${change.id}:${k.spot}`, decision: "kept", label: k.label ?? edit?.label ?? change.description, projectId: change.projectId,
        threadId: k.threadId, ref: { changeId: change.id, spot: k.spot }, time: k.place?.range.start ?? edit?.range.start, at: k.at, changeId: change.id,
        details: editDetails({ reason: edit?.reason, check }) });
    }
  }
  // Scan only ids and flags so SQLite's sorter skips copying discarded JSON blobs; a row matching both belongs in both.
  const rejectIds: string[] = [];
  const cutChoiceIds: string[] = [];
  const neededIds = new Set<string>();
  const scan = ctx.db.prepare(
    `SELECT id, (${IS_REJECT}) AS is_rej, (${IS_CUT_CHOICES}) AS is_cc FROM changes
     WHERE ${LIVE_PROJECT} AND ((${IS_REJECT}) OR (${IS_CUT_CHOICES}))
     ORDER BY json_extract(json, '$.updatedAt') DESC, rowid DESC`,
  ).iterate() as IterableIterator<{ id: string; is_rej: number | null; is_cc: number | null }>;
  for (const row of scan) {
    if (row.is_rej === 1 && rejectIds.length < DECISION_CHANGES) {
      rejectIds.push(row.id);
      neededIds.add(row.id);
    }
    if (row.is_cc === 1 && cutChoiceIds.length < DECISION_CHANGES) {
      cutChoiceIds.push(row.id);
      neededIds.add(row.id);
    }
    if (rejectIds.length >= DECISION_CHANGES && cutChoiceIds.length >= DECISION_CHANGES) break;
  }
  const missingIds = [...neededIds].filter(id => !changes.has(id));
  if (missingIds.length) {
    for (const change of ctx.repos.changes.select("id IN (SELECT value FROM json_each(?))", [JSON.stringify(missingIds)]))
      changes.set(change.id, change);
  }
  const ordered = (ids: string[]) => ids.map(id => changes.get(id)).filter((c): c is Change => c != null);
  for (const rejection of ordered(rejectIds)) {
    for (const edit of rejection.timelineEdits ?? []) {
      if (!edit.replaces) continue;
      const made = changeOf(edit.replaces.changeId);
      const was = made && edits(made)?.[edit.replaces.spot];
      out.push({ id: `rejected:${edit.replaces.changeId}:${edit.replaces.spot}`, decision: "rejected", label: was?.label ?? edit.label,
        projectId: rejection.projectId, threadId: rejection.threadId ?? made?.threadId, ref: edit.replaces, time: edit.range.start,
        at: rejection.createdAt ?? rejection.updatedAt ?? "", changeId: edit.replaces.changeId, details: editDetails(was || undefined) });
    }
  }
  for (const pass of ordered(cutChoiceIds)) {
    const joins = pass.appliedReview?.joins ?? [];
    // Its calls are in the times of the version it was staged on. Its cuts, and any edit made while it waited, moved them.
    const stagedOn = pass.appliedOnto && pass.appliedOnto !== pass.fromVersion ? pass.fromVersion : pass.appliedReview?.originalVersion ?? pass.fromVersion;
    const mapSpot = projectSpotMapper(ctx, pass.projectId);
    for (const choice of pass.cutChoices ?? []) {
      const assessed = pass.cutAssessments?.find(a => a.index === choice.index);
      const staged = pass.cutReasons?.find(r => r.start < choice.end && r.end > choice.start);
      // Only a pass applied to a newer version numbers its joins. Otherwise a cut is known by the footage it took out.
      const joined = choice.choice === "cut" ? joins.findIndex(j => j.reviewIndex === undefined ? Math.abs(j.removed.start - choice.start) < 0.05 : j.reviewIndex === choice.index) : -1;
      out.push({ id: `call:${pass.id}:${choice.index}`, decision: choice.choice === "cut" ? "kept" : "rejected",
        label: assessed?.summary ?? staged?.summary ?? `Cut ${seconds(choice.end - choice.start)}`, projectId: pass.projectId, threadId: pass.threadId,
        ...(joined >= 0 ? { ref: { changeId: pass.id, spot: joined }, time: joins[joined]!.at }
          : { locate: () => mapSpot(choice, stagedOn, pass.appliedVersion ?? pass.toVersion)?.start }),
        at: pass.updatedAt ?? pass.createdAt ?? "", changeId: pass.id,
        details: [`a call on a ${staged?.kind ? `${staged.kind} ` : ""}cut of ${seconds(choice.end - choice.start)}`,
          ...editDetails({ reason: assessed?.reason ?? staged?.reason, check: staged?.check }),
          ...(staged?.held ? [`what Scarlet measured at its edges: “${clip(staged.held, 200)}”`] : [])] });
    }
  }
  // Revise on an applied edit sends a request in its thread (kind edit), since only a proposal takes kind revise. The ×
  // that asks Scarlet to put an edit back is sent the same way, and is a rejection, not a revision.
  const revisions = ctx.repos.tasks.select(`${LIVE_PROJECT} AND kind IN ('edit', 'revise') AND json_extract(json, '$.createdBy.type') = 'human' AND json_extract(json, '$.resumeRootId') IS NULL
    AND json_extract(json, '$.context.changeId') IS NOT NULL AND json_extract(json, '$.context.message') IS NOT ?`, [REJECT_MESSAGE], `created_at DESC, rowid DESC LIMIT ${DECISION_CHANGES}`);
  if (tasks) for (const task of revisions) tasks.set(task.id, task);
  for (const task of revisions) {
    const c = task.context;
    const spot = c.editIndex ?? c.cutIndex;
    const made = changeOf(c.changeId!);
    const edit = made && spot !== undefined ? edits(made)?.[spot] : undefined;
    out.push({ id: `revised:${task.id}`, decision: "revised", label: edit?.label ?? made?.description ?? "an edit", projectId: task.projectId,
      threadId: c.threadId, ...(spot !== undefined && c.editIndex !== undefined && { ref: { changeId: c.changeId!, spot } }), time: c.time,
      note: clip(wordsOf(task), 300), at: task.createdAt ?? "", changeId: c.changeId, details: editDetails(edit) });
  }
  const seen = new Set<string>();
  return out.sort((a, b) => b.at.localeCompare(a.at)).filter(d => !seen.has(d.id) && !!seen.add(d.id)).slice(0, limit);
}

/** The rule already offered from each decision, by the decision's id. */
function rulesFromDecisions(ctx: Ctx): Map<string, string> {
  const rules = new Map<string, string>();
  for (const l of ctx.repos.learnings.select("json_extract(json, '$.learnedFrom') IS NOT NULL", [], "created_at ASC, rowid ASC"))
    for (const d of l.learnedFrom?.decisions ?? []) rules.set(d.id, l.rule);
  return rules;
}

/**
 * The skills that made the change a request is about. A revision names none of its own, but a correction to a cut is a
 * correction to the skill that cut it, so the rule belongs there.
 */
function skillsBehind(changeId: string, changeOf: (id: string) => Change | null, taskOf: (id: string) => Task | null): string[] {
  const change = changeOf(changeId);
  let maker = change?.taskId ? taskOf(change.taskId) : null;
  // A pass resumed or continued keeps the skills of the request that started it.
  for (let hops = 0; maker && !maker.context.skillIds?.length && hops < 5; hops++) {
    const root = maker.resumeRootId ?? maker.context.threadId;
    maker = root && root !== maker.id ? taskOf(root) : null;
  }
  return maker?.context.skillIds ?? [];
}

/** What a learning check is shown: the request, what it was about, the editor's skills and the rules already offered. */
export function learningCheckContext(ctx: Ctx, check: Task): LearningCheckContext {
  const changes = new Map<string, Change | null>();
  const tasks = new Map<string, Task | null>();
  const behind = new Map<string, string[]>();
  const changeOf = (id: string) => cached(changes, id, key => ctx.repos.changes.get(key));
  const taskOf = (id: string) => cached(tasks, id, key => ctx.repos.tasks.get(key));
  const skillsFor = (changeId: string | undefined) =>
    changeId ? cached(behind, changeId, id => skillsBehind(id, changeOf, taskOf)) : [];

  const asked = check.context.checksTaskId ? taskOf(check.context.checksTaskId) : null;
  if (!asked || asked.projectId !== check.projectId) throw notFound("the request this check reads");
  const allSkills = ctx.repos.skills.select("1=1", [], "name ASC");
  const skillNames = new Map(allSkills.map(s => [s.id, s.name]));
  const skills = allSkills.filter(s => s.enabled);
  const named = (id: string) => skillNames.get(id) ?? "a skill since deleted";
  const aimedAt = (task: Task) => {
    const c = task.context;
    const kind = c.cutIndex !== undefined ? "cut" : c.editIndex !== undefined ? "edit" : c.changeId ? "edit" : undefined;
    const makers = kind ? skillsFor(c.changeId).map(named) : [];
    return { kind, makers };
  };
  const earlierTasks = ctx.repos.tasks.select("kind IN ('edit', 'note', 'revise') AND json_extract(json, '$.createdBy.type') = 'human' AND json_extract(json, '$.resumeRootId') IS NULL AND rowid < (SELECT rowid FROM tasks WHERE id = ?)",
    [asked.id], `created_at DESC, rowid DESC LIMIT ${RECENT_REQUESTS * 3}`);
  for (const t of earlierTasks) tasks.set(t.id, t);
  const decisions = recentDecisions(ctx, RECENT_DECISIONS, changes, tasks);
  const c = asked.context;
  const at = c.time !== undefined ? ` at ${clock(Math.floor(c.time))}` : "";
  const target = aimedAt(asked);
  const madeBy = target.makers.length ? ` with ${target.makers.join(", ")}` : "";
  const about = c.changeId && (c.cutIndex !== undefined || c.editIndex !== undefined)
    ? `They said it about one ${c.cutIndex !== undefined ? "cut" : "edit"} Scarlet made${madeBy}${at}.`
    : c.changeId ? `They said it about an edit Scarlet made${madeBy}.`
    : at ? `They said it about the moment${at} in the video.` : undefined;
  // A correction that keeps coming back is the rule, and it comes back across videos, so the list isn't this project's
  // alone. Each line says what it was about and which skill made that, as the request above does.
  const earlier = earlierTasks
    .filter(t => !ONLY_A_SKILL.test(wordsOf(t))).slice(0, RECENT_REQUESTS).reverse()
    .map(t => {
      const { kind, makers } = aimedAt(t);
      return { said: clip(wordsOf(t), 400), ...(kind && { about: `${kind === "cut" ? "a cut" : "an edit"} ${makers.length ? makers.join(", ") : "Scarlet"} made` }),
        ...(t.projectId !== asked.projectId && { elsewhere: true }) };
    });
  // A rule the editor declined is listed too, so it isn't offered again in other words.
  // One the editor approved whose save failed before they dismissed it wasn't declined on its merits.
  const rules = ctx.repos.learnings.select("1=1", [], `created_at DESC, rowid DESC LIMIT ${KNOWN_RULES}`).reverse()
    .filter(l => !(l.state === "declined" && l.approvedBy))
    .map(l => ({ rule: l.rule, skill: named(l.skillId), state: l.state === "saved" ? "saved" as const : l.state === "declined" ? "declined" as const : "offered" as const }));
  const offered = rulesFromDecisions(ctx);
  const decided = decisions.reverse().map(d => {
    const madeBy = skillsFor(d.changeId).map(named);
    return { id: d.id, decision: d.decision, label: clip(d.label, 180), ...(d.details.length && { details: d.details }), ...(d.note && { note: d.note }),
      ...(madeBy.length && { madeBy }), ...(d.projectId !== asked.projectId && { elsewhere: true }), ...(offered.has(d.id) && { ruleFrom: offered.get(d.id) }) };
  });
  return {
    said: wordsOf(asked), about, earlier, rules, ...(decided.length && { decided }), ...(check.context.readsDecisions && { readsDecisions: true }),
    usedSkills: (c.skillIds ?? []).map(named),
    skills: skills.map(s => ({ id: s.id, name: s.name, description: s.description })),
  };
}

/** Text as it reads, so a quote matches its skill whatever quote marks, emphasis or line breaks either has. */
function plain(text: string): string {
  return text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[*`]/g, "")
    .replace(/^[\s"'…]+|[\s"'…]+$/g, "").replace(/\.\.\.$/, "").replace(/\s+/g, " ").trim();
}

/** Prose tokens, with no Markdown emphasis, list markers, spacing or line wrapping. */
const tokens = (value: string): string[] => plain(value.replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+[.)]|>)[ \t]+/gm, ""))
  .match(/[\p{L}\p{M}\p{N}]+|[^\s]/gu) ?? [];
const at = (source: string[], index: number, passage: string[]) =>
  index + passage.length <= source.length && passage.every((word, j) => source[index + j] === word);

/** Finds a quoted passage in a skill's description or instructions, as they read and as a save finds it to replace it. */
function passagesOf(skill: Skill): (passage: string) => boolean {
  const body = stripFrontmatter(skill.content);
  const text = plain(skill.description + "\n" + body);
  const parts = [tokens(skill.description), tokens(body)];
  return passage => {
    const words = tokens(passage);
    return text.includes(plain(passage)) && parts.some(part => part.some((_, i) => at(part, i, words)));
  };
}

/**
 * What the skill already says that a rule would change, as the check quoted it. Each passage must be in the skill, so
 * the editor reads the skill's words and not the model's account of them; one that isn't is sent back to be quoted.
 */
function quotedFrom(skill: Skill, quotes: string[] | undefined): string[] | undefined {
  const says = passagesOf(skill);
  const kept: string[] = [];
  for (const quote of quotes ?? []) {
    const passage = plain(quote);
    if (!passage) continue;
    if (!says(quote)) throw badRequest("not_in_skill", `“${clip(quote, 100)}” isn’t in ${skill.name} word for word. Quote each passage as the skill has it, one stretch of text each, or leave it out.`);
    if (!kept.some(k => plain(k).includes(passage))) kept.push(quote);
  }
  return kept.length ? kept : undefined;
}

const QUOTE_PUNCT = new Set([",", ";", ":", ".", "(", ")", "-", "–", "—", "/", "&"]);
const QUOTE_CONJ = new Set(["and", "or"]);

/**
 * An approved quotation may be removed whole, kept verbatim, or trimmed to keep its surviving words in order
 * (for example trimming ", and tactile SFX" from a list and shifting the existing "and" before the last item).
 * No words outside the quotation may be introduced. `soFar` asks whether what comes after the slice could still make it one.
 */
function isTrimmedQuote(quote: string[], slice: string[], soFar = false): boolean {
  if (slice.length === 0) return true;
  if (slice.length > quote.length) return false;
  if (slice.length === quote.length && quote.every((word, j) => slice[j] === word)) return true;
  const quotePunct = new Set(quote.filter(t => QUOTE_PUNCT.has(t)));
  const words: string[] = [];
  for (const tok of slice) {
    if (QUOTE_PUNCT.has(tok)) {
      if (!quotePunct.has(tok) && tok !== "," && tok !== "." && tok !== ";" && tok !== ":") return false;
    } else {
      words.push(tok);
    }
  }
  if (words.length === 0) return soFar || slice.length <= 1;
  const qAnd = quote.filter(t => t === "and" || t === "&").length;
  const qOr = quote.filter(t => t === "or").length;
  const sAnd = words.filter(t => t === "and").length;
  const sOr = words.filter(t => t === "or").length;
  if (sAnd > qAnd || sOr > qOr) return false;
  const qContent = quote.filter(t => !QUOTE_PUNCT.has(t) && !QUOTE_CONJ.has(t));
  const sContent = words.filter(t => !QUOTE_CONJ.has(t));
  if (sContent.length === 0) return soFar;
  let qi = 0;
  for (const word of sContent) {
    while (qi < qContent.length && qContent[qi] !== word) qi++;
    if (qi >= qContent.length) return false;
    qi++;
  }
  return true;
}

/**
 * A learning can insert the approved wording and remove or trim passages the editor saw. The agent chooses where it fits.
 * Compare prose tokens to allow Markdown emphasis, list markers, spacing and line wrapping around those edits. A save of
 * several approved rules carries those whose wording it holds, each with the passages it was shown to replace, and gives
 * back the ones it carries; at least one must be among them.
 */
export function requireApprovedLearningEdit(skill: Skill, draft: TaskSkillDraft, approved: Learning[]): Learning[] {
  const revisedText = tokens(draft.instructions);
  const holds = (rule: string[]) => rule.length > 0 && revisedText.some((_, i) => at(revisedText, i, rule));
  const carried = approved.filter(learning => holds(tokens(learning.rule)));
  const quotes = carried.flatMap(learning => learning.replaces ?? []).map(tokens).filter(q => q.length).sort((a, b) => b.length - a.length);
  const rules = carried.map(learning => tokens(learning.rule));

  // Every unquoted token must survive verbatim; each approved quotation may be kept, removed, or trimmed in place.
  function matches(original: string[], revised: string[], insertRules: string[][]): boolean {
    const spans: Array<[number, number]> = [];
    for (let i = 0; i < original.length; i++) {
      const quoted = quotes.find(passage => at(original, i, passage));
      if (!quoted) continue;
      const end = i + quoted.length;
      const prev = spans.at(-1);
      if (prev && i < prev[1]) prev[1] = Math.max(prev[1], end);
      else spans.push([i, end]);
    }
    const fixed: string[][] = [];
    const quotedSpans: string[][] = [];
    let cursor = 0;
    for (const [start, end] of spans) {
      fixed.push(original.slice(cursor, start));
      quotedSpans.push(original.slice(start, end));
      cursor = end;
    }
    fixed.push(original.slice(cursor));

    // The revision is read once, keeping at each word every reading of it that could still hold: how far into the skill's own
    // text it is, what it has kept of the quotation it is in, and the rules it passed over. A save of ten rules has too many
    // ways to take them out to try each in turn.
    type Reading = { run: number; read: number; kept?: string[]; used: number[] };
    const readings = Array.from({ length: revised.length + 1 }, () => new Map<string, Reading>());
    const reach = (pos: number, r: Reading) => readings[pos]?.set(`${r.run}:${r.read}:${r.used}:${r.kept ? `“${r.kept.join(" ")}”` : ""}`, r);
    const lastAt = insertRules.map(rule => revised.findLastIndex((_, i) => at(revised, i, rule)));
    reach(0, { run: 0, read: 0, used: [] });
    for (const [pos, here] of readings.entries()) {
      // One that leads to another at the same word adds it here, and the Map gives that one in its turn.
      for (const reading of here.values()) {
        const { run, read, kept, used } = reading;
        const text = fixed[run]!, quote = quotedSpans[run];
        if (kept && !isTrimmedQuote(quote!, kept, true)) continue;
        // Each rule is passed over where it was put in, once, or read where the skill said it already.
        for (const [k, rule] of insertRules.entries()) {
          if (used.includes(k) || !at(revised, pos, rule)) continue;
          const end = pos + rule.length;
          const past = { ...reading, used: lastAt[k]! >= end - 1 ? [...used, k] : used };
          reach(end, past);
          // A sentence can share an existing full stop, or supply one for a rule the editor typed without punctuation.
          if (rule.at(-1) === ".") reach(end - 1, past);
          else if (revised[end] === ".") reach(end + 1, past);
        }
        if (kept) {
          if (isTrimmedQuote(quote!, kept)) reach(pos, { run: run + 1, read: 0, used });
          if (pos < revised.length) reach(pos + 1, { ...reading, kept: [...kept, revised[pos]!] });
        } else if (read < text.length) {
          if (revised[pos] === text[read]) reach(pos + 1, { ...reading, read: read + 1 });
          // Seam cleanup when a quoted passage is removed whole: drop empty "()" or a dangling "," / ";" right before it.
          const last = quote && read === text.length - 1 ? text[read] : undefined;
          const empty = last === "(" && fixed[run + 1]![0] === ")";
          if (empty || last === "," || last === ";") reach(pos, { run: run + 1, read: empty ? 1 : 0, used });
        } else if (quote) reach(pos, { ...reading, kept: [] });
        else if (pos === revised.length) return true;
      }
      here.clear();
    }
    return false;
  }

  if (rules.length && matches(tokens(skill.description), tokens(draft.description), [])
      && matches(tokens(stripFrontmatter(skill.content)), revisedText, rules)) return carried;
  throw conflict("unapproved_skill_rewrite",
    "Save the approved wording and only remove or trim approved quotations. If another passage or the rule itself must change, ask with task_question and leave that rule out of this save.");
}

/** A rule normalized for duplicate checks: ignores case, quote styles, whitespace and trailing punctuation. */
const ruleKey = (text: string) => plain(text).replace(/[.!?]+$/, "").trim();

/** An earlier rule for the same skill that comes from some of the same decisions, as the offer's result reports it. */
export interface LearningOverlap { rule: string; state: Learning["state"]; shared: number; of: number }

/**
 * A learning check offers a rule from the request it reads; the rule is that request's, with the editor's words and
 * what the skill already says that it would change. Offering the same rule again returns the first offer. How many
 * rules the request already offered, and which rules for the skill come from some of the same decisions, are reported
 * with the offer: whether it says something new is the model's call, and the editor's when they review it.
 */
export function suggestLearning(ctx: Ctx, from: Task, body: SuggestLearningRequest):
  { learning: Learning; skill: Skill; alsoOffered?: number; overlaps?: LearningOverlap[] } {
  if (!isLearningCheck(from)) throw conflict("not_a_check", "Rules are offered by the check that reads each request, not by the run that edits.");
  if (FINISHED_TASK.has(from.state)) throw conflict("task_finished", `task is already ${from.state}`);
  const task = from.context.checksTaskId ? ctx.repos.tasks.get(from.context.checksTaskId) : null;
  if (!task || task.projectId !== from.projectId) throw notFound("the request this check reads");
  const skills = enabledSkills(ctx);
  const skill = skills.find(s => s.id === body.skill) ?? skills.find(s => s.name === body.skill);
  if (!skill) throw notFound(`a skill named "${body.skill}". Use skills_list to find the editor's skills`);
  const clarification = body.clarification && checkedClarification(skill, body.clarification);
  const replaces = clarification ? undefined : quotedFrom(skill, body.replaces);
  // The editor's decline stands: the same rule isn't put to them again for the same skill.
  // If they had approved it and dismissed it only after saving failed, allow offering it again.
  const rule = ruleKey(body.rule);
  const forSkill = ctx.repos.learnings.select("json_extract(json, '$.skillId') = ?", [skill.id]);
  if (forSkill.some(l => l.state === "declined" && !l.approvedBy && ruleKey(l.rule) === rule))
    throw conflict("declined", `The editor declined this rule for ${skill.name}. Don’t offer it again.`);
  const same = ctx.repos.learnings.select("project_id = ? AND json_extract(json, '$.taskId') = ?", [task.projectId, task.id])
    .find(l => ruleKey(l.rule) === rule && !(l.state === "declined" && l.approvedBy));
  if (same) return { learning: same, skill: ctx.repos.skills.get(same.skillId) ?? skill };
  const duplicate = forSkill.find(l => l.state !== "declined" && ruleKey(l.rule) === rule);
  if (duplicate)
    throw conflict("already_offered", `This rule is already ${duplicate.state === "saved" ? "saved in" : "offered for"} ${skill.name}. Don’t offer it again.`);
  const alsoOffered = ctx.repos.learnings.count("project_id = ? AND state = 'suggested' AND json_extract(json, '$.taskId') = ?", [task.projectId, task.id]);
  const learnedFrom = body.from && citedDecisions(ctx, body.from);
  const incoming = new Set(learnedFrom?.decisions.map(d => d.id));
  const overlaps = forSkill.flatMap((existing): LearningOverlap[] => {
    const ids = existing.learnedFrom?.decisions.map(d => d.id) ?? [];
    const shared = ids.filter(id => incoming.has(id)).length;
    return shared ? [{ rule: existing.rule, state: existing.state, shared, of: incoming.size }] : [];
  });
  const learning = save(ctx, {
    id: newId("lrn"), projectId: task.projectId, rule: body.rule, said: wordsOf(task), taskId: task.id, skillId: skill.id,
    ...(learnedFrom && { learnedFrom }), ...(replaces && { replaces }), ...(clarification && { clarification }), state: "suggested", createdAt: now(),
  });
  ctx.log(`[learning] ${learning.id} suggested by ${from.id} from ${task.id} for ${skill.id}${replaces ? `, replacing ${replaces.length} passage${replaces.length === 1 ? "" : "s"}` : ""}` +
    `${learnedFrom ? `, from ${learnedFrom.decisions.length} decision${learnedFrom.decisions.length === 1 ? "" : "s"}` : ""}` +
    `${overlaps.length ? `, sharing decisions with ${overlaps.length} earlier rule${overlaps.length === 1 ? "" : "s"}` : ""}`);
  return { learning, skill, ...(alsoOffered && { alsoOffered }), ...(overlaps.length && { overlaps }) };
}

/**
 * The decisions a rule cites, as they are now, so the editor can open each one under the rule. Each must be one of the
 * editor's decisions a check is shown; one that isn't is sent back to be cited as listed.
 */
function citedDecisions(ctx: Ctx, from: NonNullable<SuggestLearningRequest["from"]>): NonNullable<Learning["learnedFrom"]> {
  const known = new Map(recentDecisions(ctx, CITABLE_DECISIONS).map(d => [d.id, d]));
  const decisions: LearningDecision[] = [];
  for (const id of new Set(from.decisions)) {
    const found = known.get(id);
    if (!found) throw badRequest("unknown_decision", `“${clip(id, 100)}” isn’t one of the editor’s decisions. Cite each by its id as your prompt lists it, or leave from out.`);
    const { at: _at, details: _details, changeId: _changeId, locate, ...decision } = found;
    decisions.push(locate ? { ...decision, time: locate() } : decision);
  }
  return { what: from.what, decisions: decisions.sort((a, b) => (a.time ?? 0) - (b.time ?? 0)) };
}

/**
 * The editor finished deciding what a request left them: a pass's calls went in, or they kept or rejected the last of
 * what it flagged. Called as a decision is recorded, so a check reads their decisions for a rule, on the model of the
 * request's latest run. It isn't started while learning checks are off or the project's editing is paused, nor while a
 * check that hasn't begun is waiting, since that one reads them as it begins. Whatever goes wrong, the decision stands.
 */
export function startDecisionCheck(ctx: Ctx, projectId: string, threadId: string | undefined): Task | undefined {
  if (!threadId) return;
  try {
    const project = ctx.repos.projects.header(projectId);
    if (!project || project.editingPaused || !ctx.settings().learningChecks || !hasEnabledSkill(ctx)) return;
    const asked = ctx.repos.tasks.get(threadId);
    if (!asked || asked.projectId !== projectId || !editsDialogue(asked.kind) || asked.createdBy.type !== "human") return;
    if (ctx.db.prepare("SELECT 1 FROM tasks WHERE state = 'queued' AND kind = 'learning_check' LIMIT 1").get()) return;
    // The editor's own requests: a hand-off shares the thread, and runs on the model a kind of work was given to, not the chat's.
    const latest = ctx.repos.tasks.select("project_id = ? AND json_extract(json, '$.context.threadId') = ? AND kind IN ('edit', 'note', 'revise') AND json_extract(json, '$.createdBy.type') = 'human'",
      [projectId, threadId], "created_at DESC, rowid DESC LIMIT 1")[0] ?? asked;
    if (latest.agent === "api" || threadWaitsOnEditor(ctx, projectId, threadId)) return;
    if (assistantUnavailableForLearning(ctx, latest.agent, latest.model)) return;
    const check = createTask(ctx, {
      projectId, kind: "learning_check", agent: latest.agent, model: latest.model, effort: latest.effort, fast: latest.fast, serviceTier: latest.serviceTier,
      instruction: "Read the editor’s decisions for a standing rule.", context: { checksTaskId: asked.id, readsDecisions: true }, createdBy: latest.createdBy,
    });
    ctx.log(`[learning] ${check.id} reads the decisions on ${asked.id}`);
    return check;
  } catch (err) {
    ctx.log(`[learning] the decisions on ${threadId} weren’t read for a rule: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Whether a request still waits on the editor, or on Scarlet: a run of it is still at work or waits on them, a pass or
 * suggestion of it waits, or an edit it flagged is neither kept nor rejected nor revised since. When in doubt it waits,
 * so a check starts once their deciding is done.
 */
function threadWaitsOnEditor(ctx: Ctx, projectId: string, threadId: string): boolean {
  // State order matches `tasks_thread_pending` so SQLite uses the partial index.
  if (ctx.repos.tasks.count(`project_id = ? AND coalesce(json_extract(json, '$.context.threadId'), id) = ? AND kind IN ('edit', 'note', 'revise')
    AND state IN ('claimed','running','waiting_for_user','queued')`, [projectId, threadId])) return true;
  const changes = ctx.repos.changes.shared("project_id = ? AND json_extract(json, '$.threadId') = ?", [projectId, threadId]);
  // A version that a revision replaced stays marked as revising, and waits for nothing. A revision still at work is a run, counted above.
  if (changes.some(c => c.state === "ready")) return true;
  const key = (changeId: string, spot: number) => `${changeId}:${spot}`;
  // Rejected or revised since: a later edit of the request replaces it.
  const replaced = new Set(changes
    .flatMap(c => (c.timelineEdits ?? []).flatMap(e => e.replaces ? [key(e.replaces.changeId, e.replaces.spot)] : [])));
  const keptHere = (change: Change, spot: number, after = "") => (change.kept ?? []).some(k => k.threadId === threadId && k.spot === spot && k.at >= after);
  for (const change of changes) {
    if (change.state !== "approved" || change.rejects) continue;
    if (change.appliedReview) {
      // A pass's applied cuts are named by where they joined: those it asked the editor to check against those settled.
      const settled = new Set([...(change.kept ?? []).filter(k => k.threadId === threadId).map(k => k.spot),
        ...change.appliedReview.joins.flatMap((_, spot) => replaced.has(key(change.id, spot)) ? [spot] : [])]);
      if ((change.cutReasons ?? []).filter(r => r.check).length > settled.size) return true;
      continue;
    }
    for (const [spot, edit] of (namedTimelineEdits(change) ?? []).entries())
      if (edit.check && !keptHere(change, spot) && !replaced.has(key(change.id, spot))) return true;
  }
  // Doubts this request raised about edits other requests made.
  const flagged = ctx.repos.changes.shared("project_id = ? AND json_extract(json, '$.flags') IS NOT NULL", [projectId]);
  for (const change of flagged) {
    for (const flag of change.flags ?? []) {
      if (ctx.repos.tasks.get(flag.taskId)?.context.threadId !== threadId) continue;
      if (!keptHere(change, flag.spot, flag.at) && !replaced.has(key(change.id, flag.spot))) return true;
    }
  }
  return false;
}

/** Only a rule that waits on the editor can be reworded, declined or approved. */
function requireSuggested(learning: Learning): void {
  if (learning.state === "suggested") return;
  throw conflict("learning_settled", learning.state === "saving" ? "This rule is already being saved."
    : learning.state === "saved" ? "This rule was already approved." : "This rule was already declined.");
}

/**
 * The editor rewords a rule that waits on them. Approve saves it to the skill as they wrote it. A reason it wasn't
 * saved before was about the old wording, so it goes.
 */
export function reviseLearning(ctx: Ctx, learning: Learning, user: User, body: ReviseLearningRequest): Learning {
  requireSuggested(learning);
  if (body.rule === learning.rule) return learning;
  ctx.log(`[learning] ${learning.id} revised`);
  logActivity(ctx, { projectId: learning.projectId, actor: actorFor(user), type: "learning.revised",
    summary: `${user.name} revised the rule ${quote(learning.rule, 120)} to ${quote(body.rule, 120)}`, data: { learningId: learning.id } });
  return save(ctx, { ...learning, rule: body.rule, error: undefined, clarification: undefined });
}

export function declineLearning(ctx: Ctx, learning: Learning, user: User): Learning {
  requireSuggested(learning);
  ctx.log(`[learning] ${learning.id} declined`);
  logActivity(ctx, { projectId: learning.projectId, actor: actorFor(user), type: "learning.declined",
    summary: `${user.name} declined the rule ${quote(learning.rule, 120)}`, data: { learningId: learning.id } });
  return save(ctx, { ...learning, state: "declined", error: undefined, clarification: undefined });
}

function checkedClarification(skill: Skill, { question, choices }: LearningClarification): LearningClarification {
  if (new Set(choices.map(c => plain(c.label))).size !== choices.length)
    throw badRequest("duplicate_answers", "Give each answer a different label.");
  const answers = choices.map(({ label, rule, replaces }) => {
    const passages = quotedFrom(skill, replaces);
    return { label, rule, ...(passages && { replaces: passages }) };
  });
  return { question, choices: answers };
}

/** A question holds just its rule out of the save. The other rules can still go into the same revision. */
export function clarifyLearning(ctx: Ctx, task: Task, skill: Skill, body: ClarifyLearningRequest): Learning {
  const id = savedLearningIds(task)[body.ruleNumber - 1];
  if (!id) throw badRequest("unknown_rule", "Choose a rule number from this save, starting at 1.");
  const learning = ctx.repos.learnings.get(id);
  if (!learning || learning.projectId !== task.projectId || learning.skillId !== skill.id || learning.state !== "saving"
    || !learning.editTaskId || !sameRun(task, ctx.repos.tasks.get(learning.editTaskId) ?? undefined)
    || (task.resultSkillId && (!task.resultLearningIds || task.resultLearningIds.includes(id)))) {
    throw conflict("learning_settled", "This rule is no longer waiting for this save.");
  }
  return save(ctx, { ...learning, clarification: checkedClarification(skill, body) });
}

/**
 * The editor approves a rule, for the skill it was suggested for or another they chose, and the save runs on the
 * model chosen as they approve it. Only the wording and passages the editor chose can replace existing instructions.
 * Text in a failed save's message never authorizes a change.
 */
export function approveLearning(ctx: Ctx, learning: Learning, user: User, body: ApproveLearningRequest = {}): Learning {
  requireSuggested(learning);
  const { skillId, resolution, ...choice } = body;
  const skill = ctx.repos.skills.get(skillId ?? learning.skillId);
  if (!skill) throw notFound("the skill to save this to");
  const runWith = choice.agent ? choice : undefined;
  const sameSkill = skill.id === learning.skillId;
  const clarification = sameSkill ? learning.clarification : undefined;
  if (clarification && !resolution) throw conflict("answer_required", "Choose an answer or reword the rule first.");
  if (resolution && !clarification?.choices.some(c => isDeepStrictEqual(c, resolution)))
    throw conflict("answer_changed", "This answer no longer applies. Check the rule again.");
  const rule = resolution?.rule ?? learning.rule;
  const replaces = resolution ? resolution.replaces : sameSkill ? learning.replaces : undefined;
  if (resolution?.replaces?.length) {
    const says = passagesOf(skill);
    if (resolution.replaces.some(passage => !says(passage)))
      throw conflict("skill_changed", "The instructions changed. Reword the rule or choose another answer.");
  }
  const approved = save(ctx, { ...learning, rule, skillId: skill.id, replaces, state: "saving", approvedBy: actorFor(user), runWith,
    editTaskId: undefined, error: undefined, clarification: undefined });
  ctx.log(`[learning] ${learning.id} approved for ${skill.id}`);
  logActivity(ctx, { projectId: learning.projectId, actor: actorFor(user), type: "learning.approved",
    summary: `${user.name} approved the rule ${quote(rule, 120)} for the skill ${quote(skill.name)}`, data: { learningId: learning.id, skillId: skill.id } });
  startNextSave(ctx, skill.id);
  return ctx.repos.learnings.get(approved.id)!;
}

/**
 * The approved wording, the original request and the passages the editor agreed to replace.
 */
function learningInstruction(ctx: Ctx, learnings: Learning[]): string {
  const project = ctx.repos.projects.header(learnings[0]!.projectId);
  const where = project ? ` “${project.name}”` : "";
  const shown = (learning: Learning) => learning.replaces?.length
    ? `They have approved saving the rule to this skill, shown that it replaces what the skill says here:\n${learning.replaces.map(q => `- “${q}”`).join("\n")}`
    : "They have approved saving the rule to this skill, shown nothing in it that the rule would replace.";
  const [learning] = learnings;
  if (learnings.length === 1) return [
    `Work this standing rule into the skill: “${learning!.rule}”`,
    "",
    `It comes from a request the editor made while editing${where}. They said: “${learning!.said}”`,
    shown(learning!),
  ].join("\n");
  // Rules approved for the skill while none of them had begun saving are saved in one revision, not one after another.
  return [
    `Work these ${learnings.length} standing rules into the skill in one save. Each comes from a request the editor made while editing${where}.`,
    ...learnings.flatMap((l, i) => ["", `## Rule ${i + 1}: “${l.rule}”`, "", `They said: “${l.said}”`, shown(l)]),
  ].join("\n");
}

/** A rule approved without a choice of model (from an older client) is saved on its request's. */
function requestRun(ctx: Ctx, learning: Learning): RunChoice {
  const asked = ctx.repos.tasks.get(learning.taskId);
  const agent = asked && asked.agent !== "api" ? asked.agent : ctx.settings().defaultAgent;
  return { agent, model: asked?.agent === agent ? asked.model : undefined };
}

/** At most this many approved rules go in one save. */
const RULES_PER_SAVE = 10;

/**
 * Start saving the oldest approved learning for this skill, unless the skill is being revised already. The others
 * approved for it in the same project, by the same editor on the same model, go in the same save: saved one after
 * another, each rule waited for every save ahead of it (2026-12-03).
 */
function startNextSave(ctx: Ctx, skillId: string): void {
  const running = latestSkillEdit(ctx, skillId);
  if (running && !FINISHED_TASK.has(running.state)) return;
  const waiting = ctx.repos.learnings.select("state = 'saving' AND json_extract(json, '$.skillId') = ? AND json_extract(json, '$.editTaskId') IS NULL",
    [skillId], "created_at ASC, rowid ASC");
  const [next] = waiting;
  if (!next) return;
  if (!ctx.repos.skills.get(skillId) || !ctx.repos.projects.header(next.projectId) || !next.approvedBy) {
    save(ctx, { ...next, state: "suggested", error: "The skill or the project is gone." });
    return startNextSave(ctx, skillId);
  }
  const choice = JSON.stringify(next.runWith ?? null);
  const batch = waiting.filter(l => l.projectId === next.projectId && l.approvedBy && sameActor(l.approvedBy, next.approvedBy!)
    && JSON.stringify(l.runWith ?? null) === choice).slice(0, RULES_PER_SAVE);
  const run = next.runWith ?? requestRun(ctx, next);
  const task = createTask(ctx, {
    projectId: next.projectId, kind: "skill_edit", agent: run.agent ?? ctx.settings().defaultAgent,
    model: run.model, effort: run.effort, fast: run.fast, serviceTier: run.serviceTier,
    instruction: learningInstruction(ctx, batch),
    context: { skillId, learningId: next.id, ...(batch.length > 1 && { learningIds: batch.map(l => l.id) }) },
    // The save is authorized for whoever approved the rules.
    createdBy: next.approvedBy,
  });
  for (const learning of batch) save(ctx, { ...learning, editTaskId: task.id });
}

const sameActor = (a: NonNullable<Learning["approvedBy"]>, b: NonNullable<Learning["approvedBy"]>) =>
  a.type === b.type && (a.id ?? a.name) === (b.id ?? b.name);

/**
 * A skill edit ended. The learning it was saving is saved once the run saved the skill, however the run ended, or goes
 * back to the editor with why it wasn't. A run cut short and resumed is the same request: when the attempt that carried
 * on saves the skill, the learning is saved.
 */
export function skillEditEnded(ctx: Ctx, task: Task): void {
  if (!isSkillEdit(task) || !task.context.skillId || !FINISHED_TASK.has(task.state)) return;
  // A save of several rules carried the ones it names. One saved before that was recorded carried them all.
  const carried = task.resultLearningIds && new Set(task.resultLearningIds);
  for (const id of savedLearningIds(task)) {
    const learning = ctx.repos.learnings.get(id);
    const saving = learning?.editTaskId ? ctx.repos.tasks.get(learning.editTaskId) : null;
    if (!learning || !sameRun(task, saving ?? undefined)) continue;
    if (task.resultSkillId && (!carried || carried.has(id))) {
      if (learning.state === "saving" || learning.state === "suggested") {
        save(ctx, { ...learning, state: "saved", error: undefined });
        ctx.log(`[learning] ${learning.id} saved by ${task.id}`);
      }
    } else if (learning.state === "saving") {
      const why = task.state === "done" ? task.summary?.trim() || (task.resultSkillId ? "Scarlet saved the other rules and left this one out." : "Scarlet left the skill as it is.")
        : task.state === "cancelled" ? "Saving was stopped." : task.interrupted ? "Saving was interrupted." : task.error?.trim() || "Scarlet couldn’t save it.";
      save(ctx, { ...learning, state: "suggested", error: learning.clarification ? undefined : why });
      ctx.log(`[learning] ${learning.id} not saved by ${task.id} (${task.state})`);
    }
  }
  startNextSave(ctx, task.context.skillId);
}

/**
 * Reconcile approved learnings stuck in `saving` after a crash or restart:
 * if their skill_edit chain already finished without settling them, settle them now;
 * if no edit task was started yet (or it disappeared), kick off the next save for that skill.
 */
export function recoverOrphanedLearnings(ctx: Ctx): void {
  const saving = ctx.repos.learnings.select("state = 'saving'", [], "created_at ASC, rowid ASC");
  if (!saving.length) return;
  const kickSkills = new Set<string>();
  const endedTasks = new Map<string, Task>();
  for (const learning of saving) {
    if (!learning.editTaskId) {
      kickSkills.add(learning.skillId);
      continue;
    }
    let current = ctx.repos.tasks.get(learning.editTaskId);
    if (!current) {
      save(ctx, { ...learning, editTaskId: undefined });
      kickSkills.add(learning.skillId);
      continue;
    }
    // Follow any resumed retry chain to the latest attempt.
    const seen = new Set<string>([current.id]);
    while (current.retryTaskId && !seen.has(current.retryTaskId)) {
      seen.add(current.retryTaskId);
      const next = ctx.repos.tasks.get(current.retryTaskId);
      if (!next) break;
      current = next;
    }
    if (FINISHED_TASK.has(current.state)) {
      endedTasks.set(current.id, current);
    }
  }
  for (const task of endedTasks.values()) {
    skillEditEnded(ctx, task);
  }
  for (const skillId of kickSkills) {
    startNextSave(ctx, skillId);
  }
}
