import { PageCovered } from "../../lib/pageVisibility";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Learning, LearningDecision, LearningResolution } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { clock } from "../../lib/format";
import { isComposing } from "../../lib/hotkeys";
import { clearSentDraft, useMessageDraft } from "../../lib/localChoice";
import { useProjectStore } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import { useAgentAvailability } from "../agent/AgentChip";
import { skillDisplayLabel } from "../agent/skillSuggestions";
import { Icon } from "../ui/primitives";
import { PreferenceSelect } from "../ui/PreferenceSelect";

/** The learnings that still wait: on the editor's call, or on Scarlet while it saves one they approved. */
function openLearnings(learnings: Learning[] | undefined): Learning[] {
  return (learnings ?? []).filter(l => l.state === "suggested" || l.state === "saving");
}

/** The ones that wait on the editor. The simple view marks its menu while there are any. */
export function learningsToReview(learnings: Learning[] | undefined): number {
  return (learnings ?? []).filter(l => l.state === "suggested").length;
}

/** Quotes in a sentence: “a”, “b” and “c”. */
function quoted(passages: string[]): string {
  const marked = passages.map(p => `“${p}”`);
  return marked.length > 1 ? `${marked.slice(0, -1).join(", ")} and ${marked.at(-1)}` : marked[0] ?? "";
}

/**
 * Learnings: rules Scarlet picked up from what the editor asked for or decided, each waiting for their call. Each row
 * shows the rule itself (clicked directly to reword in place) over one quiet footer with the target skill, a folded
 * details toggle (holding what the editor said or decided and any skill passages the rule replaces), Approve, and ×.
 * Nothing is saved without Approve. The list opens wider under the header from the menu and closes on Esc or a press
 * outside it.
 */
