import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Learning, ShotOffer, Task } from "@scarlet/shared";
import { useAgentAvailability } from "../../components/agent/AgentChip";
import { skillDisplayLabel } from "../../components/agent/skillSuggestions";
import { Icon } from "../../components/ui/primitives";
import { ImagePreviewModal } from "../../components/ui/ImagePreviewModal";
import { api, errorMessage } from "../../lib/client";
import { requestRoots } from "../../lib/requestRuns";
import { LINGER_MS } from "../../lib/reviewTabs";
import { runIsActive } from "../../lib/taskRun";
import { useProjectStore } from "../../stores/project";
import { useSkillsStore } from "../../stores/skills";
import type { RailStore, RailView, UnifiedRailRow } from "./railStore";
import "./fromNowOn.css";

/** What one request left to keep for every video: a look, asked about by its picture, or a rule in the editor's words. */
export type FromNowOnItem = { id: string; taskId: string; task?: Task } & ({ offer: ShotOffer; learning?: undefined } | { learning: Learning; offer?: undefined });

const NONE: readonly Task[] = [];
const noChanges = () => () => {};
const still = () => 0;

/** Everything that waits on a yes or no, the latest first. Nothing is asked while its request is under way. */
export function fromNowOnItems(tasks: readonly Task[], learnings: readonly Learning[] | undefined): FromNowOnItem[] {
  const rootOf = requestRoots(tasks), latest = new Map<string, Task>(), byId = new Map(tasks.map(t => [t.id, t]));
  // A request picked up again after a pause is a new task: what an earlier attempt settled waits for the last one.
  for (const task of tasks) {
    const root = rootOf(task), before = latest.get(root);
    if (!before || (task.createdAt ?? "") >= (before.createdAt ?? "")) latest.set(root, task);
  }
  const items: Array<FromNowOnItem & { at: string }> = [];
  for (const task of tasks) for (const offer of task.shotOffers ?? []) {
    if (offer.state === "offered" && latest.get(rootOf(task))!.state === "done") items.push({ id: offer.id, taskId: task.id, task, offer, at: offer.createdAt });
  }
  for (const learning of learnings ?? []) {
    const task = byId.get(learning.taskId);
    if (learning.state === "suggested" && !(task && runIsActive(latest.get(rootOf(task))!)))
      items.push({ id: learning.id, taskId: learning.taskId, task, learning, at: learning.createdAt ?? "" });
  }
  return items.sort((a, b) => b.at.localeCompare(a.at));
}

/** Every change a row of the lists stands for, the versions it replaced included. */
function rowChanges(row: UnifiedRailRow) {
  const edits = row.members.map(m => m.edit);
  if (!edits.length && row.editRef) edits.push(row.editRef);
  return edits.flatMap(e => [e, ...e.previous, ...e.joined ?? []].map(ref => ref.changeId));
}

/**
 * Whether the edit this came from is still in front of the editor or with Scarlet, or was turned down. A look is asked
 * about once the editor has let it stand. A request about the whole video isn't held to every edit it made.
 */
export function stillOpen(view: RailView, { task, offer }: FromNowOnItem) {
  // What it changed, and the edit it was sent about: a revision can be saved without naming the version it replaces.
  const changes = new Set([...task?.changeIds ?? [], ...task?.context.changeId ? [task.context.changeId] : []]);
  if (!changes.size || (!offer && task!.context.editIndex === undefined && task!.context.cutIndex === undefined)) return false;
  const here = (row: UnifiedRailRow) => (!offer || !row.stretch || (row.stretch.start < offer.to && row.stretch.end > offer.from)) && rowChanges(row).some(id => changes.has(id));
  const { you, low, working, done } = view.display.sections;
  return you.some(row => (!row.decided || row.rejected) && here(row)) || working.some(here) || [...low, ...done].some(row => row.rejected && here(row));
}

