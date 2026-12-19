/**
 * Updating a saved Learn study three ways: from what the study last saved, to Learn's draft now and to the saved style
 * as the editor has it now. What only Learn changed comes over, what only the editor changed stays, and where both
 * changed the same thing the editor's stands.
 */
import { findBuiltInStyleSound, mergeText, type LearnStyleDraft, type StyleGuideRecord, type StyleGuideTransition } from "@scarlet/shared";
import { sameJson } from "@scarlet/timeline";

/** What a study writes to its saved style. */
export type LearnStyleValues = Omit<LearnStyleDraft, "preview">;

/** A style's transitions, and what they can use. */
type Pairings = Pick<LearnStyleValues, "transitions" | "graphics" | "sounds">;

const find = <T extends { id: string }>(list: readonly T[], id?: string) => list.find(item => item.id === id);
const defaultOf = (transitions: readonly StyleGuideTransition[]) => transitions.find(t => t.isDefault)?.id;
/** The same transitions with that one the default, or with none. */
const marked = (transitions: readonly StyleGuideTransition[], id?: string) => transitions.map(t => ({ ...t, isDefault: t.id === id }));

/**
 * A style as its own page leaves it when something is taken out: a transition lets go of a sound that has gone, a sting
 * goes with its graphic, and the first transition left takes over from a default that went. Given the style `before` a
 * removal, only what that took out counts. A built-in sound needs no place in the list.
 */
export function withoutLostPairings<T extends Pairings>(style: T, before?: Pairings): T {
  const noGraphic = (id?: string) => !!id && !find(style.graphics, id) && (!before || !!find(before.graphics, id));
  const noSound = (id?: string) => !!id && !find(style.sounds, id)
    && (before ? !!find(before.sounds, id) : !id.startsWith("builtin:") && !findBuiltInStyleSound(id));
  const left = style.transitions.filter(t => t.type !== "sting" || !noGraphic(t.graphicId)).map(t => ({
    ...t,
    ...(noGraphic(t.graphicId) && { graphicId: undefined }),
    ...(noSound(t.soundId) && { soundId: undefined }),
  }));
  const was = defaultOf((before ?? style).transitions);
  if (was && left[0] && !left.some(t => t.isDefault || t.id === was)) left[0].isDefault = true;
  return { ...style, transitions: left };
}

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

/** A list of transitions, graphics or sounds, each item by its id and whole. One that `stays` is kept though Learn took it out. */
export function mergeItems<T extends { id: string }>(base: readonly T[], editor: readonly T[], learn: readonly T[], stays: (id: string) => boolean = () => false): T[] {
  const out: T[] = [];
  for (const mine of editor) {
    const was = find(base, mine.id), theirs = find(learn, mine.id);
    // One Learn has taken out goes, unless the editor added or changed it.
    if (!theirs) {
      if (!was || !sameJson(mine, was) || stays(mine.id)) out.push(mine);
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

/**
 * The saved style with what Learn changed since `base` brought over, and Learn's side of it for the next Update to start
 * from. Lines of its instructions go as a skill's do.
 */
export function mergeLearnStyle(base: LearnStyleValues, editor: StyleGuideRecord, learn: LearnStyleValues): { style: LearnStyleValues; lastSave: LearnStyleValues } {
  // Which transition is the default is one choice for the whole list, so it is merged on its own. One that only went with
  // the transition the editor took out isn't one they moved.
  const was = defaultOf(base.transitions), mine = defaultOf(editor.transitions), learns = defaultOf(learn.transitions);
  const moved = mine !== was && !!find(editor.transitions, mine ?? was);
  const last = marked(base.transitions), editors = marked(editor.transitions), learned = marked(learn.transitions);

  // A transition that only let go of what the editor took out of the style isn't one they changed.
  const letGo = withoutLostPairings({ ...editor, transitions: last }, { ...base, transitions: last }).transitions;
  const before = last.map(t => find(letGo, t.id) ?? t);
  const changed = (t?: StyleGuideTransition) => !!t && !sameJson(t, find(before, t.id));
  // The transitions they changed and the default they chose stay, with what those use.
  const own = editors.flatMap(t => changed(t) ? t : moved && t.id === mine ? find(learned, t.id) ?? t : []);
  const graphics = mergeItems(base.graphics, editor.graphics, learn.graphics, id => own.some(t => t.graphicId === id));
  const sounds = mergeItems(base.sounds, editor.sounds, learn.sounds, id => own.some(t => t.soundId === id));
  const merged = mergeItems(before, editors, learned, id => !!find(own, id));
  const { transitions } = withoutLostPairings({ transitions: merged, graphics, sounds });

  // One Learn took out stays the default while the style still has it. Where the style lacks the one to be marked, its
  // own default stays, or the first transition takes over.
  const chosen = moved ? mine : learns ?? (find(learned, was) ? undefined : find(transitions, was)?.id);
  const one = chosen && (find(transitions, chosen) ?? find(transitions, mine) ?? (mine ? transitions[0] : undefined))?.id;

  // Learn's transitions as they reached the style, so what the style let go of here isn't taken for the editor's change
  // next time. One the editor took out is remembered too, and so stays out.
  const reached = learned.flatMap(t => {
    const saved = find(transitions, t.id);
    if (saved) return changed(find(editors, t.id)) ? t : saved;
    return find(last, t.id) && !find(editors, t.id) ? t : [];
  });
  return {
    style: {
      description: mergeValue(base.description, editor.description, learn.description),
      instructions: mergeText(base.instructions, editor.instructions, learn.instructions, false).text,
      captionStyle: mergeFields(base.captionStyle, editor.captionStyle, learn.captionStyle),
      transitions: marked(transitions, one),
      graphics,
      sounds,
      colorLook: mergeValue(base.colorLook, editor.colorLook, learn.colorLook),
    },
    lastSave: { ...learn, transitions: marked(reached, moved ? learns : one) },
  };
}
