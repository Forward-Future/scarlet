import type { UnreadGuide } from "@scarlet/shared";

const list = (items: string[]) => items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]!;

/** Whether a call starts work a guide is to be read before: the tool itself, or a step, effect or setting the call names. */
const starts = (guide: UnreadGuide, tool: string, named: string) =>
  guide.before.some(what => what === tool || named.includes(`"${what}"`));

/**
 * Whether a call uses such a tool for something else: to check a picture or the finished edit for its words, where the
 * guide is to framing a recording, or to draw one of the editor's saved shots, which is made their way already.
 */
const settledWork = (tool: string, args: unknown) => {
  const { shot, picture, finished } = (args ?? {}) as { shot?: unknown; picture?: unknown; finished?: unknown };
  return !!shot || (tool === "screen_reading" && (!!picture || !!finished));
};

/**
 * The guides to the work a call just started that this run hasn't read, as a note on the call's result. The prompt gives
 * the guides a request didn't choose by description, to be read when they apply, and a run often never opens one: it cut
 * dialogue, drew a graphic or placed captions without the editor's own rules for them. The note reports and stops
 * nothing: whether a guide fits is the model's to judge, and it is no reason to do more than was asked. It leaves room
 * for a guide the run already has: a look guide can come with the opening pictures. `settled` holds the guides read or
 * already named, and is updated. `reads`: the call only looked, so there is nothing to put right.
 */
export function unreadGuideNote(tool: string, args: unknown, guides: readonly UnreadGuide[], settled: Set<string>, reads: boolean): string | undefined {
  const open = guides.filter(guide => !settled.has(guide.id));
  if (!open.length || settledWork(tool, args)) return undefined;
  const named = JSON.stringify(args ?? {}).toLowerCase();
  const fits = open.filter(guide => starts(guide, tool, named));
  if (!fits.length) return undefined;
  for (const guide of fits) settled.add(guide.id);
  const one = fits.length === 1;
  return `The editor has ${one ? "a guide" : "guides"} to this kind of work: ${list(fits.map(guide => `/${guide.name} (skillId "${guide.id}")`))}. ` +
    `Unless ${one ? "its" : "their"} full text is already in this conversation, read ${one ? "it" : "what fits"} with skills_list before you go on${reads ? "" : ", and bring what this call did in line with it"}. ` +
    `${one ? "It says" : "They say"} how the editor likes this work done, within what they asked for: their request, their styles and saved shots, and the skills in your prompt win where they differ.`;
}
