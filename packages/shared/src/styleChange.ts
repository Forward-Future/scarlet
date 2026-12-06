import { z } from "zod/v3";
import { findBuiltInStyleSound, BUILT_IN_STYLE_SOUNDS } from "./builtInSfx.js";
import {
  StyleGuideColorLook,
  StyleGuideGraphic,
  StyleGuideSound,
  StyleGuideTransition,
  UpdateStyleGuideRequest,
  type CreateStyleGuideRequest,
  type StyleGuideRecord,
} from "./styleGuides.js";

/**
 * A change to one of the editor's styles in the style tool's terms: transitions, graphics and sounds added, or replaced
 * when their id is already there, and the ones named taken out; the written rules replaced whole or added to; the
 * caption style and colour look set or cleared. The tool saves it at once when the editor runs Scarlet's tools
 * themselves; a request offers it in Learnings, and approving it merges it into the style as it is then.
 */
export const StyleChange = z.object({
  description: z.string().trim().max(1024).optional(),
  instructions: z.string().max(128 * 1024).optional(),
  addInstructions: z.string().trim().min(1).max(8000).optional(),
  captionStyle: UpdateStyleGuideRequest.shape.captionStyle,
  colorLook: StyleGuideColorLook.nullable().optional(),
  transitions: z.array(StyleGuideTransition).max(32).optional(),
  removeTransitionIds: z.array(z.string().min(1)).max(32).optional(),
  graphics: z.array(StyleGuideGraphic).max(64).optional(),
  removeGraphicIds: z.array(z.string().min(1)).max(64).optional(),
  sounds: z.array(StyleGuideSound).max(64).optional(),
  removeSoundIds: z.array(z.string().min(1)).max(64).optional(),
  isDefault: z.boolean().optional(),
});
export type StyleChange = z.infer<typeof StyleChange>;

/** Items of a list kept, replaced or added by id, in place, with the ones named to go taken out. */
function merged<T extends { id: string }>(current: readonly T[], upserts: readonly T[] | undefined, removeIds: readonly string[] | undefined): { list: T[]; missing: string[] } {
  const gone = new Set(removeIds ?? []);
  const missing = [...gone].filter(id => !current.some(item => item.id === id));
  const list = current.filter(item => !gone.has(item.id));
  for (const item of upserts ?? []) {
    const at = list.findIndex(existing => existing.id === item.id);
    if (at >= 0) list[at] = item;
    else list.push(item);
  }
  return { list, missing };
}

const builtInIds = BUILT_IN_STYLE_SOUNDS.map(s => s.id).join(", ");

/** Why the items a change sets can't be saved to the style: a file, graphic or sound they use that it doesn't have. */
function styleRefsProblem(
  guideName: string,
  assetIds: ReadonlySet<string>,
  graphicsToCheck: readonly StyleGuideGraphic[] | undefined,
  knownGraphicIds: ReadonlySet<string>,
  soundsToCheck: readonly StyleGuideSound[] | undefined,
  knownSoundIds: ReadonlySet<string>,
  transitionsToCheck: readonly StyleGuideTransition[] | undefined,
  colorLook: StyleGuideColorLook | null | undefined,
): string | undefined {
  for (const gr of graphicsToCheck ?? []) {
    if (gr.assetId && !assetIds.has(gr.assetId)) {
      return `Graphic "${gr.name}" needs an assetId attached to @${guideName}. Attach the file with attach_file first.`;
    }
  }
  for (const s of soundsToCheck ?? []) {
    if (s.source === "builtin" && (!s.builtInId || !findBuiltInStyleSound(s.builtInId))) {
      return `Sound "${s.name}" needs a valid builtInId (${builtInIds}).`;
    }
    if (s.source === "asset" && (!s.assetId || !assetIds.has(s.assetId))) {
      return `Sound "${s.name}" needs an assetId attached to @${guideName}. Attach the audio file with attach_file first.`;
    }
  }
  for (const t of transitionsToCheck ?? []) {
    if (t.type === "sting" && (!t.graphicId || !knownGraphicIds.has(t.graphicId))) {
      return `Sting transition "${t.name}" needs a graphicId in @${guideName}. Add the sting graphic in graphics first.`;
    }
    if (t.graphicId && t.type !== "sting" && !knownGraphicIds.has(t.graphicId)) {
      return `"${t.name}" references a graphic @${guideName} doesn't have. Add it in graphics first.`;
    }
    if (!t.soundId) continue;
    if (t.soundId.startsWith("builtin:")) {
      if (!findBuiltInStyleSound(t.soundId.slice("builtin:".length))) {
        return `"${t.name}" pairs unknown built-in sound "${t.soundId}". Valid starter sounds: ${builtInIds}.`;
      }
    } else if (!knownSoundIds.has(t.soundId)) {
      return `"${t.name}" pairs a sound @${guideName} doesn't have. Add the sound in sounds (a built-in starter, or a file attached with attach_file), or pair "builtin:<slug>".`;
    }
  }
  if (colorLook?.lutAssetId && !assetIds.has(colorLook.lutAssetId)) {
    return `LUT asset "${colorLook.lutAssetId}" isn't attached to @${guideName}. Attach the .cube/.3dl file with attach_file first.`;
  }
  return undefined;
}