export function LearningsPanel({ onClose, focus, onOpenDecision }: { onClose(): void;
  /** The rule to bring into view as the list opens: Review on the line under the request it came from opened it. */
  focus?: string;
  /** Opens a decision a rule came from on the timeline: its cut or edit, or its time. */
  onOpenDecision?(decision: LearningDecision): void }) {
  const learnings = useProjectStore(s => s.current?.learnings);
  const status = useProjectStore(s => s.current?.learningsStatus);
  const list = openLearnings(learnings);
  const panel = useRef<HTMLDivElement>(null);
  const loadSkills = useSkillsStore(s => s.load);
  // With no skills read, no rule has one to pick and none can be approved. That says why, with the way to ask again.
  const skillsError = useSkillsStore(s => s.status === "error" && !s.skills.length ? s.error ?? "" : null);
  // The skills are asked for as the panel opens, unless they're already in. A read that failed earlier, while the
  // engine restarted, is tried again then: without them no rule has a skill to pick, or an Approve that works. It is
  // asked once per opening whatever comes back, so a read that keeps failing isn't asked over and over.
  useEffect(() => { if (useSkillsStore.getState().status !== "ready") void loadSkills(); }, [loadSkills]);

  // The page hands over a new onClose each time it draws, which it does all the while Scarlet works or a file
  // transcribes or caches. The listeners read the latest one, so the panel takes the keyboard only as it opens: taken
  // again on each redraw, it would shut a skill list that's open and pull the keyboard off Approve.
  const covered = useContext(PageCovered);
  const close = useRef(onClose);
  close.current = onClose;
  // A rule being reworded takes Esc first: it puts the rule back as it was, and the list stays open.
  const rewording = useRef<(() => void) | null>(null);
  useEffect(() => {
    panel.current?.focus();
    if (focus) [...panel.current?.querySelectorAll<HTMLElement>("[data-learning]") ?? []].find(row => row.dataset.learning === focus)?.scrollIntoView?.({ block: "nearest" });
  }, []);
  useEffect(() => {
    if (covered) return;
    // The skill picker's list is drawn outside the panel, over the page. A press in it is a press in the panel.
    const press = (e: PointerEvent) => {
      const at = e.target as Element | null;
      if (!panel.current?.contains(at) && !at?.closest?.('[role="listbox"]')) close.current();
    };
    const key = (e: KeyboardEvent) => {
      // While an input method composes, Esc puts its candidates away: the rule being reworded stays as written.
      if (e.key !== "Escape" || isComposing(e) || document.querySelector('[role="listbox"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (rewording.current) rewording.current();
      else close.current();
    };
    document.addEventListener("pointerdown", press);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", press);
      window.removeEventListener("keydown", key, true);
    };
  }, [covered]);

  return <div ref={panel} className="learn-panel" role={covered ? undefined : "dialog"} aria-label="Learnings" tabIndex={-1} data-shortcut-overlay={covered ? undefined : ""}>
    <h2 className="learn-heading">Learnings</h2>
    {list.length > 0 && skillsError !== null && <p className="learn-problem" role="alert">Couldn’t load skills.{skillsError && ` ${skillsError}`}{" "}
      <button type="button" className="simple-link" onClick={() => void loadSkills()}>Retry</button></p>}
    {list.length ? <ol className="learn-list">{list.map(l => <LearningRow key={l.id} learning={l} rewording={rewording} focused={l.id === focus} resumes={!focus || l.id === focus} onOpenDecision={onOpenDecision} />)}</ol>
      : status === "loading" ? <p className="learn-empty" role="status">Loading learnings…</p>
      : status === "error" ? <p className="learn-problem" role="alert">Couldn’t load learnings.{" "}
        <button type="button" className="simple-link" onClick={() => void useProjectStore.getState().loadLearnings()}>Retry</button></p>
      : <div className="learn-empty"><p>Nothing to learn yet.</p>
        <p>When something you ask for reads like a rule, it waits here for you to approve.</p></div>}
  </div>;
}

const DECIDED = { kept: "Kept", rejected: "Rejected", revised: "Revised" } as const;

function LearningRow({ learning, rewording, focused, resumes, onOpenDecision }: { learning: Learning; rewording: { current: (() => void) | null }; focused?: boolean;
  /** Whether a rewording that was never saved opens again with the list. Opened for another rule, the list stays on that one. */
  resumes: boolean;
  onOpenDecision?(decision: LearningDecision): void }) {
  const skills = useSkillsStore(s => s.skills);
  const [skillId, setSkillId] = useState(learning.skillId);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const saving = learning.state === "saving";
  // The rule is saved by the model chosen now, not the one the request it came from ran on.
  const { effective, missing, unavailableReason } = useAgentAvailability("project");
  // Skills are listed by name, as they are everywhere else. The suggested one stays on offer even if it was switched off since.
  const options = skills.filter(s => s.enabled || s.id === learning.skillId)
    .map(s => ({ value: s.id, label: skillDisplayLabel(s) })).sort((a, b) => a.label.localeCompare(b.label));
  const chosen = options.some(o => o.value === skillId) ? skillId : learning.skillId;

  // Clicking the rule turns it into a line the editor rewords in place. Enter or a press elsewhere keeps the new
  // wording, Esc puts it back. The new wording shows at once and is saved behind it; Approve and × wait for that save,
  // so the skill gets the rule as the editor last wrote it.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(learning.rule);
  const [rewritten, setRewritten] = useState<string | null>(null);
  // A choice previews exactly which wording and passages Approve will send. A fresh question needs its own answer.
  const [answer, setAnswer] = useState<LearningResolution>();
  const clarification = !saving && !rewritten && chosen === learning.skillId ? learning.clarification : undefined;
  const resolution = clarification?.choices.find(choice => choice === answer);
  const shownRule = resolution?.rule ?? learning.rule;
  const field = useRef<HTMLTextAreaElement>(null);
  const ruleEl = useRef<HTMLParagraphElement>(null);
  const returnFocus = useRef(false);
  const revised = useRef<Promise<boolean>>(Promise.resolve(true));
  // What the editor wrote is kept until it is saved or put back, so nothing is lost when the list or Scarlet closes
  // and the save fails.
  const wordsKey = `scarlet.learningRule.v1/${learning.id}`;
  const [kept, keepWords] = useMessageDraft(wordsKey);
  const now = useRef({ editing, draft, rule: shownRule });
  now.current = { editing: now.current.editing, draft, rule: shownRule };
  const store = useProjectStore.getState;

  const cancel = useRef(() => {});
  // What the panel's Esc calls while this rule is reworded. It is the same function on every draw, so the row can tell
  // that it is still its own and take it back when the rewording ends: left behind, it would take every later Esc and
  // the list would no longer close on one.
  const [takeEsc] = useState(() => () => cancel.current());
  function finish(keep: boolean) {
    if (!now.current.editing) return;
    now.current.editing = false;
    if (rewording.current === takeEsc) rewording.current = null;
    setEditing(false);
    const words = now.current.draft;
    const rule = words.replace(/\s+/g, " ").trim();
    if (!keep || !rule || rule === now.current.rule) { setDraft(now.current.rule); keepWords(""); return; }
    setAnswer(undefined);
    setRewritten(rule);
    setError("");
    // An Approve pressed while this saves doesn't go ahead if it fails. The next one approves the rule as it shows.
    const attempt: Promise<boolean> = store().reviseLearning(learning.id, rule).then(() => { clearSentDraft(wordsKey, words); return true; }, (err: unknown) => {
      setError(errorMessage(err));
      return false;
    }).finally(() => setRewritten(null));
    revised.current = attempt;
    void attempt.then(ok => { if (!ok && revised.current === attempt) revised.current = Promise.resolve(true); });
  }
  cancel.current = () => { returnFocus.current = true; finish(false); };
  function startRewording() {
    if (saving || busy) return;
    now.current.editing = true;
    rewording.current = takeEsc;
    setDraft(kept || shownRule);
    setEditing(true);
  }
  // Words that were never saved open again in their line. Nothing is sent until the editor presses Enter or elsewhere,
  // so with a question under the rule they stay closed: a press on its answer would save them and take the question away.
  // Those saved as Scarlet closed are the rule by now, and done with.
  useEffect(() => {
    if (kept.replace(/\s+/g, " ").trim() === learning.rule) keepWords("");
    else if (kept && resumes && !clarification && !rewording.current) startRewording();
  }, []);
  useEffect(() => {
    const el = field.current;
    if (editing && el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      return;
    }
    if (!editing && returnFocus.current) {
      returnFocus.current = false;
      ruleEl.current?.focus();
    }
  }, [editing]);
  // The line grows with the rule as it would wrap, so nothing under it moves while the editor types.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight}px`;
  }, [editing, draft]);
  // A press outside closes the list while a rule is being reworded. What the editor wrote is kept, as a press elsewhere in it would.
  useEffect(() => () => {
    if (rewording.current === takeEsc) rewording.current = null;
    if (!now.current.editing) return;
    const words = now.current.draft, rule = words.replace(/\s+/g, " ").trim();
    const done = () => clearSentDraft(wordsKey, words);
    if (rule && rule !== now.current.rule) void store().reviseLearning(learning.id, rule).then(done, () => {});
    else done();
  }, [learning.id, rewording, store]);

  async function decide(run: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await run(); }
    catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }
  const problem = error || (!learning.clarification && learning.error);
  // A short reason stays on its line; a long one folds behind See why.
  const longWhy = !!problem && problem.length > 90;
  const from = learning.learnedFrom?.decisions.length ? learning.learnedFrom : undefined;
  // What it replaces was quoted from the skill it was offered for. Sent to another skill, it replaces none of that.
  const replacesList = chosen === learning.skillId ? (resolution ?? learning).replaces ?? [] : [];
  const replaces = replacesList.length ? quoted(replacesList) : "";
  const skillName = options.find(o => o.value === chosen)?.label;
  const hasSaid = !from && learning.said.trim().length > 0;
  const hasDetails = !!from || hasSaid || replacesList.length > 0;
  const detailsLabel = from
    ? `From ${from.decisions.length} ${from.what}`
    : replacesList.length
      ? `Replaces ${replacesList.length === 1 ? "1 line" : `${replacesList.length} lines`}`
      : "Details";
  const canEdit = !saving && !busy;

  return <li className="learn-item" data-learning={learning.id} aria-current={focused || undefined} aria-busy={saving || undefined}>
    {editing ? <textarea ref={field} className="learn-rule learn-rule-edit" data-save-on-blur="" aria-label="Rule" rows={1} maxLength={280} spellCheck value={draft}
      onChange={e => {
        const words = e.target.value.replace(/[\r\n]+/g, " ");
        setDraft(words);
        keepWords(words);
      }}
      onKeyDown={e => {
        if (e.key !== "Enter" || isComposing(e)) return;
        e.preventDefault();
        returnFocus.current = true;
        finish(true);
      }}
      onBlur={() => finish(true)} />
      : <p ref={ruleEl} className="learn-rule" role={canEdit ? "button" : undefined} tabIndex={canEdit ? 0 : undefined}
          title={canEdit ? "Click to edit" : undefined}
          onClick={canEdit ? startRewording : undefined}
          onKeyDown={canEdit ? e => {
            if ((e.key === "Enter" || e.key === " ") && !isComposing(e)) { e.preventDefault(); startRewording(); }
          } : undefined}>{rewritten ?? shownRule}</p>}
    {clarification && <div className="learn-question" role="group" aria-label={clarification.question}>
      <p>{clarification.question}</p>
      <div className="learn-choices">{clarification.choices.map(choice =>
        <button key={choice.label} type="button" aria-pressed={choice === resolution} disabled={busy}
          onClick={() => { setError(""); keepWords(""); setAnswer(choice); }}>{choice.label}</button>
      )}</div>
    </div>}
    {problem && !saving && (error || !longWhy
      ? <p className="learn-problem" role={error ? "alert" : undefined}>{error ? problem : `Not saved. ${problem}`}</p>
      // A save that changed nothing explains itself at length, in the words of the run that tried. It reads as one
      // quiet line, with the whole explanation folded under it until the editor asks for it.
      : <p className="learn-problem">Not saved.{" "}
        <button type="button" className="learn-from learn-why" aria-expanded={whyOpen} onClick={() => setWhyOpen(o => !o)}>
          See why<Icon name="chevron" size={10} />
        </button>
      </p>)}
    {problem && !saving && !error && longWhy && whyOpen && <div className="learn-details">
      <p className="learn-said">{problem}</p>
    </div>}
    <div className="learn-actions">
      <div className="learn-meta">
        {/* A narrow panel cuts the skill's name short, so the whole name is on hover. */}
        <PreferenceSelect compact label="Skill to save this to" options={options} value={chosen} valueLabel={skillName ?? "Choose a skill"} title={skillName}
          disabled={saving || busy} onChange={id => { setAnswer(undefined); setSkillId(id); }} />
        {hasDetails && (
          <span className="learn-from-item dot-item">
            <span className="dot-sep" aria-hidden="true"> · </span>
            <button type="button" className="learn-from" aria-expanded={detailsOpen} onClick={() => setDetailsOpen(o => !o)}>
              {detailsLabel}<Icon name="chevron" size={10} />
            </button>
          </span>
        )}
      </div>
      <span className="learn-decide">{saving ? <span className="learn-saving working-text" role="status">Saving…</span> : <>
        {/* A skill that was deleted since isn't on offer: the dropdown asks for one, and Approve waits for it. */}
        <button type="button" className="btn-primary" disabled={busy || (!!clarification && !resolution) || !options.some(o => o.value === chosen)}
          onClick={() => void decide(async () => {
            if (missing) throw new Error(unavailableReason);
            if (!await revised.current) return;
            await store().approveLearning(learning.id, { ...effective, skillId: chosen, ...(resolution && { resolution }) });
            keepWords("");
          })}>Approve</button>
        <button type="button" className="edit-card-icon" aria-label="Decline" title="Decline" disabled={busy}
          onClick={() => void decide(async () => { await revised.current; await store().declineLearning(learning.id); keepWords(""); })}><Icon name="x" size={12} /></button>
      </>}</span>
    </div>
    {detailsOpen && hasDetails && <div className="learn-details">
      {from && <ol className="learn-decisions" aria-label={`From ${from.decisions.length} ${from.what}`}>{from.decisions.map(d => {
        const here = d.projectId === learning.projectId && !!onOpenDecision;
        const at = d.time !== undefined ? clock(d.time) : "";
        return <li key={d.id} className="learn-decision">
          {at && (here ? <button type="button" className="learn-decision-time" title={`Open ${d.label} at ${at}`} onClick={() => onOpenDecision!(d)}>{at}</button>
            : <span className="learn-decision-time" title={d.projectId === learning.projectId ? undefined : "In another video"}>{at}</span>)}
          <span className="learn-decision-what">{d.label}{d.note && ` (“${d.note}”)`} · {DECIDED[d.decision]}</span>
        </li>;
      })}</ol>}
      {hasSaid && <p className="learn-said" title={learning.said}><span className="learn-detail-label">You said:</span> “{learning.said}”</p>}
      {replaces && <p className="learn-replaces" title={`Replaces ${replaces}`}><span className="learn-replaces-label">Replaces:</span> {replaces}</p>}
    </div>}
  </li>;
}
