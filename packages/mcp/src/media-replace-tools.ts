import { randomUUID } from "node:crypto";
import { DEFAULT_RESULT_CHARS, flattenWords, type ScarletClient } from "@scarlet/shared";
import { applyOps, carriesAudio, introducedDoubledSound, type Author, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { registerMediaImportTools } from "./media-import-tools.js";
import type { MediaSession } from "./media-session.js";
import { sent } from "./stopped-calls.js";
import { planTakeReplacement } from "./take-replacement.js";
import { introducedStretchedGraphics } from "./timeline-validation.js";
import { json, type ToolRegistrar } from "./tool-result.js";

type Plan = ReturnType<typeof planTakeReplacement>;

/** Only skip the uses that would create a new conflict. Removing them can only reduce layering. */
function safeClips(before: Timeline, media: MediaAsset[], plan: Plan): Plan {
  if (!plan.ops.length) return plan;
  const after = applyOps(before, plan.ops);
  const issues = new Map<string, string>();
  for (const sound of introducedDoubledSound(before, after, media)) {
    for (const clipId of sound.copies) issues.set(clipId, "The new take would play the same sound twice at once.");
  }
  for (const graphic of introducedStretchedGraphics(before, after, media)) {
    issues.set(graphic.clipId, "Replacing this graphic would stretch its animation.");
  }
  const unmatched = [...plan.unmatched];
  for (const { clipId } of plan.matched) {
    const reason = issues.get(clipId);
    if (reason) unmatched.push({ clipId, reason });
  }
  return { ops: plan.ops.filter(op => !issues.has(op.clipId)), matched: plan.matched.filter(c => !issues.has(c.clipId)), unmatched };
}

// Page the most recent report, with the clips that need attention first. A cursor never replays a write.
function replacementReport({ matched, unmatched }: Plan, summary: Record<string, unknown>, budget: number) {
  const key = randomUUID();
  const header = { ...summary, matchedCount: matched.length, unmatchedCount: unmatched.length };
  const rows = [...unmatched, ...matched];
  function page(start: number) {
    let used = JSON.stringify(header).length + 120;
    let end = start;
    while (end < rows.length) {
      used += JSON.stringify(rows[end]).length + 1;
      if (end > start && used > budget) break;
      end++;
    }
    return json({ ...header, unmatched: unmatched.slice(start, end),
      matched: matched.slice(Math.max(0, start - unmatched.length), Math.max(0, end - unmatched.length)),
      ...(end < rows.length && { nextCursor: key + "/" + end }) });
  }
  return { key, page };
}

export function registerMediaReplace(tool: ToolRegistrar, session: MediaSession,
  imports: ReturnType<typeof registerMediaImportTools>, client: ScarletClient, author: Author, budget = DEFAULT_RESULT_CHARS) {
  let report: ReturnType<typeof replacementReport> | undefined;
  tool("media_replace",
    "Propose replacing every use of a take in this project. Give exactly one of newMediaId or path. With transcript, match unique words and adjust speed to fit each existing cut. With none, keep source times and speed. Unmatched clips stay on the original and are listed with reasons. The editor can review or reject the change. Imported files stay in Media.",
    {
      mediaId: z.string().min(1).max(128),
      newMediaId: z.string().min(1).max(128).optional(),
      path: z.string().min(1).max(32767).optional().describe("Absolute path on the computer running Scarlet. Uses the same approval as media_import."),
      align: z.enum(["none", "transcript"]),
      reportCursor: z.string().regex(/^[a-f0-9-]+\/\d+$/).max(64).optional().describe("Pass nextCursor with the same mediaId and align to read more of the last report without importing or proposing again."),
    },
    async ({ mediaId, newMediaId, path, align, reportCursor }, call) => {
      if (reportCursor) {
        const [key, offset] = reportCursor.split("/");
        if (!report || report.key !== key) throw new Error("That replacement report is no longer available. Check the timeline before proposing again.");
        return report.page(Number(offset));
      }
      if (!!newMediaId === !!path) throw new Error("Give exactly one of newMediaId or path.");
      if (newMediaId === mediaId) throw new Error("Choose a different take.");
      const signal = imports.deadline(undefined, call);
      const before = await session.headTimelineOrNull();
      const clips = before?.tracks.flatMap(t => t.clips.flatMap(c => c.kind === "media" && c.mediaId === mediaId ? [c] : []));
      if (!before || !clips?.length) throw new Error("No clips use this media on the timeline.");
      const current = async () => {
        const { project } = await session.getProject();
        if (project.head !== before.version) throw new Error("The edit changed. Read timeline_get again before replacing a take.");
        return project;
      };
      const source = (await current()).media.find(m => m.id === mediaId);
      if (!source) throw new Error("Original media not found in this project.");
      if (align === "transcript" && !source.transcriptId) throw new Error("The original take needs a transcript.");
      signal.throwIfAborted();
      const file = await imports.replacement(newMediaId, path, align === "transcript" ? "transcribed" : "ready", signal);
      const id = file.mediaId;
      if (id === mediaId) throw new Error("This file is the original take. Choose a different file.");
      if (!id || file.reason || file.status !== "ready") throw new Error([id, file.reason ?? "Replacement is not ready."].filter(Boolean).join(" — "));

      // Read fresh, final word timings. Never start a transcription or invent word times from segments.
      const read = async (item: string) => {
        const t = await session.getTranscript(item, { granularity: "word" }, false);
        if (!t || t.segments.some(s => s.text.trim() && !s.words.length)) {
          throw new Error(`Missing word timings for ${item}. Please transcribe again or use align "none" with newMediaId ${id}.`);
        }
        if (t.aligning) {
          throw new Error(`Wait for final word timings for ${item}, then retry with newMediaId ${id}.`);
        }
        return flattenWords(t);
      };
      const words = align === "transcript" ? { from: await read(mediaId), to: await read(id) } : undefined;
      const project = await current();
      const next = project.media.find(m => m.id === id);
      if (!next || next.missing || (next.status && next.status !== "ready")) throw new Error("Replacement is unavailable in this project.");
      if (source.kind !== next.kind || carriesAudio(source) !== carriesAudio(next)) {
        throw new Error(`Choose another ${source.kind} take with compatible audio.`);
      }
      const plan = safeClips(before, project.media, planTakeReplacement(clips, source, next, words, project.settings.fps));
      const { ops, unmatched } = plan;
      const summary = { mediaId, newMediaId: id };
      if (!ops.length) {
        report = replacementReport(plan, summary, budget);
        return report.page(0);
      }
      const reason = align === "transcript" ? "Fit the matched words to the existing cuts by adjusting playback speed." : "Keep the original source times and cuts.";
      // The ordinary suggestion endpoint keeps this reviewable. In-task checks can start transcription
      // to inspect a new cut, which a source swap at fixed offsets must never do.
      signal.throwIfAborted();
      const { change } = await sent(client.proposeChangeSummary(project.id, {
        author, fromVersion: before.version,
        intent: "suggestion", autoApprove: false, ops, description: `Replace ${source.name} with ${next.name}`,
        reason: reason + (unmatched.length ? ` Left ${unmatched.length} unmatched on the original take.` : ""),
      }));
      report = replacementReport(plan, { ...summary, changeId: change.id, state: change.state,
        fromVersion: change.fromVersion, toVersion: change.toVersion }, budget);
      return report.page(0);
    });
}