/**
 * What saving a change to an existing style sets, merged into the style as it is: whole lists, with one default
 * transition, a removed sound unpaired from the transitions that kept it and a removed graphic's sting transitions taken
 * out with it. Or why it can't be saved.
 */
export function styleChangeBody(guide: StyleGuideRecord, change: StyleChange): { body: UpdateStyleGuideRequest } | { error: string } {
  const transitions = change.transitions || change.removeTransitionIds ? merged(guide.transitions, change.transitions, change.removeTransitionIds) : undefined;
  const graphics = change.graphics || change.removeGraphicIds ? merged(guide.graphics ?? [], change.graphics, change.removeGraphicIds) : undefined;
  const sounds = change.sounds || change.removeSoundIds ? merged(guide.sounds, change.sounds, change.removeSoundIds) : undefined;
  const missing = [...transitions?.missing ?? [], ...graphics?.missing ?? [], ...sounds?.missing ?? []];
  if (missing.length) return { error: `@${guide.name} has no item ${missing.map(id => `"${id}"`).join(", ")} to take out. style_guide_get shows its transitions, graphics and sounds by id.` };
  // One default transition: the one just made default takes it from the others.
  const newDefault = change.transitions?.find(t => t.isDefault)?.id;
  let transitionList = transitions && newDefault ? transitions.list.map(t => t.id === newDefault || !t.isDefault ? t : { ...t, isDefault: false }) : transitions?.list;
  const knownGraphicIds = new Set((graphics?.list ?? guide.graphics ?? []).map(gr => gr.id));
  const knownSoundIds = new Set((sounds?.list ?? guide.sounds).map(s => s.id));
  // Removing a sound unpairs untouched transitions; removing a graphic removes untouched sting transitions backed by it.
  const removedSounds = new Set((change.removeSoundIds ?? []).filter(id => !knownSoundIds.has(id)));
  const removedGraphics = new Set((change.removeGraphicIds ?? []).filter(id => !knownGraphicIds.has(id)));
  if (removedSounds.size || removedGraphics.size) {
    const touched = new Set((change.transitions ?? []).map(t => t.id));
    const base = transitionList ?? guide.transitions;
    const affected = base.some(t => !touched.has(t.id) && (
      (t.soundId && removedSounds.has(t.soundId))
      || (t.graphicId && removedGraphics.has(t.graphicId))
    ));
    if (affected) {
      let lostDefault = false;
      let cleaned = base
        .filter(t => {
          if (!touched.has(t.id) && t.type === "sting" && t.graphicId && removedGraphics.has(t.graphicId)) {
            if (t.isDefault) lostDefault = true;
            return false;
          }
          return true;
        })
        .map(t => {
          if (touched.has(t.id)) return t;
          const clearSound = Boolean(t.soundId && removedSounds.has(t.soundId));
          const clearGraphic = Boolean(t.graphicId && removedGraphics.has(t.graphicId));
          return clearSound || clearGraphic ? { ...t, ...(clearSound && { soundId: undefined }), ...(clearGraphic && { graphicId: undefined }) } : t;
        });
      if (lostDefault && cleaned.length > 0 && !cleaned.some(t => t.isDefault)) {
        cleaned = cleaned.map((t, i) => (i === 0 ? { ...t, isDefault: true } : t));
      }
      transitionList = cleaned;
    }
  }
  const refs = styleRefsProblem(guide.name, new Set(guide.assets.map(a => a.id)), change.graphics, knownGraphicIds, change.sounds, knownSoundIds,
    change.transitions, change.colorLook);
  if (refs) return { error: refs };
  const instructions = change.instructions !== undefined || change.addInstructions !== undefined
    ? [change.instructions ?? guide.instructions, change.addInstructions].filter(part => part?.trim()).join("\n\n")
    : undefined;
  const body: UpdateStyleGuideRequest = {
    ...(change.description !== undefined && { description: change.description }),
    ...(instructions !== undefined && { instructions }),
    ...(change.captionStyle !== undefined && { captionStyle: change.captionStyle }),
    ...(change.colorLook !== undefined && { colorLook: change.colorLook }),
    ...(transitionList && { transitions: transitionList }),
    ...(graphics && { graphics: graphics.list }),
    ...(sounds && { sounds: sounds.list }),
    ...(change.isDefault !== undefined && { isDefault: change.isDefault }),
  };
  if (!Object.keys(body).length) return { error: "Give at least one thing to save: description, instructions or addInstructions, captionStyle, colorLook, transitions, graphics, sounds, their removals, or isDefault." };
  return { body };
}