/** The picture of a look, opening whole on a press. */
function ShotPicture({ projectId, offer, kept }: { projectId: string; offer: ShotOffer; kept?: boolean }) {
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  const settings = useProjectStore(s => s.current?.id === projectId ? s.current.project.settings : undefined);
  const src = api.shotOfferPictureUrl(projectId, offer.id);
  if (broken) return null;
  return <>
    <button type="button" className="from-now-on-picture" title="See it larger" aria-label={`See ${offer.name} larger`}
      style={settings && { aspectRatio: `${settings.width} / ${settings.height}` }} onClick={() => setOpen(true)}>
      <img src={src} alt="" onError={() => setBroken(true)} />
      {kept && <span className="review-poster-kept"><Icon name="check" size={26} /></span>}
    </button>
    {open && <ImagePreviewModal images={[{ src, name: offer.name, detail: offer.when }]} index={0} onClose={() => setOpen(false)} />}
  </>;
}

function Row({ picture, ask, count, children, answers, failed }: {
  picture?: ReactNode; ask: string; count?: string; children?: ReactNode; answers?: ReactNode; failed?: ReactNode;
}) {
  return <div className="from-now-on-row">
    {picture}
    <div className="from-now-on-words">
      <p className="from-now-on-ask"><span>{ask}</span>{count && <small>{count}</small>}</p>
      {children}
      {answers && <div className="from-now-on-answers">{answers}</div>}
      {failed && <p className="from-now-on-failed" role="alert">{failed}</p>}
    </div>
  </div>;
}

/** Where an answer stands. The question stays put from the press until it has gone through, and what a yes did takes its place. */
interface Answering { onAnswer(): void; onAnswered(words?: string): void }

/** Yes and No, held while an answer is on its way. Why one failed is said under them, and either can be pressed again. */
function useAnswer({ onAnswer, onAnswered }: Answering) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  const answer = <T,>(send: () => Promise<T>, words?: (done: T) => string) => {
    setBusy(true);
    setFailed("");
    onAnswer();
    // A question that has gone meanwhile leaves with its failed answer. One still waiting stays, and says why.
    send().then(done => onAnswered(words?.(done)), (e: unknown) => { setFailed(errorMessage(e)); setBusy(false); onAnswered(); });
  };
  return { busy, failed, answer };
}

function ShotQuestion({ projectId, taskId, offer, count, ...answering }: { projectId: string; taskId: string; offer: ShotOffer; count?: string } & Answering) {
  const { busy, failed, answer } = useAnswer(answering);
  const send = (save: boolean) => useProjectStore.getState().answerShotOffer(taskId, offer.id, save);
  const was = offer.replaces?.name;
  return <Row picture={<ShotPicture projectId={projectId} offer={offer} />} count={count}
    ask={was ? `Update “${was}” to look like this?` : "Use this shot from now on?"}
    answers={<>
      <button type="button" className="composer-ask-choice" disabled={busy} title={offer.styleGuide && `Saves it in @${offer.styleGuide.name}`} onClick={() => answer(() => send(true), task => was ? `Updated “${was}”` : `Saved as “${task?.shotOffers?.find(o => o.id === offer.id)?.name ?? offer.name}”`)}>Yes</button>
      <button type="button" className="composer-ask-choice" disabled={busy} onClick={() => answer(() => send(false))}>No</button>
    </>}
    failed={failed && `Couldn’t save that. ${failed}`}>
    <p className="from-now-on-for">{offer.when[0]!.toLocaleUpperCase() + offer.when.slice(1)}</p>
  </Row>;
}

