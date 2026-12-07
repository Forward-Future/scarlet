import { useState } from "react";
import type { Task, Thread, ThreadEdit } from "@scarlet/shared";
import { useAgentAvailability } from "../../components/agent/AgentChip";
import { Icon } from "../../components/ui/primitives";
import { errorMessage } from "../../lib/client";
import { recordRevisionReceipt, useRevisionReceipt } from "../../lib/revisionNotices";
import { useProjectStore } from "../../stores/project";
import type { ChatActions } from "./types";

/** A saved revision and a stopped request are separate outcomes. Name only edits still on the cut. */
export function RevisionRecovery({ projectId, thread, task, root, edits, actions, recovery }: {
  projectId: string; thread: Thread; task: Task; root: string;
  edits: readonly Omit<ThreadEdit, "at">[]; actions: ChatActions;
  recovery?: { label: string; run(): void };
}) {
  const receipt = useRevisionReceipt(projectId, task.id);
  const conflict = edits.some(e => e.changeId === receipt?.conflict?.changeId) ? receipt?.conflict : undefined;
  const saved = conflict ? edits.filter(e => e.changeId === conflict.changeId) : edits;
  const count = saved.length;
  const { effective, missing, unavailableReason } = useAgentAvailability("project");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const audio = conflict?.audio;
  const applied = count === 1 ? "The edit is" : count === 2 ? "Both edits are" : `${count} edits are`;
  const why = conflict?.timing ? ` because a later edit depends on ${count === 1 ? "its" : "their"} timing` : "";
  const title = count === 1 ? "Couldn’t undo this edit" : "Couldn’t undo these edits";
  const review = () => {
    if (actions.openReplyEdits) actions.openReplyEdits(thread, root, saved, []);
    else if (saved[0]) actions.openEdit(thread, saved[0]);
  };
  const finishCheck = async () => {
    const { current, createTask } = useProjectStore.getState();
    if (!current || current.id !== projectId || !audio || pending) return;
    if (missing) return setError(unavailableReason);
    setPending(true);
    setError("");
    try {
      // Ask about just the interrupted passage. Resuming the entire editing request could repeat work the editor withdrew.
      const instruction = "Finish the audio check for this passage. Tell me what you hear and leave the edit unchanged.";
      await createTask(projectId, { kind: "edit", ...effective, agent: effective?.agent ?? task.agent, instruction,
        context: { threadId: thread.id, branch: current.project.branch, branchId: current.project.branchId,
          version: current.project.head ?? undefined, time: audio.from, end: audio.to, message: instruction } });
      recordRevisionReceipt(projectId, task.id, { checkRequested: true });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  };
  return <div className="undo-explanation">
    <div className="undo-outcome"><Icon name={conflict ? "undo" : "stop"} size={15} />
      {conflict ? title : "Request stopped"}
    </div>
    <p>{applied} still applied{why}.{audio && " The audio check stopped."}</p>
    <div className="undo-choices">
      <button type="button" onClick={review}><Icon name="play" size={10} />Review {count === 1 ? "edit" : `${count} edits`}</button>
      {recovery && (audio ? !receipt?.checkRequested && <button type="button" disabled={pending} onClick={finishCheck}>
        <Icon name="sound" size={14} />Finish audio check</button>
        : <button type="button" onClick={recovery.run}>{recovery.label}</button>)}
    </div>
    {error && <p role="alert" className="simple-error">{error}</p>}
  </div>;
}