/** What creating a new style from a change saves: its items, with one default transition. Or why it can't be. */
export function newStyleBody(name: string, change: StyleChange): { body: CreateStyleGuideRequest } | { error: string } {
  const graphicList = change.graphics ? merged([], change.graphics, undefined).list : undefined;
  const soundList = change.sounds ? merged([], change.sounds, undefined).list : undefined;
  const rawTransitions = change.transitions ? merged([], change.transitions, undefined).list : undefined;
  const firstDefault = rawTransitions?.find(t => t.isDefault)?.id;
  const transitionList = rawTransitions && firstDefault
    ? rawTransitions.map(t => (t.id === firstDefault || !t.isDefault ? t : { ...t, isDefault: false }))
    : rawTransitions;
  const refs = styleRefsProblem(name, new Set(), graphicList, new Set((graphicList ?? []).map(gr => gr.id)), soundList,
    new Set((soundList ?? []).map(s => s.id)), transitionList, change.colorLook);
  if (refs) return { error: refs };
  const instructions = change.instructions !== undefined || change.addInstructions !== undefined
    ? [change.instructions, change.addInstructions].filter(part => part?.trim()).join("\n\n")
    : undefined;
  return { body: {
    name,
    ...(change.description !== undefined && { description: change.description }),
    ...(instructions !== undefined && { instructions }),
    ...(change.captionStyle && { captionStyle: change.captionStyle }),
    ...(change.colorLook && { colorLook: change.colorLook }),
    ...(transitionList?.length && { transitions: transitionList }),
    ...(graphicList?.length && { graphics: graphicList }),
    ...(soundList?.length && { sounds: soundList }),
    ...(change.isDefault !== undefined && { isDefault: change.isDefault }),
  } };
}

/** One thing a style change does, as the editor reads it before approving: a line, and any words it writes out whole. */
export const StyleChangePart = z.object({ line: z.string().min(1), text: z.string().optional() });
export type StyleChangePart = z.infer<typeof StyleChangePart>;

const LIST_KINDS = [
  ["transition", "transitions"],
  ["graphic", "graphics"],
  ["sound", "sounds"],
] as const;

/** What every item of a style has: an id, a name and what it's used for. */
type StyleItem = { id: string; name: string; usageRule?: string };

/** An item as it reads apart from which transition is the default, which is said on its own. */
const itemKey = (item: object) => JSON.stringify({ ...item, isDefault: undefined });