/** A rule goes into its skill as it reads on a yes. One Scarlet has a question about, or whose skill is gone, is settled in Learnings. */
function RuleQuestion({ learning, count, onReview, ...answering }: { learning: Learning; count?: string; onReview?(id: string): void } & Answering) {
  const { busy, failed, answer } = useAnswer(answering);
  const skill = useSkillsStore(s => s.skills.find(k => k.id === learning.skillId));
  const skillsRead = useSkillsStore(s => s.status === "ready");
  const loadSkills = useSkillsStore(s => s.load);
  useEffect(() => { if (useSkillsStore.getState().status === "idle") void loadSkills(); }, [loadSkills]);
  const { effective, missing, unavailableReason } = useAgentAvailability("project");
  const settle = !!onReview && (!!learning.clarification || (skillsRead && !skill));
  const rule = `“${learning.rule}”`;
  return <Row count={count} ask="Do this from now on?"
    answers={<>
      {settle ? <button type="button" className="composer-ask-choice" disabled={busy} onClick={() => onReview!(learning.id)}>Review</button>
        : <button type="button" className="composer-ask-choice" disabled={busy} title={skill && `Adds it to ${skillDisplayLabel(skill)}`} onClick={() => answer(async () => {
          if (missing) throw new Error(unavailableReason);
          await useProjectStore.getState().approveLearning(learning.id, { ...effective, skillId: learning.skillId });
        }, () => skill ? `Adding it to ${skillDisplayLabel(skill)}` : "Adding it to your skill")}>Yes</button>}
      <button type="button" className="composer-ask-choice" disabled={busy} onClick={() => answer(() => useProjectStore.getState().declineLearning(learning.id))}>No</button>
    </>}
    failed={failed ? `Couldn’t save that. ${failed}` : learning.error && <>Not saved. {onReview && <button type="button" className="simple-link" onClick={() => onReview(learning.id)}>See why</button>}</>}>
    {onReview ? <button type="button" className="from-now-on-rule" title={`${rule} · Reword it in Learnings`} onClick={() => onReview(learning.id)}>{rule}</button>
      : <p className="from-now-on-for" title={rule}>{rule}</p>}
  </Row>;
}

/**
 * What Scarlet asks about keeping for every video, one question at a time: over Working beside the edits, and at the
 * end of a conversation about what its requests left. A yes says where it went for a moment, then the next one shows.
 */
export function FromNowOn({ projectId, rail, about, onReview }: { projectId: string; rail?: RailStore;
  /** Whether a request belongs to this conversation. Everything in the project shows without it. */
  about?(taskId: string): boolean;
  /** Opens Learnings at a rule. */
  onReview?(id: string): void }) {
  useSyncExternalStore(rail?.subscribe ?? noChanges, rail?.snapshot ?? still, rail?.snapshot ?? still);
  const tasks = useProjectStore(s => s.current?.id === projectId ? s.current.tasks : NONE);
  const learnings = useProjectStore(s => s.current?.id === projectId ? s.current.learnings : undefined);
  const items = useMemo(() => fromNowOnItems(tasks, learnings), [tasks, learnings]);
  const [answered, setAnswered] = useState<FromNowOnItem>();
  const [kept, setKept] = useState<{ words: string; offer?: ShotOffer }>();
  useEffect(() => {
    if (!kept) return;
    const timer = setTimeout(() => setKept(undefined), LINGER_MS);
    return () => clearTimeout(timer);
  }, [kept]);
  const view = rail?.view();
  const asked = items.filter(item => (!about || about(item.taskId)) && !(view && stillOpen(view, item)));
  const item = answered ?? asked[0];
  if (!kept && !item) return null;
  const count = asked.length > 1 ? `1 of ${asked.length}` : undefined;
  const answering: Answering = {
    onAnswer: () => setAnswered(item),
    onAnswered: words => { setAnswered(undefined); if (words) setKept({ words, offer: item!.offer }); },
  };
  return <section className="from-now-on" aria-label="Keep for every video">
    {kept ? <div role="status"><Row picture={kept.offer && <ShotPicture projectId={projectId} offer={kept.offer} kept />} ask={kept.words} /></div>
      : item!.offer ? <ShotQuestion key={item!.id} projectId={projectId} taskId={item!.taskId} offer={item!.offer} count={count} {...answering} />
      : <RuleQuestion key={item!.id} learning={item!.learning!} count={count} onReview={onReview} {...answering} />}
  </section>;
}
