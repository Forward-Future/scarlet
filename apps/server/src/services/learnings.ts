import { ADD_MESSAGE, describeStyleChange, isLearningCheck, isProjectEditTask, isSkillEdit, namedTimelineEdits, newStyleBody, REJECT_MESSAGE, sameRun, savedLearningIds, styleChangeBody, styleChangeSentence, TALKING_TO_YOU, TALKING_TO_YOU_MAX, type ApproveLearningRequest, type Learning, type LearningDecision, type OfferStyleChangeRequest, type ReviseLearningRequest, type RunChoice, type Skill, type StyleChangePart, type StyleGuideRecord, type SuggestLearningRequest, type TaskSkillDraft, type Task, type User } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { stripFrontmatter, type LearningCheckContext } from "@scarlet/mcp/prompt";
import { clock, newId } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { clip } from "../logText.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { flaggedCheckOf } from "./changes/editReviews.js";
import { latestSkillEdit } from "./skills.js";
import { createStyleGuide, findDuplicateStyleGuide, listStyleGuides, updateStyleGuide } from "./styleGuides.js";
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
 *
 * A request never changes the editor's skills, styles or Talking to you itself (2026-12-05): asked to save something
 * there, it offers it here. A rule for a skill or for Talking to you is offered as a check's is, and a change to a style
 * is offered whole, as the style tool would have saved it, with what it does read from the change. Approving a rule for
 * Talking to you puts it there as it reads, and approving a style's change saves it into the style as it is then.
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
  const hosts = ctx.repos.hosts.select();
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
  return true;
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
    if (!words || words === REJECT_MESSAGE || words === ADD_MESSAGE || ONLY_A_SKILL.test(words) || !enabledSkills(ctx).length) return;
    if (assistantUnavailableForLearning(ctx, task.agent, task.model)) return;
    return createTask(ctx, {
      projectId: task.projectId, kind: "learning_check", agent: task.agent, model: task.model, fast: task.fast,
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

/** A decision as a check reads it: what it was about, what Scarlet measured, which skills made it and when it was made. */
interface Decided extends LearningDecision { at: string; details: string[]; changeId?: string }

const seconds = (s: number) => `${s < 10 ? s.toFixed(2) : s.toFixed(1)} s`;
const LIVE_PROJECT = "project_id IN (SELECT id FROM projects WHERE deleted_at IS NULL)";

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
function recentDecisions(ctx: Ctx, limit: number): Decided[] {
  const out: Decided[] = [];
  const recent = (where: string) => ctx.repos.changes.select(`${LIVE_PROJECT} AND ${where}`, [],
    `json_extract(json, '$.updatedAt') DESC, rowid DESC LIMIT ${DECISION_CHANGES}`);
  const named = new Map<string, Change["timelineEdits"]>();
  const edits = (change: Change) => {
    if (!named.has(change.id)) named.set(change.id, namedTimelineEdits(change));
    return named.get(change.id);
  };
  for (const change of recent("json_extract(json, '$.kept') IS NOT NULL")) {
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
  for (const rejection of recent("json_extract(json, '$.rejects') = 1")) {
    for (const edit of rejection.timelineEdits ?? []) {
      if (!edit.replaces) continue;
      const made = ctx.repos.changes.get(edit.replaces.changeId);
      const was = made && edits(made)?.[edit.replaces.spot];
      out.push({ id: `rejected:${edit.replaces.changeId}:${edit.replaces.spot}`, decision: "rejected", label: was?.label ?? edit.label,
        projectId: rejection.projectId, threadId: rejection.threadId ?? made?.threadId, ref: edit.replaces, time: edit.range.start,
        at: rejection.createdAt ?? rejection.updatedAt ?? "", changeId: edit.replaces.changeId, details: editDetails(was || undefined) });
    }
  }
  for (const pass of recent("state = 'approved' AND json_extract(json, '$.cutChoices') IS NOT NULL")) {
    for (const choice of pass.cutChoices ?? []) {
      const assessed = pass.cutAssessments?.find(a => a.index === choice.index);
      const staged = pass.cutReasons?.find(r => r.start < choice.end && r.end > choice.start);
      const joined = choice.choice === "cut" ? pass.appliedReview?.joins.findIndex(j => j.reviewIndex === choice.index) ?? -1 : -1;
      out.push({ id: `call:${pass.id}:${choice.index}`, decision: choice.choice === "cut" ? "kept" : "rejected",
        label: assessed?.summary ?? staged?.summary ?? `Cut ${seconds(choice.end - choice.start)}`, projectId: pass.projectId, threadId: pass.threadId,
        ...(joined >= 0 && { ref: { changeId: pass.id, spot: joined } }), time: joined >= 0 ? pass.appliedReview!.joins[joined]!.at : choice.start,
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
  for (const task of revisions) {
    const c = task.context;
    const spot = c.editIndex ?? c.cutIndex;
    const made = ctx.repos.changes.get(c.changeId!);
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
function skillsBehind(ctx: Ctx, changeId: string | undefined): string[] {
  const change = changeId ? ctx.repos.changes.get(changeId) : null;
  let maker = change?.taskId ? ctx.repos.tasks.get(change.taskId) : null;
  // A pass resumed or continued keeps the skills of the request that started it.
  for (let hops = 0; maker && !maker.context.skillIds?.length && hops < 5; hops++) {
    const root = maker.resumeRootId ?? maker.context.threadId;
    maker = root && root !== maker.id ? ctx.repos.tasks.get(root) : null;
  }
  return maker?.context.skillIds ?? [];
}

/** What a learning check is shown: the request, what it was about, the editor's skills and the rules already offered. */
export function learningCheckContext(ctx: Ctx, check: Task): LearningCheckContext {
  const asked = check.context.checksTaskId ? ctx.repos.tasks.get(check.context.checksTaskId) : null;
  if (!asked || asked.projectId !== check.projectId) throw notFound("the request this check reads");
  const skills = enabledSkills(ctx);
  const named = (id: string) => ctx.repos.skills.get(id)?.name ?? "a skill since deleted";
  const aimedAt = (task: Task) => {
    const c = task.context;
    const kind = c.cutIndex !== undefined ? "cut" : c.editIndex !== undefined ? "edit" : c.changeId ? "edit" : undefined;
    const makers = kind ? skillsBehind(ctx, c.changeId).map(named) : [];
    return { kind, makers };
  };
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
  const earlier = ctx.repos.tasks.select("kind IN ('edit', 'note', 'revise') AND json_extract(json, '$.createdBy.type') = 'human' AND json_extract(json, '$.resumeRootId') IS NULL AND rowid < (SELECT rowid FROM tasks WHERE id = ?)",
    [asked.id], `created_at DESC, rowid DESC LIMIT ${RECENT_REQUESTS * 3}`)
    .filter(t => !ONLY_A_SKILL.test(wordsOf(t))).slice(0, RECENT_REQUESTS).reverse()
    .map(t => {
      const { kind, makers } = aimedAt(t);
      return { said: clip(wordsOf(t), 400), ...(kind && { about: `${kind === "cut" ? "a cut" : "an edit"} ${makers.length ? makers.join(", ") : "Scarlet"} made` }),
        ...(t.projectId !== asked.projectId && { elsewhere: true }) };
    });
  // A rule the editor declined is listed too, so it isn't offered again in other words.
  // One the editor approved whose save failed before they dismissed it wasn't declined on its merits.
  // A style's change a request offered isn't a rule, and isn't listed.
  const rules = ctx.repos.learnings.select("json_extract(json, '$.style') IS NULL", [], `created_at DESC, rowid DESC LIMIT ${KNOWN_RULES}`).reverse()
    .filter(l => !(l.state === "declined" && l.approvedBy))
    .map(l => ({ rule: l.rule, skill: l.talkingToYou ? TALKING_TO_YOU : l.skillId ? named(l.skillId) : "a skill since deleted", state: l.state === "saved" ? "saved" as const : l.state === "declined" ? "declined" as const : "offered" as const }));
  const offered = rulesFromDecisions(ctx);
  const decided = recentDecisions(ctx, RECENT_DECISIONS).reverse().map(d => {
    const madeBy = d.changeId ? skillsBehind(ctx, d.changeId).map(named) : [];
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

/** A skill's description and instructions as they read, to find a quoted passage in. */
const skillText = (skill: Skill) => plain(skill.description + "\n" + stripFrontmatter(skill.content));

/**
 * What the skill already says that a rule would change, as the check quoted it. Each passage must be in the skill, so
 * the editor reads the skill's words and not the model's account of them; one that isn't is sent back to be quoted.
 */
function quotedFrom(skill: Skill, quotes: string[] | undefined): string[] | undefined {
  const text = skillText(skill);
  const kept: string[] = [];
  for (const quote of quotes ?? []) {
    const at = plain(quote);
    if (!at) continue;
    if (!text.includes(at)) throw badRequest("not_in_skill", `“${clip(quote, 100)}” isn’t in ${skill.name} word for word. Quote each passage as the skill has it, one stretch of text each, or leave it out.`);
    if (!kept.some(k => plain(k).includes(at))) kept.push(quote);
  }
  return kept.length ? kept : undefined;
}

const QUOTE_PUNCT = new Set([",", ";", ":", ".", "(", ")", "-", "–", "—", "/", "&"]);
const QUOTE_CONJ = new Set(["and", "or"]);

/**
 * An approved quotation may be removed whole, kept verbatim, or trimmed to keep its surviving words in order
 * (for example trimming ", and tactile SFX" from a list and shifting the existing "and" before the last item).
 * No words outside the quotation may be introduced.
 */
function isTrimmedQuote(quote: string[], slice: string[]): boolean {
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
  if (words.length === 0) return slice.length <= 1;
  const qAnd = quote.filter(t => t === "and" || t === "&").length;
  const qOr = quote.filter(t => t === "or").length;
  const sAnd = words.filter(t => t === "and").length;
  const sOr = words.filter(t => t === "or").length;
  if (sAnd > qAnd || sOr > qOr) return false;
  const qContent = quote.filter(t => !QUOTE_PUNCT.has(t) && !QUOTE_CONJ.has(t));
  const sContent = words.filter(t => !QUOTE_CONJ.has(t));
  if (sContent.length === 0) return false;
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
  const tokens = (value: string): string[] => plain(value.replace(/^[ \t]*(?:#{1,6}|[-*+]|\d+[.)]|>)[ \t]+/gm, ""))
    .match(/[\p{L}\p{M}\p{N}]+|[^\s]/gu) ?? [];
  const at = (source: string[], index: number, passage: string[]) =>
    index + passage.length <= source.length && passage.every((word, j) => source[index + j] === word);
  const revisedText = tokens(draft.instructions);
  const holds = (rule: string[]) => rule.length > 0 && revisedText.some((_, i) => at(revisedText, i, rule));
  const carried = approved.filter(learning => holds(tokens(learning.rule)));
  const quotes = carried.flatMap(learning => learning.replaces ?? []).map(tokens).filter(q => q.length).sort((a, b) => b.length - a.length);
  const rules = carried.map(learning => tokens(learning.rule));

  function matchesWithoutRule(fixed: string[][], quotedSpans: string[][], revised: string[]): boolean {
    const memo = new Map<string, boolean>();
    const canMatch = (j: number, pos: number, skipFirst: boolean): boolean => {
      const key = `${j}:${pos}:${skipFirst ? 1 : 0}`;
      const cached = memo.get(key);
      if (cached !== undefined) return cached;
      const f = skipFirst ? fixed[j]!.slice(1) : fixed[j]!;
      let ok = false;
      if (j === quotedSpans.length) {
        ok = pos + f.length === revised.length && at(revised, pos, f);
      } else {
        const q = quotedSpans[j]!;
        // Normal branch: unquoted run matches verbatim, approved quotation is removed, kept, or trimmed.
        if (at(revised, pos, f)) {
          const afterF = pos + f.length;
          const maxNext = Math.min(revised.length, afterF + q.length);
          for (let nextPos = afterF; nextPos <= maxNext; nextPos++) {
            if (isTrimmedQuote(q, revised.slice(afterF, nextPos)) && canMatch(j + 1, nextPos, false)) {
              ok = true;
              break;
            }
          }
        }
        // Seam cleanup when a quoted passage is removed whole: drop empty "()" or a dangling "," / ";" right before it.
        if (!ok && f.length > 0) {
          const last = f.at(-1);
          const fTrim = f.slice(0, -1);
          if (last === "(" && fixed[j + 1]![0] === ")" && at(revised, pos, fTrim) && canMatch(j + 1, pos + fTrim.length, true)) {
            ok = true;
          } else if ((last === "," || last === ";") && at(revised, pos, fTrim) && canMatch(j + 1, pos + fTrim.length, false)) {
            ok = true;
          }
        }
      }
      memo.set(key, ok);
      return ok;
    };
    return canMatch(0, 0, false);
  }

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

    // Each rule is taken out where it was put in, or left where the skill said it already, before the rest is compared.
    const withoutRules = (text: string[], k: number): boolean => {
      if (k === insertRules.length) return matchesWithoutRule(fixed, quotedSpans, text);
      const rule = insertRules[k]!;
      for (let i = 0; i <= text.length - rule.length; i++) {
        if (!at(text, i, rule)) continue;
        const ends = [i + rule.length];
        // A sentence can share an existing full stop, or supply one for a rule the editor typed without punctuation.
        if (rule.at(-1) === ".") ends.push(i + rule.length - 1);
        else if (text[i + rule.length] === ".") ends.push(i + rule.length + 1);
        for (const end of ends) {
          if (withoutRules(text.slice(0, i).concat(text.slice(end)), k + 1)) return true;
        }
      }
      return withoutRules(text, k + 1);
    };
    return withoutRules(revised, 0);
  }

  if (rules.length && matches(tokens(skill.description), tokens(draft.description), [])
      && matches(tokens(stripFrontmatter(skill.content)), revisedText, rules)) return carried;
  throw conflict("unapproved_skill_rewrite",
    "Save the rule in the editor’s approved wording, keeping the rest of the skill except for approved quotations (which may be removed or trimmed). Save it with edits, so everything you don’t name stays word for word as it is. If another passage must change, quote it in your closing message for the editor to approve. If the rule needs different wording, ask the editor to reword it in Learnings.");
}

/** A rule normalized for duplicate checks: ignores case, quote styles, whitespace and trailing punctuation. */
const ruleKey = (text: string) => plain(text).replace(/[.!?]+$/, "").trim();

/** An earlier rule for the same skill that comes from some of the same decisions, as the offer's result reports it. */
export interface LearningOverlap { rule: string; state: Learning["state"]; shared: number; of: number }

/**
 * A learning check offers a rule from the request it reads; the rule is that request's, with the editor's words and
 * what the skill already says that it would change. A request offers one too, for a skill or for Talking to you, when
 * the editor asked it to save something there: a check leaves that to the request, which saw what it made, and since
 * 2026-12-05 the request offers it rather than saving it. Offering the same rule again returns the first offer. How
 * many rules the request already offered, and which rules for the skill come from some of the same decisions, are
 * reported with the offer: whether it says something new is the model's call, and the editor's when they review it.
 */
export function suggestLearning(ctx: Ctx, from: Task, body: SuggestLearningRequest):
  { learning: Learning; skill?: Skill; alsoOffered?: number; overlaps?: LearningOverlap[] } {
  const check = isLearningCheck(from);
  if (!check && !isProjectEditTask(from))
    throw conflict("not_a_check", "Rules are offered by the check that reads each request, or by the request the editor asked to save one.");
  if (FINISHED_TASK.has(from.state)) throw conflict("task_finished", `task is already ${from.state}`);
  const task = check ? from.context.checksTaskId ? ctx.repos.tasks.get(from.context.checksTaskId) : null : from;
  if (!task || task.projectId !== from.projectId) throw notFound("the request this check reads");
  if (body.talkingToYou && body.skill) throw badRequest("two_targets", "Offer the rule for a skill or for Talking to you, not both.");
  if (body.talkingToYou) {
    if (check) throw badRequest("skills_only", "A check offers rules for skills. Talking to you is offered by the request the editor asked to change it.");
    return suggestForTalkingToYou(ctx, task, body);
  }
  if (!body.skill) throw badRequest("no_skill", "Name the skill the rule belongs in, or give talkingToYou for how Scarlet writes to the editor.");
  const skills = enabledSkills(ctx);
  const skill = skills.find(s => s.id === body.skill) ?? skills.find(s => s.name === body.skill);
  if (!skill) throw notFound(`a skill named "${body.skill}". Use skills_list to find the editor's skills`);
  const replaces = quotedFrom(skill, body.replaces);
  // The editor's decline stands: a check doesn't put the same rule to them again for the same skill. They may ask a
  // request for it again themselves. If they had approved it and dismissed it only after saving failed, a check may
  // offer it again.
  const rule = ruleKey(body.rule);
  const forSkill = ctx.repos.learnings.select("json_extract(json, '$.skillId') = ?", [skill.id]);
  if (check && forSkill.some(l => l.state === "declined" && !l.approvedBy && ruleKey(l.rule) === rule))
    throw conflict("declined", `The editor declined this rule for ${skill.name}. Don’t offer it again.`);
  const same = ctx.repos.learnings.select("project_id = ? AND json_extract(json, '$.taskId') = ?", [task.projectId, task.id])
    .find(l => ruleKey(l.rule) === rule && !(l.state === "declined" && l.approvedBy));
  if (same) return { learning: same, ...(same.skillId && { skill: ctx.repos.skills.get(same.skillId) ?? skill }) };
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
    ...(learnedFrom && { learnedFrom }), ...(replaces && { replaces }), state: "suggested", createdAt: now(),
  });
  ctx.log(`[learning] ${learning.id} suggested by ${from.id} from ${task.id} for ${skill.id}${replaces ? `, replacing ${replaces.length} passage${replaces.length === 1 ? "" : "s"}` : ""}` +
    `${learnedFrom ? `, from ${learnedFrom.decisions.length} decision${learnedFrom.decisions.length === 1 ? "" : "s"}` : ""}` +
    `${overlaps.length ? `, sharing decisions with ${overlaps.length} earlier rule${overlaps.length === 1 ? "" : "s"}` : ""}`);
  return { learning, skill, ...(alsoOffered && { alsoOffered }), ...(overlaps.length && { overlaps }) };
}

/** Talking to you as the editor wrote it. */
const talkingToYou = (ctx: Ctx) => ctx.settings().talkingToYou ?? "";

/**
 * What Talking to you already says that a line would change, as the request quoted it. Approving the line puts it in
 * place of these, word for word, so each must be there as written; one that isn't is sent back to be quoted.
 */
function quotedFromTalkingToYou(words: string, quotes: string[] | undefined): string[] | undefined {
  const kept: string[] = [];
  for (const quote of quotes ?? []) {
    const at = quote.trim();
    if (!at) continue;
    if (!words.includes(at)) throw badRequest("not_in_talking_to_you", `“${clip(quote, 100)}” isn’t in Talking to you word for word. Quote each passage as it is written, one stretch of text each, or leave it out.`);
    if (!kept.some(k => k.includes(at))) kept.push(at);
  }
  return kept.length ? kept : undefined;
}

/** A request offers a line for Talking to you, with what it already says that the line would replace. */
function suggestForTalkingToYou(ctx: Ctx, task: Task, body: SuggestLearningRequest): { learning: Learning; alsoOffered?: number } {
  const words = talkingToYou(ctx);
  const replaces = quotedFromTalkingToYou(words, body.replaces);
  const rule = ruleKey(body.rule);
  const forIt = ctx.repos.learnings.select("json_extract(json, '$.talkingToYou') = 1", []);
  const same = forIt.find(l => l.taskId === task.id && ruleKey(l.rule) === rule && !(l.state === "declined" && l.approvedBy));
  if (same) return { learning: same };
  if (!replaces && plain(words).includes(rule)) throw conflict("already_said", "Talking to you already says this. Don’t offer it again.");
  if (forIt.some(l => (l.state === "suggested" || l.state === "saving") && ruleKey(l.rule) === rule))
    throw conflict("already_offered", "This line already waits for the editor in Learnings. Don’t offer it again.");
  const alsoOffered = ctx.repos.learnings.count("project_id = ? AND state = 'suggested' AND json_extract(json, '$.taskId') = ?", [task.projectId, task.id]);
  const learning = save(ctx, {
    id: newId("lrn"), projectId: task.projectId, rule: body.rule, said: wordsOf(task), taskId: task.id, talkingToYou: true,
    ...(replaces && { replaces }), state: "suggested", createdAt: now(),
  });
  ctx.log(`[learning] ${learning.id} suggested by ${task.id} for Talking to you${replaces ? `, replacing ${replaces.length} passage${replaces.length === 1 ? "" : "s"}` : ""}`);
  return { learning, ...(alsoOffered && { alsoOffered }) };
}

/** A style by id, or by its name with or without @. */
function findStyle(ctx: Ctx, idOrName: string): StyleGuideRecord | undefined {
  const token = idOrName.trim().replace(/^@+/, "");
  return ctx.repos.styleGuides.get(token) ?? listStyleGuides(ctx).find(g => g.name.toLowerCase() === token.toLowerCase());
}

/**
 * A request offers a change to one of the editor's styles, or a new style, as the style tool would have saved it. It
 * waits in Learnings with what it does, one part each, read from the change itself, and a sentence of those parts as
 * its rule. The same change offered twice by one request is the first offer.
 */
export function offerStyleChange(ctx: Ctx, task: Task, body: OfferStyleChangeRequest): Learning {
  if (!isProjectEditTask(task)) throw conflict("not_a_request", "Only a request the editor made offers a change to their styles.");
  if (FINISHED_TASK.has(task.state)) throw conflict("task_finished", `task is already ${task.state}`);
  let guide: StyleGuideRecord | undefined;
  let parts: StyleChangePart[];
  let name: string;
  if (body.styleGuideId) {
    guide = findStyle(ctx, body.styleGuideId);
    if (!guide) throw notFound(`a style "@${body.styleGuideId.replace(/^@+/, "")}". style_guide_get lists the editor's styles`);
    const merged = styleChangeBody(guide, body.change);
    if ("error" in merged) throw badRequest("invalid_style_change", merged.error);
    name = guide.name;
    parts = describeStyleChange(guide, name, merged.body);
  } else {
    if (!body.name) throw badRequest("no_style", "Name the style to change (styleGuideId), or a new style's name.");
    if (findDuplicateStyleGuide(ctx, body.name)) throw conflict("style_guide_exists", `A style named @${body.name} already exists. Offer the change to it by its name.`);
    const made = newStyleBody(body.name, body.change);
    if ("error" in made) throw badRequest("invalid_style_change", made.error);
    name = body.name;
    parts = describeStyleChange(undefined, name, made.body);
  }
  if (!parts.length || (!guide && parts.length === 1 && !Object.keys(body.change).length))
    throw badRequest("nothing_to_save", `@${name} already has all of that, so there's nothing to offer.`);
  const key = JSON.stringify(body.change);
  const same = ctx.repos.learnings.select("project_id = ? AND state = 'suggested' AND json_extract(json, '$.taskId') = ?", [task.projectId, task.id])
    .find(l => l.style && (l.style.styleGuideId ?? `@${l.style.name}`) === (guide?.id ?? `@${name}`) && JSON.stringify(l.style.change) === key);
  if (same) return same;
  const learning = save(ctx, {
    id: newId("lrn"), projectId: task.projectId, rule: styleChangeSentence(parts), said: wordsOf(task), taskId: task.id,
    style: { ...(guide && { styleGuideId: guide.id }), name, change: body.change, parts }, state: "suggested", createdAt: now(),
  });
  ctx.log(`[learning] ${learning.id} offered by ${task.id} for the style ${guide ? guide.id : `@${name} (new)`}, ${parts.length} part${parts.length === 1 ? "" : "s"}`);
  return learning;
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
    const { at: _at, details: _details, changeId: _changeId, ...decision } = found;
    decisions.push(decision);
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
    if (!project || project.editingPaused || !ctx.settings().learningChecks || !enabledSkills(ctx).length) return;
    const asked = ctx.repos.tasks.get(threadId);
    if (!asked || asked.projectId !== projectId || !editsDialogue(asked.kind) || asked.createdBy.type !== "human") return;
    // The editor's own requests: a hand-off shares the thread, and runs on the model a kind of work was given to, not the chat's.
    const latest = ctx.repos.tasks.select("project_id = ? AND json_extract(json, '$.context.threadId') = ? AND kind IN ('edit', 'note', 'revise') AND json_extract(json, '$.createdBy.type') = 'human'",
      [projectId, threadId], "created_at DESC, rowid DESC LIMIT 1")[0] ?? asked;
    if (latest.agent === "api" || threadWaitsOnEditor(ctx, projectId, threadId)) return;
    if (assistantUnavailableForLearning(ctx, latest.agent, latest.model)) return;
    if (ctx.repos.tasks.count("kind = 'learning_check' AND state = 'queued'")) return;
    const check = createTask(ctx, {
      projectId, kind: "learning_check", agent: latest.agent, model: latest.model, fast: latest.fast,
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
  if (ctx.repos.tasks.count(`project_id = ? AND json_extract(json, '$.context.threadId') = ? AND kind IN ('edit', 'note', 'revise')
    AND state NOT IN (${[...FINISHED_TASK].map(s => `'${s}'`).join(",")})`, [projectId, threadId])) return true;
  const changes = ctx.repos.changes.select("project_id = ? AND json_extract(json, '$.threadId') = ?", [projectId, threadId]);
  if (changes.some(c => c.state === "ready" || c.state === "revising")) return true;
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
  const flagged = ctx.repos.changes.select("project_id = ? AND json_extract(json, '$.flags') IS NOT NULL", [projectId]);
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
  // A style's change is what the request made, and its words say what that is: reworded, they'd say something else.
  if (learning.style) throw conflict("style_offer", "A change to a style is saved as Scarlet made it. Decline it and ask Scarlet for another.");
  if (body.rule === learning.rule) return learning;
  ctx.log(`[learning] ${learning.id} revised`);
  logActivity(ctx, { projectId: learning.projectId, actor: actorFor(user), type: "learning.revised",
    summary: `${user.name} revised the rule ${quote(learning.rule, 120)} to ${quote(body.rule, 120)}`, data: { learningId: learning.id } });
  return save(ctx, { ...learning, rule: body.rule, error: undefined });
}

export function declineLearning(ctx: Ctx, learning: Learning, user: User): Learning {
  requireSuggested(learning);
  ctx.log(`[learning] ${learning.id} declined`);
  logActivity(ctx, { projectId: learning.projectId, actor: actorFor(user), type: "learning.declined",
    summary: `${user.name} declined the rule ${quote(learning.rule, 120)}`, data: { learningId: learning.id } });
  return save(ctx, { ...learning, state: "declined", error: undefined });
}

/**
 * The editor approves a rule, for the skill it was suggested for or another they chose, and the save runs on the
 * model chosen as they approve it. The request the rule came from may have run on a model they have since left. What
 * the rule replaces was quoted from the skill it was offered for, so it goes when they choose another. Approving
 * again after a save that changed nothing, they have read why, and the next save is told so.
 */
export function approveLearning(ctx: Ctx, learning: Learning, user: User, body: ApproveLearningRequest = {}): Learning {
  requireSuggested(learning);
  const { skillId, talkingToYou: toTalkingToYou, ...choice } = body;
  if (learning.style) return saveStyleOffer(ctx, learning, user);
  // What a rule replaces was quoted from where it was offered for, so it goes when the editor chooses another place.
  if (toTalkingToYou || (!skillId && learning.talkingToYou)) return saveToTalkingToYou(ctx, learning, user, learning.talkingToYou ? learning.replaces ?? [] : []);
  const skill = skillId ?? learning.skillId ? ctx.repos.skills.get(skillId ?? learning.skillId!) : null;
  if (!skill) throw notFound("the skill to save this to");
  const runWith = choice.agent ? choice : undefined;
  // On a repeat approval the editor has also seen the passages quoted in the previous save's closing message.
  const shown = [...(learning.error ?? "").matchAll(/“([^”]+)”|"([^"]+)"/g)].map(match => match[1] ?? match[2]!);
  const current = skillText(skill);
  const replaces = skill.id === learning.skillId
    ? [...new Set([...(learning.replaces ?? []), ...shown.filter(passage => current.includes(plain(passage)))])]
    : [];
  const approved = save(ctx, { ...learning, skillId: skill.id, talkingToYou: undefined, replaces: replaces.length ? replaces : undefined, state: "saving", approvedBy: actorFor(user), runWith, editTaskId: undefined,
    error: undefined, approvedAfter: learning.error });
  ctx.log(`[learning] ${learning.id} approved for ${skill.id}`);
  logActivity(ctx, { projectId: learning.projectId, actor: actorFor(user), type: "learning.approved",
    summary: `${user.name} approved the rule ${quote(learning.rule, 120)} for the skill ${quote(skill.name)}`, data: { learningId: learning.id, skillId: skill.id } });
  startNextSave(ctx, skill.id);
  return ctx.repos.learnings.get(approved.id)!;
}

/** Talking to you with a line put where the quoted passages were, or after what it says, tidied of the gaps they leave. */
function withLine(words: string, line: string, quotes: readonly string[]): string {
  if (!quotes.length) return [words.trim(), line].filter(Boolean).join("\n");
  const [first, ...rest] = quotes;
  let next = words.replace(first!, () => line);
  for (const passage of rest) next = next.replace(passage, "");
  return next.split("\n").map(l => l.replace(/[ \t]{2,}/g, " ").trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * The editor approves a line for Talking to you: it goes there at once, as they last worded it, in place of what they
 * were shown it replaces, or after what Talking to you says. Nothing runs, so it is saved as they approve it.
 */
function saveToTalkingToYou(ctx: Ctx, learning: Learning, user: User, quotes: readonly string[]): Learning {
  const words = talkingToYou(ctx);
  const gone = quotes.find(passage => !words.includes(passage));
  if (gone) throw conflict("talking_to_you_changed", `Talking to you no longer says “${clip(gone, 80)}”. Decline this and ask again.`);
  const next = withLine(words, learning.rule, quotes);
  if (next.length > TALKING_TO_YOU_MAX)
    throw conflict("talking_to_you_full", `Talking to you would run past ${TALKING_TO_YOU_MAX} characters. Shorten it in Settings, then approve again.`);
  ctx.repos.settings.update({ talkingToYou: next });
  const saved = save(ctx, { ...learning, skillId: undefined, talkingToYou: true, replaces: quotes.length ? [...quotes] : undefined, state: "saved",
    approvedBy: actorFor(user), runWith: undefined, editTaskId: undefined, error: undefined });
  ctx.log(`[learning] ${learning.id} approved and saved to Talking to you`);
  logActivity(ctx, { projectId: learning.projectId, actor: actorFor(user), type: "learning.approved",
    summary: `${user.name} approved the rule ${quote(learning.rule, 120)} for Talking to you`, data: { learningId: learning.id } });
  return saved;
}

/**
 * The editor approves a change a request offered to one of their styles: it is saved at once, merged into the style
 * as it is now, or the new style is made. A style deleted since, or changed so the change no longer fits it (an item
 * it takes out already gone, a file it uses removed), saves nothing and says so.
 */
function saveStyleOffer(ctx: Ctx, learning: Learning, user: User): Learning {
  const offer = learning.style!;
  const madeBy = ctx.repos.tasks.get(learning.taskId);
  const author = madeBy ? { type: "agent" as const, id: madeBy.agent, name: madeBy.agent, ...(madeBy.model && { model: madeBy.model }) } : undefined;
  let guide: StyleGuideRecord;
  if (offer.styleGuideId) {
    const current = ctx.repos.styleGuides.get(offer.styleGuideId);
    if (!current) throw conflict("style_gone", `The style @${offer.name} was deleted, so there’s nothing to save this to.`);
    const merged = styleChangeBody(current, offer.change);
    if ("error" in merged) throw conflict("style_changed", `@${current.name} changed after Scarlet offered this, so it can’t be saved as it was. Decline it and ask Scarlet again.`);
    guide = updateStyleGuide(ctx, user, current, merged.body, author ? { author } : {});
  } else {
    const made = newStyleBody(offer.name, offer.change);
    if ("error" in made) throw conflict("style_changed", "This style can’t be made as it was offered. Decline it and ask Scarlet again.");
    guide = createStyleGuide(ctx, user, made.body);
  }
  const saved = save(ctx, { ...learning, style: { ...offer, styleGuideId: guide.id }, state: "saved", approvedBy: actorFor(user), error: undefined });
  ctx.log(`[learning] ${learning.id} approved and saved to the style ${guide.id}`);
  logActivity(ctx, { projectId: learning.projectId, actor: actorFor(user), type: "learning.approved",
    summary: `${user.name} approved saving ${quote(learning.rule, 120)} to the style ${quote("@" + guide.name)}`, data: { learningId: learning.id, styleGuideId: guide.id } });
  return saved;
}

/**
 * What the agent revising the skill is told: the rule, the editor's words it came from, what in the skill they were
 * shown it would replace, and why the last save changed nothing when they approved again after reading it.
 */
function learningInstruction(ctx: Ctx, learnings: Learning[]): string {
  const project = ctx.repos.projects.header(learnings[0]!.projectId);
  const where = project ? ` “${project.name}”` : "";
  const shown = (learning: Learning) => learning.replaces?.length
    ? `They have approved saving the rule to this skill, shown that it replaces what the skill says here:\n${learning.replaces.map(q => `- “${q}”`).join("\n")}`
    : "They have approved saving the rule to this skill, shown nothing in it that the rule would replace.";
  const again = (learning: Learning) => learning.approvedAfter
    ? [`The last attempt to save it changed nothing and said: “${learning.approvedAfter}” They read that and approved again.`] : [];
  const [learning] = learnings;
  if (learnings.length === 1) return [
    `Work this standing rule into the skill: “${learning!.rule}”`,
    "",
    `It comes from a request the editor made while editing${where}. They said: “${learning!.said}”`,
    shown(learning!),
    ...(learning!.approvedAfter ? ["", ...again(learning!)] : []),
  ].join("\n");
  // Rules approved for the skill while none of them had begun saving are saved in one revision, not one after another.
  return [
    `Work these ${learnings.length} standing rules into the skill in one save. Each comes from a request the editor made while editing${where}.`,
    ...learnings.flatMap((l, i) => ["", `## Rule ${i + 1}: “${l.rule}”`, "", `They said: “${l.said}”`, shown(l), ...again(l)]),
    "",
    "Save every rule that fits as approved. One that can't be saved without changing something they weren't shown, or that the skill already says, stays out of the save: say why in your closing words, quoting the passage, and it goes back to them beside the rule.",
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
      save(ctx, { ...learning, state: "suggested", error: why });
      ctx.log(`[learning] ${learning.id} not saved by ${task.id} (${task.state})`);
    }
  }
  startNextSave(ctx, task.context.skillId);
}