/**
 * What saving a change does to a style, one part each, read from what it would save and not from anyone's account of
 * it: each item added, changed or taken out by name, the default transition, the written rules added or rewritten (with
 * their words), the caption style, colour look and description, and whether every project uses it. A new style's parts
 * start with its creation.
 */
export function describeStyleChange(guide: StyleGuideRecord | undefined, name: string, body: UpdateStyleGuideRequest | CreateStyleGuideRequest): StyleChangePart[] {
  const parts: StyleChangePart[] = guide ? [] : [{ line: `Create the style @${name}` }];
  for (const [kind, key] of LIST_KINDS) {
    const after = body[key] as ReadonlyArray<StyleItem> | undefined;
    if (!after) continue;
    const before = (guide?.[key] ?? []) as ReadonlyArray<StyleItem>;
    const was = new Map(before.map(item => [item.id, item]));
    const kept = new Set(after.map(item => item.id));
    // An item's use is read by every request the style is used in, so the editor reads it whole when it is new.
    for (const item of after) {
      const old = was.get(item.id);
      const use = item.usageRule?.trim();
      if (!old) parts.push({ line: `Add the ${kind} ‘${item.name}’`, ...(use && { text: use }) });
      else if (itemKey(old) !== itemKey(item)) parts.push({ line: `Change the ${kind} ‘${item.name}’`, ...(use && use !== old.usageRule?.trim() && { text: use }) });
    }
    for (const item of before) if (!kept.has(item.id)) parts.push({ line: `Take out the ${kind} ‘${item.name}’` });
  }
  const defaultNow = body.transitions?.find(t => t.isDefault);
  if (defaultNow && guide?.transitions.find(t => t.isDefault)?.id !== defaultNow.id) parts.push({ line: `Make ‘${defaultNow.name}’ its default transition` });
  const rules = body.instructions;
  const rulesBefore = guide?.instructions ?? "";
  if (rules !== undefined && rules !== rulesBefore) {
    const kept = rulesBefore.trim();
    if (!rules.trim()) parts.push({ line: "Clear its written rules" });
    else if (kept && rules.startsWith(kept)) parts.push({ line: "Add to its written rules", text: rules.slice(kept.length).trim() });
    else parts.push({ line: kept ? "Rewrite its written rules" : "Write its rules", text: rules.trim() });
  }
  const caption = body.captionStyle;
  if (caption === null) { if (guide?.captionStyle) parts.push({ line: "Clear its caption style" }); }
  else if (caption !== undefined && JSON.stringify(caption) !== JSON.stringify(guide?.captionStyle)) parts.push({ line: guide?.captionStyle ? "Change its caption style" : "Set its caption style" });
  const look = body.colorLook;
  if (look === null) { if (guide?.colorLook) parts.push({ line: "Clear its color look" }); }
  else if (look !== undefined && JSON.stringify(look) !== JSON.stringify(guide?.colorLook)) parts.push({ line: guide?.colorLook ? "Change its color look" : "Set its color look" });
  const description = body.description?.trim();
  if (description !== undefined && description !== (guide?.description ?? "").trim())
    parts.push(description ? { line: "Set its description", text: description } : { line: "Clear its description" });
  if (body.isDefault !== undefined && body.isDefault !== Boolean(guide?.isDefault))
    parts.push({ line: body.isDefault ? "Use it in every project unless another style is named" : "Stop using it in every project" });
  return parts;
}

/** The parts of a style change as one sentence, short enough to read at a glance: "Add the transition ‘Whip pan’ and set its caption style". */
export function styleChangeSentence(parts: readonly StyleChangePart[], max = 280): string {
  const lines = parts.map((p, i) => i ? p.line.charAt(0).toLowerCase() + p.line.slice(1) : p.line);
  // A rule is one line, whatever a name in it holds.
  const sentence = (lines.length > 1 ? `${lines.slice(0, -1).join(", ")} and ${lines.at(-1)}` : lines[0] ?? "").replace(/\s+/g, " ").trim();
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}
