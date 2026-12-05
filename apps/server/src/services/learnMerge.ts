/**
 * Updating a saved Learn study three ways: from what the study last saved, to Learn's draft now and to the saved style
 * as the editor has it now. What only Learn changed comes over, what only the editor changed stays, and where both
 * changed the same thing the editor's stands.
 */
import { mergeText, type LearnStyleDraft, type StyleGuideRecord } from "@scarlet/shared";
import { sameJson } from "@scarlet/timeline";

/** What a study writes to its saved style. */
export type LearnStyleValues = Omit<LearnStyleDraft, "preview">;

/** Learn's value where the editor left it as Learn last saved it, otherwise the editor's. */
export function mergeValue<T>(base: T, editor: T, learn: T): T {
  return sameJson(editor, base) ? learn : editor;
}

/** Each setting on its own, as a caption style's font and colour are. */
function mergeFields<T extends object>(base: T | undefined, editor: T | undefined, learn: T | undefined): T | undefined {
  const get = (value: T | undefined, key: string) => (value as Record<string, unknown> | undefined)?.[key];
  const out: Record<string, unknown> = {};
  for (const key of new Set([base, editor, learn].flatMap(value => Object.keys(value ?? {})))) {
    const value = mergeValue(get(base, key), get(editor, key), get(learn, key));
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length ? out as T : undefined;
}

/** A list of transitions, graphics or sounds, each item by its id and whole. */
export function mergeItems<T extends { id: string }>(base: readonly T[], editor: readonly T[], learn: readonly T[]): T[] {
  const find = (list: readonly T[], id: string) => list.find(item => item.id === id);
  const out: T[] = [];
  for (const mine of editor) {
    const was = find(base, mine.id), theirs = find(learn, mine.id);
    // One Learn has taken out goes, unless the editor added or changed it.
    if (!theirs) {
      if (!was || !sameJson(mine, was)) out.push(mine);
    } else out.push(was ? mergeValue(was, mine, theirs) : mine);
  }
  // One Learn added since goes after what comes before it in Learn's list. One the editor took out stays out.
  learn.forEach((item, i) => {
    if (find(editor, item.id) || find(base, item.id)) return;
    const before = learn.slice(0, i).findLast(other => find(out, other.id));
    const after = learn.slice(i + 1).find(other => find(out, other.id));
    const at = before ? out.findIndex(o => o.id === before.id) + 1 : after ? out.findIndex(o => o.id === after.id) : out.length;
    out.splice(at, 0, item);
  });
  return out;
}

/** The saved style with what Learn changed since `base` brought over. Lines of its instructions go as a skill's do. */
export function mergeLearnStyle(base: LearnStyleValues, editor: StyleGuideRecord, learn: LearnStyleValues): LearnStyleValues {
  return {
    description: mergeValue(base.description, editor.description, learn.description),
    instructions: mergeText(base.instructions, editor.instructions, learn.instructions).text,
    captionStyle: mergeFields(base.captionStyle, editor.captionStyle, learn.captionStyle),
    transitions: mergeItems(base.transitions, editor.transitions, learn.transitions),
    graphics: mergeItems(base.graphics, editor.graphics, learn.graphics),
    sounds: mergeItems(base.sounds, editor.sounds, learn.sounds),
    colorLook: mergeValue(base.colorLook, editor.colorLook, learn.colorLook),
  };
}
