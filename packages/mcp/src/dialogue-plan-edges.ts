/** Phase 2 of planning dialogue cuts: every removal's edges, measured against the audio and placed. */
import { cutSliverLimit, cutStopName, cutStops, snapRangeToCutJoins, type Project, type TimeRange } from "@scarlet/timeline";
import { round2 as r2 } from "./analysis.js";
import { wordMargin } from "./dialogue-acoustics.js";
import type { DialoguePlanSources } from "./dialogue-cut-resolve.js";
import { dialogueJoinChecker, edgesAsGiven, quietFrameNote, SAME_WORD_UNHEARD, sameWordEnd } from "./dialogue-join.js";
import { audibleSourcePoints, joinText, keptText, timelineWordsNear } from "./dialogue-reading.js";
import type { DialoguePlanRequest, GateLine, PlannedDecision, ResolvedCut } from "./dialogue-plan-types.js";

const CROSSES_SCOPE = "The measured edge would cross the selected range or footage marked to keep. The requested edges are staged for review.";

/** Phase 2: check every removal's edges against the audio, apply unsureJoins, clamp neighbor collisions, and snap slivers. */
export async function adjustDecisionEdges(
  req: DialoguePlanRequest,
  sources: DialoguePlanSources,
  project: Project,
  scope: TimeRange,
  sorted: ResolvedCut[],
  removals: ResolvedCut[],
  kept: TimeRange[],
  report: GateLine[],
): Promise<PlannedDecision[]> {
  const { tl } = req;
  // Every removal's edges are measured. A production aside given in seconds without its quote used to skip the check
  // and apply as typed: one ended between "this game" and "let me", in continuous speech (2026-11-15).
  if (removals.length) await sources.measure(audibleSourcePoints(tl, removals.flatMap(c => [c.start, c.end])));
  const checkJoin = dialogueJoinChecker(tl, project, sources.pages(), sources.pace);
  // An edge Scarlet could not move out of sound. The held cut is the model's to settle: an edge inside a word that is
  // sounding there is never applied as placed, and dialogue_review_save neither asks the editor about it nor cuts it
  // there. Of eighteen calls one pass handed the editor, fifteen were held this way, asked about as "listen for the end
  // of …", and most were a word or a few frames off (2026-11-16).
  const inSound = new Map<number, { reason: string; inWord: boolean }>();
  const decisions = removals.map(c => {
    const decided: PlannedDecision = { start: c.start, end: c.end, reason: c.reason, review: c.decision === "review", kind: c.kind,
      originalRange: undefined, ...(c.check && { check: c.check }), ...(c.summary && { summary: c.summary }) };
    const adjust = (next: PlannedDecision, found: string) => {
      const reach = next.originalRange ?? next;
      if (reach.start < scope.start || reach.end > scope.end || kept.some(k => reach.start < k.end && reach.end > k.start)) {
        const evidence = CROSSES_SCOPE;
        next = { ...decided, review: true, held: evidence };
        found = `The measured range is ${r2(reach.start)}–${r2(reach.end)} s. ${evidence}`;
      }
      const moved = Math.abs(next.start - c.start) > 1e-6 || Math.abs(next.end - c.end) > 1e-6;
      report.push({ cut: c.input, kind: c.kind, ...(c.words && { words: c.words }), asked: c.decision, outcome: next.review ? "review" : "cut",
        range: [r2(next.start), r2(next.end)], ...(moved && { from: [r2(c.start), r2(c.end)] }), evidence: found });
      return next;
    };
    // A restart that begins on the word the first take broke off after, with no pause for the cut to start in: the
    // cut starts where that word begins, found by matching it to the retake's (sameWordJoin). Nothing here can hear
    // that join. Such a cut used to wait for the editor whatever unsureJoins said, and the engine let no later cut
    // replace it (his rule, 2026-11-17). Since 2026-11-21 it is held as any join Scarlet can't place cleanly is, and
    // unsureJoins cut applies it where Scarlet placed it: the model decides; the default is in the skill.
    // Without `leave`, a range in seconds is placed by the pace, as named words are. That default never costs the cut
    // what it had as typed: a placement that would reach the removal beside it, the selection's edge or footage marked
    // to keep gives way to the range as typed.
    const judged = () => {
      const typed = { start: c.start, end: c.end };
      if (!c.air?.unasked) return checkJoin(typed, c.spoken, c.air);
      const join = checkJoin(typed, c.spoken, c.air), i = sorted.indexOf(c);
      const reaches = (i > 0 && sorted[i-1]!.end > join.start) || (i < sorted.length - 1 && join.end > sorted[i+1]!.start) ||
        join.start < scope.start || join.end > scope.end ||
        kept.some(k => (k.end > join.start && k.end <= c.start) || (k.start < join.end && k.start >= c.end));
      return reaches ? checkJoin(typed, c.spoken) : join;
    };
    const same = c.kind === "retake" && c.decision !== "keep" ? judged() : undefined;
    const offered = same?.sameWordJoin, said = offered && "“" + offered.word + "”";
    // A range that starts right after kept words the take says again leaves them playing twice. Scarlet used to extend
    // the cut back over them; that took out words the model never named, so since 2026-11-21 the gate says where a cut
    // that takes them out starts, and the model resends it there or doesn't. The range goes on as given.
    if (offered?.takesFirst) {
      const twice = "“" + offered.takesFirst + "”", them = offered.takesFirst.includes(" ") ? "them" : "it";
      c.notes = [...(c.notes ?? []), `The range as given leaves the first ${twice} playing twice: the take says ${them} again right after the cut. ` +
        `A cut from ${offered.start.toFixed(3)} s takes ${them} out too: the first ${said} begins there, matched on its sound to the second, and the word before runs into it with no pause.`];
    }
    // Said of the cut as saved: the check's own words offer the seconds, and a pass sent the cut again on them.
    const placed = same?.sameWord ? { start: same.start, end: same.end, reason: same.reason ?? "" } : offered && !offered.takesFirst && { start: offered.start, end: offered.end,
      reason: `Placed from ${r2(offered.start)} s, where the first ${said} begins: the word before runs into it with no pause, so Scarlet found its start by matching it to the second ${said} on their sound. ` +
        `${offered.endMoved ? `${sameWordEnd(said!, offered.endMoved)} ` : ""}No kept word is cut as measured. ${SAME_WORD_UNHEARD}` };
    if (placed) {
      inSound.set(c.input, { inWord: false, reason: placed.reason });
      return adjust({ ...decided, start: placed.start, end: placed.end, review: true, held: placed.reason, unheard: true }, placed.reason);
    }
    // Word edges without measured silence fall back to word timings, which is not a confident edge.
    const fallback = c.wordEdgeProblems?.length && !decided.review
      ? { review: true, held: c.wordEdgeProblems.join(" ") } : undefined;
    const alternatives = c.cleanAlternatives?.map(a => `#${a.fromWord}–#${a.toWord}`).join(", ");
    const base = fallback ? adjust({ ...decided, ...fallback }, [...c.wordEdgeProblems!, ...(alternatives
      ? [`Words ${alternatives} leave the same words playing and have measured quiet at both edges.`] : [])].join(" ")) : decided;
    // Removed words whose two edges Scarlet placed itself, in the measured silence beside them or at the dip between
    // two words that run together, are not checked a second time: that check takes a brief dip for speech and held
    // every cut of a doubled word for the editor. What was measured at a dip goes back to the agent.
    if (c.spoken && !c.wordEdgeProblems?.length) return c.wordEdgeDips?.length ? adjust(decided, c.wordEdgeDips.join(" ")) : base;
    const join = same ?? judged();
    // Without a measurement at the edge there is nothing to act on. The agent's own evidence stands, and the gate says
    // when a range given in seconds went in unmeasured, or a pause beside a clip on an audio track nothing was read from.
    if (join.unmeasured) return c.words === undefined || (join.otherTrack && base === decided) ? adjust(base, `${join.reason} Saved as you placed it.`) : base;
    // An edge left in sound: what Scarlet measured goes with the held cut, for the model's review. Named words say what
    // goes, so the quiet or low points that keep or take another word are no help there; a pass offered them resent
    // cuts that broke the sentence (2026-11-16).
    // A pause too: it is quiet from end to end, and one whose edge stays in sound was typed into speech. Applied as
    // typed, a pause given in seconds kept an edge inside a word (found reviewing the planner, 2026-11-20).
    if (join.inSound?.length) {
      const named = c.words !== undefined && c.kind !== "pause" && !join.inWord?.length;
      inSound.set(c.input, { inWord: !!join.inWord?.length, reason: named
        ? `The words named run on into the ones beside them at the ${join.inSound.join(" and ")}: no pause or low point where they part, a join in running speech.`
        : (c.kind === "coaching" ? edgesAsGiven(join) : join.reason) ?? "" });
    }
    // Both edges in quiet: one whose frame would round onto sound goes on a quiet frame, which the engine's rounding
    // keeps. A move of under a frame that would meet a neighbor, the selection's edge or footage marked to keep stays.
    if (join.status === "unchanged") {
      const i = sorted.indexOf(c), frame = 1 / project.settings.fps;
      const start = (!i || sorted[i-1]!.end <= join.start - frame) && join.start >= scope.start && !kept.some(k => k.end > join.start && k.end <= c.start) ? join.start : c.start;
      const end = (i === sorted.length - 1 || join.end + frame <= sorted[i+1]!.start) && join.end <= scope.end && !kept.some(k => k.start < join.end && k.start >= c.end) ? join.end : c.end;
      // An edge Scarlet moved is reported with what it measured, as every other move is.
      const moved = end > start ? quietFrameNote(c, { start, end }) : undefined;
      return moved ? adjust({ ...base, start, end }, moved) : base;
    }
    // A pause is quiet from end to end, so one whose edge is on sound was placed from a word's timing, which often
    // starts a tenth of a second after the word does. Its edges go onto the measured quiet beside them: that keeps
    // the word and leaves a little more air, so it stays the cut the agent decided. An edge with no quiet in reach
    // stays where the agent put it, and so does a pause whose move would reach into the range beside it.
    if (c.kind === "pause" && !join.inSound?.length) {
      const i = sorted.indexOf(c), frame = 1 / project.settings.fps + 1e-6;
      const removed = (n?: ResolvedCut) => n && n.decision !== "keep" && n.picture !== "protect" ? n : undefined;
      const before = removed(sorted[i-1]), after = removed(sorted[i+1]);
      // An edge that meets the removal beside it stays with it: moved inward it would leave a few frames of picture between the two.
      const start = before && c.start - before.end <= frame ? c.start : join.start;
      const end = after && after.start - c.end <= frame ? c.end : join.end;
      const clear = (!i || sorted[i-1]!.end <= start) && (i === sorted.length - 1 || end <= sorted[i+1]!.start);
      const moved = (join.status === "snapped" || join.status === "adjusted" || join.status === "partial") && (start !== c.start || end !== c.end);
      return moved && clear && end - start > 1e-6 ? adjust({ ...base, start, end },
        (join.reason ?? "").replace("Adjusted retake boundaries", "Moved the pause's edges onto the recording's quiet").replace(" Preview the join in context.", "")) : base;
    }
    // A few frames onto measured silence keeps every word. Apply it as decided unless it would meet a neighbor.
    const i = sorted.indexOf(c);
    if (join.status === "snapped" && (!i || sorted[i-1]!.end <= join.start) && (i === sorted.length - 1 || join.end <= sorted[i+1]!.start))
      return adjust({ ...base, start: join.start, end: join.end }, join.reason ?? "");
    if (join.status === "snapped") {
      // Held where it was given, which the snap had moved out of a word: as given it cuts into that word, so it is never
      // applied as placed (unsureJoins cut), and a clean replacement may take its place.
      const held = "The nearest silence at an edge overlaps the neighboring range.";
      if (/to preserve |trimming the remaining sound of /.test(join.reason ?? "")) inSound.set(c.input, { inWord: true, reason: `${held} As given, an edge is inside a word: ${join.reason}` });
      return adjust({ ...base, review: true, held }, held);
    }
    // A production aside keeps its verified quote range. Without measured silence at its edges it waits for audition.
    // One of them inside a word is never applied as placed, and a clean replacement may take its place.
    if (c.kind === "coaching") {
      const held = edgesAsGiven(join) || "No measured silence at an edge of this production aside.";
      if (join.clipsAsGiven) inSound.set(c.input, { inWord: true, reason: held });
      return adjust({ ...base, review: true, held }, held);
    }
    // The editor can restore the whole proposal. An edge may also move outward into a pause, so the range covers both.
    return adjust({ ...base, start: join.start, end: join.end, review: true,
      originalRange: join.status === "adjusted" || join.status === "partial"
        ? { start: Math.min(c.start, join.start), end: Math.max(c.end, join.end) } : undefined,
      ...(join.reason && { held: join.reason }) }, join.reason ?? "");
  });
  // An edge still inside a word said on another recording is never applied as placed, also where the check above had
  // nothing to measure that recording by.
  removals.forEach((c, i) => {
    const d = decisions[i]!, left = c.besideInWord?.filter(e => e.start + wordMargin < d[e.side] && d[e.side] < e.end - wordMargin);
    if (!left?.length || inSound.get(c.input)?.inWord || d.held === CROSSES_SCOPE) return;
    const reason = [inSound.get(c.input)?.reason ?? d.held, ...left.map(e => e.why).filter(why => !d.held?.includes(why))].filter(Boolean).join(" ");
    inSound.set(c.input, { inWord: true, reason });
    decisions[i] = { ...d, review: true, held: reason };
    if (!d.review) report.push({ cut: c.input, kind: c.kind, ...(c.words && { words: c.words }), asked: c.decision, outcome: "review", range: [r2(d.start), r2(d.end)], evidence: reason });
  });
  // What a held edge left in sound plays, with what was measured there, for the model's review: the join as placed,
  // and the passage as it plays if the cut is kept instead.
  await Promise.all(removals.map(async (c, i) => {
    const found = inSound.get(c.input), d = decisions[i]!;
    // A hold for the selection or footage marked to keep keeps its own words: they are what keeps it held below.
    if (!found || !d.review || d.held === CROSSES_SCOPE) return;
    const range = { start: d.start, end: d.end };
    const heard = await timelineWordsNear(tl, project, range, mediaId => sources.words(mediaId, undefined, false), 6);
    const plays = joinText(heard, range), kept = keptText(heard, range);
    d.held = [found.reason, plays && `As placed the join plays “${plays}”.`, kept && `Kept, it plays “${kept}”.`]
      .filter(Boolean).join(" ").slice(0, 800);
    if (found.inWord) d.inWord = true;
  }));
  // A pause trim with a whole sound in it waits for the model's word on that sound, whatever its join measured.
  removals.forEach((c, i) => {
    if (!c.soundHeld) return;
    const d = decisions[i]!;
    if (c.decision === "cut") Object.assign(d, { review: true, held: [d.held, c.soundHeld].filter(Boolean).join(" ").slice(0, 800) });
    report.push({ cut: c.input, kind: c.kind, ...(c.words && { words: c.words }), asked: c.decision, outcome: "review", range: [r2(d.start), r2(d.end)], evidence: c.soundHeld });
  });
  // A cut the model decided that Scarlet held only for how its join measured applies as placed when the model said
  // so. A hold for the selection or footage marked to keep stays: that is the editor's, not a measurement. So does one
  // for a sound a pause trim takes with it, which no join measures. So does an
  // edge inside a word that is sounding there: offered the way round, one pass sent 21 of its 33 saves with
  // unsureJoins cut and applied ten such edges (2026-11-16). A same-word join applies too (2026-11-21): no word is
  // clipped there, and whether a join no one has heard goes in is the model's call, by its skill.
  if (req.unsureJoins === "cut") decisions.forEach((d, i) => {
    const c = removals[i]!;
    if (c.decision !== "cut" || !d.review || !d.held || d.held === CROSSES_SCOPE || c.soundHeld || inSound.get(c.input)?.inWord) return;
    const { unheard: _staged, ...applied } = d;
    decisions[i] = { ...applied, review: false, held: undefined, originalRange: undefined, appliedAsPlaced: true };
    const line = report.findLast(l => l.cut === c.input);
    if (line) Object.assign(line, { outcome: "cut", evidence: `Applied as placed, as unsureJoins asked: ${line.evidence}` });
  });
  // The submitted ranges don't overlap, but an edge Scarlet moved can reach into the range beside it: two cuts that
  // meet at one instant, and the first one's end moved out into the pause the second removes. The engine rejects
  // overlapping ranges, and the agent can't see which edge moved. Hold each moved edge at its neighbor instead:
  // both stretches are decided either way, so nothing more or less comes out.
  for (let i = 1; i < decisions.length; i++) {
    const before = decisions[i - 1]!, after = decisions[i]!;
    const asked = { before: removals[i - 1]!, after: removals[i]! };
    const reach = (d: PlannedDecision) => ({ start: Math.min(d.start, d.originalRange?.start ?? d.start), end: Math.max(d.end, d.originalRange?.end ?? d.end) });
    if (reach(before).end <= reach(after).start + 1e-9) continue;
    // Somewhere between where the agent ended the first range and began the second, preferring the second's own start.
    const meet = Math.min(Math.max(after.start, asked.before.end), asked.after.start);
    const held = (d: PlannedDecision, c: ResolvedCut, range: TimeRange) => {
      const moved = Math.abs(range.start - d.start) > 1e-9 || Math.abs(range.end - d.end) > 1e-9;
      // An adjustment that leaves nothing of the range falls back to the range as asked, held for the agent's closer
      // look with what Scarlet measured, as every other cut it can't place is.
      const next: PlannedDecision = range.end - range.start > 1e-9 ? { ...d, ...range } : { ...d, start: c.start, end: c.end, review: true,
        ...(!d.review && { held: `Its edges as measured meet the neighboring range at ${r2(meet)} s, which leaves nothing of it to remove.` }) };
      const original = d.originalRange && { start: Math.max(d.originalRange.start, d === before ? -Infinity : meet), end: Math.min(d.originalRange.end, d === before ? meet : Infinity) };
      next.originalRange = original && original.end > original.start ? original : undefined;
      if (moved || next.review !== d.review) report.push({ cut: c.input, kind: c.kind, ...(c.words && { words: c.words }), asked: c.decision, outcome: next.review ? "review" : "cut",
        range: [r2(next.start), r2(next.end)], from: [r2(c.start), r2(c.end)], evidence: `Held at the neighboring range at ${r2(meet)} s.` });
      return next;
    };
    decisions[i - 1] = held(before, asked.before, { start: before.start, end: Math.min(before.end, meet) });
    decisions[i] = held(after, asked.after, { start: Math.max(after.start, meet), end: after.end });
  }
  const sliver = cutSliverLimit(project.settings.fps);
  // Two cuts in the same batch that stop a few frames apart leave those frames playing as a flash between them,
  // unless the agent explicitly marked footage between them to keep.
  for (let i = 1; i < decisions.length; i++) {
    const before = decisions[i - 1]!, after = decisions[i]!;
    const gap = after.start - before.end;
    if (gap <= 1e-6 || gap > sliver) continue;
    if (kept.some(k => k.start < after.start - 1e-9 && k.end > before.end + 1e-9)) continue;
    const gapMs = Math.round(gap * 1000);
    // When one cut applies and the other waits for review, extend the review cut's edge onto the applied cut so
    // rejecting the review cut keeps the footage intact while approving it meets the applied cut with no flash.
    if (!before.review && after.review) {
      after.start = before.end;
      if (after.originalRange) after.originalRange = { start: Math.min(after.originalRange.start, before.end), end: after.originalRange.end };
      const c = removals[i]!;
      report.push({ cut: c.input, kind: c.kind, ...(c.words && { words: c.words }), asked: c.decision, outcome: "review", range: [r2(after.start), r2(after.end)],
        evidence: `The start met the neighboring cut at ${r2(before.end)} s: the ${gapMs} ms between would have played as a flash between two cuts.` });
    } else {
      before.end = after.start;
      if (before.originalRange) before.originalRange = { start: before.originalRange.start, end: Math.max(before.originalRange.end, after.start) };
      if (after.originalRange && after.originalRange.start < before.end) after.originalRange = { start: before.end, end: after.originalRange.end };
      const c = removals[i - 1]!;
      report.push({ cut: c.input, kind: c.kind, ...(c.words && { words: c.words }), asked: c.decision, outcome: before.review ? "review" : "cut", range: [r2(before.start), r2(before.end)],
        evidence: `The end met the neighboring cut at ${r2(after.start)} s: the ${gapMs} ms between would have played as a flash between two cuts.` });
    }
  }
  // A removal (applied or staged for review) that stops a few frames short of a join an earlier save made leaves
  // those frames playing between the two, a flash of picture and a blip of sound: one pass left four of 1-3 frames,
  // each where a cut given in seconds ended or began just beside an earlier one (2026-11-16), and staged review cuts
  // left 2-frame slivers beside earlier cuts (2026-11-30). The edge goes on to the join, and the gate says so. So does
  // one that stops as far short of the video's own start or end.
  const stops = cutStops(tl), ends = stops.at(-1)!;
  // A word said in those few frames at the very start or end stays: it is what the video opens or closes on. Its time in the
  // transcript says nothing of that: an “I” there was 40 ms long, and others are drawn out past where the cut begins.
  const said = (await Promise.all([...(decisions.some(d => d.start > 1e-6 && d.start <= sliver) ? [{ start: 0, end: sliver }] : []),
    ...(decisions.some(d => ends - d.end > 1e-6 && ends - d.end <= sliver) ? [{ start: ends - sliver, end: ends }] : [])]
    .map(range => timelineWordsNear(tl, project, range, mediaId => sources.words(mediaId, undefined, false), 2)))).flat();
  /** Only the words a cut takes give way: those it names, or those in the seconds it gives. */
  const opensOrCloses = (reach: TimeRange, taken: TimeRange) => (reach.start <= 1e-6 || reach.end >= ends - 1e-6)
    && said.some(w => w.start < reach.end - 1e-6 && w.end > reach.start + 1e-6 && (w.at < taken.start || w.at > taken.end));
  const decisionReach = (d: PlannedDecision) => ({ start: Math.min(d.start, d.originalRange?.start ?? d.start), end: Math.max(d.end, d.originalRange?.end ?? d.end) });
  decisions.forEach((d, i) => {
    const c = removals[i]!;
    const { range, snapped } = snapRangeToCutJoins(
      d,
      stops,
      sliver,
      { min: scope.start, max: scope.end },
      reach => kept.some(k => k.start < reach.end - 1e-9 && k.end > reach.start + 1e-9)
        || opensOrCloses(reach, c.spoken ?? d)
        || decisions.some((o, k) => {
          if (k === i) return false;
          const other = decisionReach(o);
          return other.start < reach.end - 1e-9 && other.end > reach.start + 1e-9;
        }),
    );
    if (!snapped.length) return;
    d.start = range.start;
    d.end = range.end;
    if (d.originalRange) d.originalRange = { start: Math.min(d.originalRange.start, d.start), end: Math.max(d.originalRange.end, d.end) };
    for (const s of snapped) {
      if (!s.gapMs) continue;
      report.push({ cut: c.input, kind: c.kind, ...(c.words && { words: c.words }), asked: c.decision, outcome: d.review ? "review" : "cut", range: [r2(d.start), r2(d.end)],
        evidence: `The ${s.side} met ${cutStopName(s.to, ends)}: the ${s.gapMs} ms between would have played as a flash.` });
    }
  });
  return decisions;
}
