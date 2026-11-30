/**
 * What the editor steered into this run while it worked, as a note on a tool's result. They sent it while the run was
 * at work, instead of letting it wait its turn: it is their latest word on this request, so where it differs from what
 * they asked before, it wins (an editor asked for that on 2026-11-29, a whole-video note sent while a whole-video
 * request ran). The run changes course from here, edits it already saved included.
 */
export function steersNote(steers: readonly { text: string }[]): string | undefined {
  const said = steers.map(steer => steer.text.trim()).filter(Boolean);
  if (!said.length) return undefined;
  const lines = said.map(text => `- “${text}”`);
  return [`The editor sent ${said.length === 1 ? "this" : "these"} while you work on their request, as their latest word on it:`, ...lines,
    "Where this differs from what they asked before, this wins. Fold it into what you're doing now, change edits you " +
    "already saved that no longer fit, and say in your closing reply what you changed for it."].join("\n");
}
