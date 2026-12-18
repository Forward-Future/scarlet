/**
 * What becomes of a tool call that is stopped: its harness gave up on it, or a person stopped it. It runs on to its end
 * and nobody hears what it answers, so the model asks for the same edit again. Made twice, a cut takes out what follows
 * it too. So a stopped call saves nothing, and an edit it had already sent, which the engine takes whole, is told of
 * when it is asked for again.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ScarletClient } from "@scarlet/shared";
import { historyLineage, sameJson } from "@scarlet/timeline";
import type { MediaSession } from "./media-session.js";
import { text, type ToolResult } from "./tool-result.js";

type Args = Record<string, unknown>;
type Save = ReturnType<ScarletClient["proposeChangeSummary"]>;

export interface ToolCall {
  stop?: AbortSignal;
  /** What it answers, once it has run to its end. */
  answer: Promise<ToolResult | undefined>;
  /** The edit it has sent to be saved. */
  save?: Save;
}

/** The tool call under way. */
export const currentCall = new AsyncLocalStorage<ToolCall>();
export const callStopped = () => !!currentCall.getStore()?.stop?.aborted;

/** Goes right before a save. */
export function refuseStopped() {
  if (callStopped()) throw new Error("The call was stopped before its save, so nothing was saved.");
}

/** Keeps the save the current call has sent, for when the call is stopped after that. */
export function sent(save: Save) {
  const call = currentCall.getStore();
  if (call) call.save = save;
  return save;
}

/** The editor's changes an answer names at most, the latest ones. */
const MAX_NAMED = 5;

/** What a call does, whatever words describe it: those can change when the same edit is asked for again. */
const does = ({ description: _description, reason: _reason, timelineEdits: _edits, fromVersion: _version, ...rest }: Args) => rest;

export function createStoppedCalls({ client, projectId, session }: { client: ScarletClient; projectId: string; session: MediaSession }) {
  /** The saved edits the model hasn't heard of. */
  const unheard = new Set<{ tool: string; args: Args; save: Save; answer: ToolCall["answer"] }>();

  function watch(tool: string, args: Args, call: ToolCall) {
    call.stop?.addEventListener("abort", () => {
      if (call.save) unheard.add({ tool, args, save: call.save, answer: call.answer });
    }, { once: true });
  }

  /**
   * The answer nobody heard, when the current call asks for the same edit again, and what became of the edit since.
   * Nothing is saved: one the editor took back meanwhile goes in again only once the model knows that. Asked for on a
   * version that has the first one, it is another edit.
   */
  async function answerFor(tool: string, args: Args): Promise<ToolResult | undefined> {
    // What it has seen as it asks: a read sent beside this call can answer first.
    const on = args.fromVersion && args.fromVersion !== "head" ? String(args.fromVersion) : session.looked;
    for (const edit of unheard) {
      if (edit.tool !== tool || !sameJson(does(edit.args), does(args))) continue;
      const saved = await edit.save.catch(() => undefined);
      // The engine refused it, so it isn't in.
      if (!saved) { unheard.delete(edit); continue; }
      const answer = await edit.answer;
      const [{ change }, { versions }] = await Promise.all([client.changeRecord(saved.change.id), client.versions(projectId, session.targetMix()?.name)]);
      const version = change.appliedVersion ?? change.toVersion, approved = change.state === "approved";
      if (on && historyLineage(versions, on).lineage.has(version)) { unheard.delete(edit); continue; }

      const { lineage, undone } = historyLineage(versions, versions.find(v => v.isHead)?.version ?? null);
      const gone = approved ? !lineage.has(version) || undone.has(version) : change.state === "rejected";
      const history = [...lineage], since = new Set(history.slice(0, Math.max(0, history.indexOf(version))));
      const byEditor = versions.filter(v => since.has(v.version) && v.author?.type === "human" && v.description).slice(0, MAX_NAMED).reverse();
      const note = [
        `Your call that was stopped or timed out had saved this edit as ${change.id}, so it wasn't saved again.`,
        change.state !== saved.change.state && `Its state is now ${change.state}.`,
        approved && gone && "The video no longer has it.",
        byEditor.length && `The editor has changed the video since: ${byEditor.map(v => `“${v.description}”`).join(", ")}.`,
        gone && "If it should still be made, ask for it once more.",
      ].filter(Boolean).join(" ");

      const stop = currentCall.getStore()?.stop;
      if (!stop?.aborted) {
        unheard.delete(edit);
        // Stopped as well, this call isn't heard either.
        stop?.addEventListener("abort", () => unheard.add(edit), { once: true });
      }
      // The video moved on with that save, as with any the model hears of.
      if (approved || saved.notApplied) session.aboutToSave(null)();
      return gone ? text(note) : { content: [...answer?.content ?? [], { type: "text", text: note }] };
    }
  }

  return { watch, answerFor };
}
