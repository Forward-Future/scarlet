/** Reusable visual, caption, motion, sound, and color style guides. */
import { z } from "zod/v3";
import { CaptionStyle, Grade, Id, RenderColor, SavedShot, SHOT_LIMITS, TransitionDirection, TransitionPackMode, TransitionType } from "@scarlet/timeline";
import { RunChoice } from "./agents.js";
import { BUILT_IN_STYLE_SOUNDS, findBuiltInStyleSound } from "./builtInSfx.js";
import { ownWords } from "./replyQuote.js";
import { SkillSlug } from "./skills.js";

export const StyleGuideSlug = SkillSlug;

/** Maximum string lengths enforced on saved style guides (shared by Zod schemas and SQLite write triggers). */
export const STYLE_GUIDE_LIMITS = {
  usageRule: 500,
  itemName: 80,
  graphicPlacement: 80,
  graphicHtml: 256 * 1024,
  transitionPackId: 128,
  transitionPackName: 120,
  transitionSoundId: 120,
  soundBuiltInId: 64,
  colorLookName: 80,
  colorLookNotes: 500,
  colorLookLutName: 255,
  assetName: 255,
  assetMime: 200,
  backdropName: 255,
  backdropProjectName: 255,
  description: 1024,
  instructions: 128 * 1024,
} as const;

/** A brand asset (font, logo, screenshot, sound effect, video/graphic clip, `.cube`/`.3dl` LUT, brand doc) stored with a style guide. */
export const StyleGuideAsset = z.object({
  id: Id,
  name: z.string().min(1).max(STYLE_GUIDE_LIMITS.assetName),
  size: z.number().int().nonnegative(),
  mime: z.string().max(STYLE_GUIDE_LIMITS.assetMime).optional(),
  duration: z.number().positive().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  hasAlpha: z.boolean().optional(),
  hasAudio: z.boolean().optional(),
  createdAt: z.string().datetime().optional(),
});
export type StyleGuideAsset = z.infer<typeof StyleGuideAsset>;

/** Metadata for a style guide's rendered 16:9 preview sheet. */
export const StyleGuidePreview = z.object({
  updatedAt: z.string().datetime(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type StyleGuidePreview = z.infer<typeof StyleGuidePreview>;

/** Custom footage (uploaded image/video or clip from an existing Scarlet project) used behind design previews. */
export const StyleGuidePreviewBackdrop = z.object({
  kind: z.enum(["image", "video"]),
  name: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.backdropName),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  duration: z.number().positive().optional(),
  sourceProjectId: Id.optional(),
  sourceProjectName: z.string().trim().max(STYLE_GUIDE_LIMITS.backdropProjectName).optional(),
  sourceMediaId: Id.optional(),
  sourceTime: z.number().nonnegative().optional(),
  updatedAt: z.string().datetime(),
});
export type StyleGuidePreviewBackdrop = z.infer<typeof StyleGuidePreviewBackdrop>;

/** One available clip from an existing Scarlet project that can be used in the design preview. */
export const StyleGuidePreviewSourceClip = z.object({
  mediaId: Id,
  name: z.string().min(1),
  kind: z.enum(["video", "image"]),
  duration: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  suggestedTime: z.number().nonnegative(),
});
export type StyleGuidePreviewSourceClip = z.infer<typeof StyleGuidePreviewSourceClip>;

/** An existing Scarlet project and its available clips for the design preview picker. */
export const StyleGuidePreviewSourceProject = z.object({
  projectId: Id,
  projectName: z.string(),
  updatedAt: z.string().optional(),
  clips: z.array(StyleGuidePreviewSourceClip),
});
export type StyleGuidePreviewSourceProject = z.infer<typeof StyleGuidePreviewSourceProject>;

/** JSON request to set a style guide's design preview background from disk, an existing project video, or a style asset. */
export const SetStyleGuidePreviewBackdropRequest = z.object({
  path: z.string().min(1).max(4096).optional(),
  projectId: Id.optional(),
  mediaId: Id.optional(),
  assetId: Id.optional(),
  time: z.number().nonnegative().max(86400).optional(),
  mode: z.enum(["video", "image"]).optional(),
});
export type SetStyleGuidePreviewBackdropRequest = z.infer<typeof SetStyleGuidePreviewBackdropRequest>;

export const StyleGuideGraphicKind = z.enum(["graphic", "overlay", "sting", "intro", "outro"]);
export type StyleGuideGraphicKind = z.infer<typeof StyleGuideGraphicKind>;

/** The seconds of a design's own `duration` it sits still in, for a page that doesn't read its length: drawn longer or shorter, only this part changes. */
const StyleGuideGraphicHold = z.object({ start: z.number().nonnegative(), end: z.number().nonnegative() }).refine(h => h.end >= h.start, { message: "end must be >= start" });

const StyleGuideGraphicObject = z.object({
  id: Id,
  name: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.itemName),
  kind: StyleGuideGraphicKind.default("graphic"),
  /** StyleGuideAsset id for a file-backed image or video (PNG, WebP, MOV, MP4, WebM, etc.). */
  assetId: Id.optional(),
  /** Complete HTML/CSS source for a motion graphic Scarlet can draw (or redraw with new words per video). */
  html: z.string().max(STYLE_GUIDE_LIMITS.graphicHtml).optional(),
  /** True when Scarlet redraws this graphic's words each time it is used (e.g. a speaker's name on a lower third). */
  editableText: z.boolean().default(false),
  /** Probed or default duration in seconds (omitted for static overlays). */
  duration: z.number().positive().max(600).optional(),
  hold: StyleGuideGraphicHold.optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  hasAlpha: z.boolean().optional(),
  hasAudio: z.boolean().optional(),
  /** Default volume level in dB when the file carries audio (e.g. -12 dB). */
  volumeDb: z.number().min(-48).max(6).optional(),
  /** Suggested placement on screen (e.g. "top right", "lower left", "full screen"). */
  placement: z.string().trim().max(STYLE_GUIDE_LIMITS.graphicPlacement).optional(),
  /** Editorial usage rule, e.g. "Covers the join on Topic change". */
  usageRule: z.string().trim().max(STYLE_GUIDE_LIMITS.usageRule).default(""),
});

/** Draft graphic item accepted by `style_guide_update`: existing graphics may omit `html` to preserve their saved HTML. */
export const StyleGuideGraphicDraft = StyleGuideGraphicObject;
export type StyleGuideGraphicDraft = z.infer<typeof StyleGuideGraphicDraft>;

/** A reusable visual asset in a style guide: a sting, overlay/corner bug, intro/outro clip, or motion graphic. */
export const StyleGuideGraphic = StyleGuideGraphicObject.refine(
  g => Boolean(g.assetId || g.html?.trim()),
  { message: "Provide an attached file (assetId) or HTML source (html)." },
);
export type StyleGuideGraphic = z.infer<typeof StyleGuideGraphic>;

/**
 * A saved shot in a style. It keeps its own copy of every design it is drawn from, so it stays as the editor saved it
 * whatever is changed in or taken out of the style's `graphics`.
 */
export const StyleGuideShot = SavedShot.extend({
  designs: z.array(StyleGuideGraphic).max(SHOT_LIMITS.layers).optional(),
});
export type StyleGuideShot = z.infer<typeof StyleGuideShot>;

/** A design by id or name: one of the style's graphics, or one a saved shot keeps for itself. */
export function styleGuideDesign(guide: { graphics?: readonly StyleGuideGraphic[]; shots?: readonly StyleGuideShot[] }, ref: string): StyleGuideGraphic | undefined {
  const all = [...guide.graphics ?? [], ...(guide.shots ?? []).flatMap(s => s.designs ?? [])], name = ref.trim().toLowerCase();
  return all.find(g => g.id === ref.trim()) ?? all.find(g => g.name.toLowerCase() === name);
}

/** A saved shot by id or name. */
export function styleGuideShot(guide: { shots?: readonly StyleGuideShot[] }, ref: string): StyleGuideShot | undefined {
  const name = ref.trim().toLowerCase();
  return guide.shots?.find(s => s.id === ref.trim()) ?? guide.shots?.find(s => s.name.toLowerCase() === name);
}

/** Shots as they leave this computer in a style file or a kit. The still of each, and the video it was kept from, are the maker's own. */
export const portableShots = (shots: readonly StyleGuideShot[] = []): StyleGuideShot[] =>
  shots.map(({ pictureAssetId: _picture, from: _from, ...shot }) => shot);

/** What the editor can ask for about shots they kept, each named by id or name. How one looks is kept from a video. */
export const StyleGuideShotEdits = z.object({
  shots: z.array(z.object({
    id: z.string().min(1).describe("Its id or name"),
    name: z.string().trim().min(1).max(SHOT_LIMITS.name).optional(),
    when: z.string().trim().min(1).max(SHOT_LIMITS.when).optional(),
  })).max(SHOT_LIMITS.perStyle).optional().describe("Saved shots to rename, or to say anew when each is for. How one looks is kept from a video: timeline_propose offerShot"),
  removeShotIds: z.array(z.string().min(1)).max(SHOT_LIMITS.perStyle).optional().describe("Saved shots to take out, by id or name"),
});
export type StyleGuideShotEdits = z.infer<typeof StyleGuideShotEdits>;

/** A style's saved shots with those edits made, or why they can't be. Undefined when none were asked for. */
export function editShots(guide: { name: string; shots?: readonly StyleGuideShot[] }, { shots: words = [], removeShotIds: out = [] }: StyleGuideShotEdits): { shots: StyleGuideShot[]; error?: undefined } | { error: string; shots?: undefined } | undefined {
  if (!words.length && !out.length) return undefined;
  const said = (names: readonly string[]) => names.map(name => `“${name}”`).join(", ");
  const lost = [...out, ...words.map(s => s.id)].filter(ref => !styleGuideShot(guide, ref));
  if (lost.length) return { error: `@${guide.name} has no saved shot ${said(lost)}. ${guide.shots?.length ? `It has ${said(guide.shots.map(s => s.name))}.` : "It has none."}` };
  const gone = new Set(out.map(ref => styleGuideShot(guide, ref)!.id)), changed = new Map(words.map(({ id, ...said }) => [styleGuideShot(guide, id)!.id, said]));
  const shots = guide.shots!.filter(s => !gone.has(s.id)).map(s => ({ ...s, ...changed.get(s.id) }));
  const twice = shots.filter((s, i) => shots.findIndex(o => o.name.toLowerCase() === s.name.toLowerCase()) !== i);
  return twice.length ? { error: `@${guide.name} would have two saved shots called ${said(twice.map(s => s.name))}. Give each its own name.` } : { shots };
}

export const StyleGuideTransitionType = z.enum([...TransitionType.options, "sting"]);
export type StyleGuideTransitionType = z.infer<typeof StyleGuideTransitionType>;

/** A preferred transition saved in a style guide, optionally backed by a sting graphic or paired with a sound effect. */
export const StyleGuideTransition = z.object({
  id: Id,
  name: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.itemName),
  type: StyleGuideTransitionType,
  /** Seconds, centred on the join. */
  duration: z.number().positive().max(10).default(0.4),
  direction: TransitionDirection.default("left"),
  /** Dip colour when type === "dip". */
  color: RenderColor.optional(),
  /** StyleGuideGraphic id when type === "sting". */
  graphicId: Id.optional(),
  /** type === "pack": the imported transition pack it plays, its name and how it composites, as a timeline transition has them. */
  packId: z.string().max(STYLE_GUIDE_LIMITS.transitionPackId).optional(),
  packName: z.string().max(STYLE_GUIDE_LIMITS.transitionPackName).optional(),
  packMode: TransitionPackMode.optional(),
  /** Optional sound effect id: either a `StyleGuideSound.id` in this guide or `"builtin:<slug>"`. */
  soundId: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.transitionSoundId).optional(),
  /** Editorial usage rule, e.g. "Default between sections". */
  usageRule: z.string().trim().max(STYLE_GUIDE_LIMITS.usageRule).default(""),
  isDefault: z.boolean().default(false),
});
export type StyleGuideTransition = z.infer<typeof StyleGuideTransition>;

/** A reusable sound effect in a style guide (either built-in starter SFX or an attached custom audio asset). */
export const StyleGuideSound = z.object({
  id: Id,
  name: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.itemName),
  source: z.enum(["builtin", "asset"]),
  /** Starter SFX slug when `source === "builtin"` (e.g. "soft-whoosh"). */
  builtInId: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.soundBuiltInId).optional(),
  /** StyleGuideAsset id when `source === "asset"`. */
  assetId: Id.optional(),
  /** Default volume level in dB relative to full scale (e.g. -14 dB). */
  volumeDb: z.number().min(-48).max(6).default(-14),
  /** Duration in seconds when known. */
  duration: z.number().positive().max(120).optional(),
  /** Editorial usage rule, e.g. "Plays when lower thirds enter". */
  usageRule: z.string().trim().max(STYLE_GUIDE_LIMITS.usageRule).default(""),
});
export type StyleGuideSound = z.infer<typeof StyleGuideSound>;

/** Reusable video color adjustments matching Scarlet's `color` effect parameters. */
export const StyleGuideColorAdjustments = z.object({
  exposure: z.number().min(-3).max(3).default(0),
  contrast: z.number().min(0).max(3).default(1),
  saturation: z.number().min(0).max(3).default(1),
  warmth: z.number().min(-1).max(1).default(0),
  tint: z.number().min(-1).max(1).default(0),
  shadows: z.number().min(-1).max(1).default(0),
  highlights: z.number().min(-1).max(1).default(0),
  blacks: z.number().min(-1).max(1).default(0),
  whites: z.number().min(-1).max(1).default(0),
  gamma: z.number().min(0.1).max(10).default(1),
});
export type StyleGuideColorAdjustments = z.infer<typeof StyleGuideColorAdjustments>;

/** A style keeps only the selected stills, separately from the footage they came from. */
const ColorReferences = z.array(z.object({
  assetId: Id,
  label: z.string().trim().min(1).max(120).optional(),
}).strict()).max(8);

const StyleGrade = Grade.omit({ mask: true, matte: true });
const LutPurpose = z.enum(["look", "conversion"]).describe("look grades ordinary color after camera conversion, conversion includes its own camera transform");

/** Saved camera color look and optional examples of the intended result. */
export const StyleGuideColorLook = z.object({
  name: z.string().trim().max(STYLE_GUIDE_LIMITS.colorLookName).default(""),
  notes: z.string().trim().max(STYLE_GUIDE_LIMITS.colorLookNotes).default(""),
  /** Optional `.cube`/`.3dl` LUT asset id stored in `StyleGuideRecord.assets`. */
  lutAssetId: Id.optional(),
  grade: StyleGrade.optional(),
  references: ColorReferences.optional(),
  lutPurpose: LutPurpose.optional(),
  lutName: z.string().trim().max(STYLE_GUIDE_LIMITS.colorLookLutName).optional(),
  adjustments: StyleGuideColorAdjustments.default({}),
});
export type StyleGuideColorLook = z.infer<typeof StyleGuideColorLook>;

/** A linked computer on an earlier Scarlet drops any field added here or inside. STYLE_FORMAT in the engine's devices/library.ts says what to add there to keep it. */
export const StyleGuideRecord = z.object({
  id: Id,
  /** Slug referenced as @name in chat or in skills. */
  name: StyleGuideSlug,
  description: z.string().default(""),
  /** Design direction, tokens, typography, and motion rules maintained by Scarlet. */
  instructions: z.string().default(""),
  /** Structured caption style defaults (font, weight, color, box, outline, position, accent) applied by captions_generate. */
  captionStyle: CaptionStyle.partial().optional(),
  /** When true, this style applies automatically to captions, graphics, transitions, sounds, and color across projects unless overridden with @name. */
  isDefault: z.boolean().default(false),
  assets: z.array(StyleGuideAsset).default([]),
  preview: StyleGuidePreview.optional(),
  /** Optional custom footage (uploaded image/video or clip from an existing project) shown behind graphics, transitions, and color look previews. */
  previewBackdrop: StyleGuidePreviewBackdrop.optional(),
  /** Preferred clip transitions and optional paired sounds or sting graphics. */
  transitions: z.array(StyleGuideTransition).default([]),
  /** Reusable visual graphics, overlays, stings, intros and outros. */
  graphics: z.array(StyleGuideGraphic).default([]),
  /** Saved sound effects (built-in starters or custom audio assets) with mix levels and usage rules. */
  sounds: z.array(StyleGuideSound).default([]),
  /** Saved shots: whole layouts the editor approved in a video, laid again with new content. A linked computer that hasn't updated sends none. */
  shots: z.array(StyleGuideShot).optional(),
  /** Saved reusable camera color look (adjustments and/or `.cube`/`.3dl` LUT). */
  colorLook: StyleGuideColorLook.optional(),
  /** How this style was created (e.g. "graphic" when saved from an edit card). */
  source: z.string().optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
});
export type StyleGuideRecord = z.infer<typeof StyleGuideRecord>;

export const CreateStyleGuideRequest = z.object({
  name: StyleGuideSlug,
  description: z.string().max(STYLE_GUIDE_LIMITS.description).optional(),
  instructions: z.string().max(STYLE_GUIDE_LIMITS.instructions).optional(),
  captionStyle: CaptionStyle.partial().optional(),
  isDefault: z.boolean().optional(),
  transitions: z.array(StyleGuideTransition).max(32).optional(),
  graphics: z.array(StyleGuideGraphic).max(64).optional(),
  sounds: z.array(StyleGuideSound).max(64).optional(),
  shots: z.array(StyleGuideShot).max(SHOT_LIMITS.perStyle).optional(),
  colorLook: StyleGuideColorLook.optional(),
});
export type CreateStyleGuideRequest = z.infer<typeof CreateStyleGuideRequest>;

export const UpdateStyleGuideRequest = z.object({
  name: StyleGuideSlug.optional(),
  description: z.string().max(STYLE_GUIDE_LIMITS.description).optional(),
  instructions: z.string().max(STYLE_GUIDE_LIMITS.instructions).optional(),
  captionStyle: CaptionStyle.partial().nullable().optional(),
  isDefault: z.boolean().optional(),
  transitions: z.array(StyleGuideTransition).max(32).optional(),
  graphics: z.array(StyleGuideGraphic).max(64).optional(),
  sounds: z.array(StyleGuideSound).max(64).optional(),
  shots: z.array(StyleGuideShot).max(SHOT_LIMITS.perStyle).optional(),
  colorLook: StyleGuideColorLook.nullable().optional(),
  /** The `updatedAt` of the copy this was made on. The save is refused once the style has another, and isn't checked without this. */
  baseUpdatedAt: StyleGuideRecord.shape.updatedAt,
});
export type UpdateStyleGuideRequest = z.infer<typeof UpdateStyleGuideRequest>;

/** Ask Scarlet to design or update a style guide in chat, optionally with files attached to the message. */
export const EditStyleGuideRequest = RunChoice.extend({
  prompt: z.string().trim().default(""),
  attachments: z.array(StyleGuideAsset.pick({ id: true, name: true, size: true, mime: true })).max(20).optional(),
}).refine(
  body => body.prompt.length > 0 || (body.attachments?.length ?? 0) > 0,
  { message: "Describe a look or attach a file.", path: ["prompt"] },
);
export type EditStyleGuideRequest = z.infer<typeof EditStyleGuideRequest>;

/** What Scarlet saves to a style guide during a style_guide_edit task. */
export const TaskStyleGuideDraft = z.object({
  description: z.string().trim().max(STYLE_GUIDE_LIMITS.description).regex(/^[^\r\n]*$/).optional(),
  instructions: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.instructions).optional(),
  captionStyle: CaptionStyle.partial().optional().describe("Structured caption style matching this guide (fontFamily or attached .woff2/.ttf/.otf font path, fontWeight, fontSize, color, backgroundColor, borderRadius, backdropBlur, outlineColor, outlineWidth, shadow, y, align, maxWidth, uppercase, highlightColor, highlightStyle, animation)"),
  transitions: z.array(StyleGuideTransition).max(32).optional(),
  graphics: z.array(StyleGuideGraphicDraft).max(64).optional(),
  sounds: z.array(StyleGuideSound).max(64).optional(),
  colorLook: StyleGuideColorLook.nullable().optional(),
});
export type TaskStyleGuideDraft = z.infer<typeof TaskStyleGuideDraft>;

/** Import a built-in or style-guide sound effect into a project's media library for timeline placement. */
export const ImportStyleGuideSoundRequest = z.object({
  styleGuideId: Id.optional(),
  soundId: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.transitionSoundId).optional(),
  builtInId: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.soundBuiltInId).optional(),
  assetId: Id.optional(),
}).refine(
  body => Boolean(body.builtInId || (body.styleGuideId && (body.soundId || body.assetId))),
  { message: "Provide builtInId, or styleGuideId with soundId or assetId." },
);
export type ImportStyleGuideSoundRequest = z.infer<typeof ImportStyleGuideSoundRequest>;

/** Import a reusable graphic, sting, overlay, intro/outro, or sound from a style guide into a project's Media. */
export const ImportStyleGuideMediaRequest = z.object({
  styleGuideId: Id.optional(),
  graphicId: Id.optional(),
  soundId: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.transitionSoundId).optional(),
  builtInId: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.soundBuiltInId).optional(),
  assetId: Id.optional(),
}).refine(
  body => Boolean(body.builtInId || (body.styleGuideId && (body.graphicId || body.soundId || body.assetId))),
  { message: "Provide builtInId, or styleGuideId with graphicId, soundId, or assetId." },
);
export type ImportStyleGuideMediaRequest = z.infer<typeof ImportStyleGuideMediaRequest>;

/** Active style guide resolved for a task (explicit @mention, skill @mention, or library Default). */
export const ActiveStyleGuide = z.object({
  id: Id,
  name: StyleGuideSlug,
  description: z.string(),
  instructions: z.string(),
  captionStyle: CaptionStyle.partial().optional(),
  reason: z.enum(["mentioned", "skill", "default"]),
  /** The guide that names it, where the prompt only describes that guide: the style is for its work alone. */
  forGuide: z.string().optional(),
  assets: z.array(StyleGuideAsset.extend({ path: z.string() })),
  transitions: z.array(StyleGuideTransition).optional(),
  graphics: z.array(StyleGuideGraphicObject.extend({ volumeLinear: z.number().optional() })).optional(),
  sounds: z.array(StyleGuideSound.extend({ volumeLinear: z.number() })).optional(),
  shots: z.array(StyleGuideShot).optional(),
  colorLook: StyleGuideColorLook.extend({ lutFile: z.string().optional(), lutPath: z.string().optional() }).optional(),
});
export type ActiveStyleGuide = z.infer<typeof ActiveStyleGuide>;

/** Render a 16:9 still HTML style sheet preview for a style guide. */
export const StyleGuidePreviewRenderRequest = z.object({
  html: z.string().min(1).max(512 * 1024),
  width: z.number().int().positive().max(3840).optional(),
  height: z.number().int().positive().max(2160).optional(),
  at: z.number().nonnegative().max(60).optional(),
});
export type StyleGuidePreviewRenderRequest = z.infer<typeof StyleGuidePreviewRenderRequest>;

export const StyleGuidePreviewRenderResponse = z.object({
  styleGuide: StyleGuideRecord.optional(),
  missingFonts: z.array(z.object({ family: z.string(), sample: z.string() })),
  installedFonts: z.array(z.string()).optional(),
  problems: z.array(z.string()),
  width: z.number(),
  height: z.number(),
  jpeg: z.string().optional(),
});
export type StyleGuidePreviewRenderResponse = z.infer<typeof StyleGuidePreviewRenderResponse>;

/** Whole whitespace-delimited @tokens, used to locate style mentions in the composer. */
export function styleGuideCommands(draft: string) {
  return Array.from(ownWords(draft).matchAll(/(?:^|\s)(@([a-z0-9][a-z0-9-]*)?)(?=\s|$)/gi), match => {
    const end = match.index + match[0].length;
    return { start: end - match[1]!.length, end, name: (match[2] ?? "").toLowerCase() };
  });
}

/** Unique @style-name slugs referenced in chat text or skill instructions (ignoring emails). */
export function styleGuideMentions(text: string): string[] {
  const names = Array.from(
    ownWords(text).matchAll(/(?:^|[\s(])[*`"'“‘]*@([a-z0-9][a-z0-9-]*)(?=[\s.,;:!?)*`"'’”]|$)/gim),
    match => match[1]!.toLowerCase(),
  );
  return [...new Set(names)];
}

/** Turn a free-form label into a valid StyleGuideSlug, or empty string if none remains. */
export function slugifyStyleGuideName(text: string): string {
  return text
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Portable JSON definition for importing/exporting a Style Guide's full settings in one file. */
const StyleGuideDefinitionSoundInput = z.object({
  id: Id.optional(),
  name: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.itemName).optional(),
  source: z.enum(["builtin", "asset"]).optional(),
  builtInId: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.soundBuiltInId).optional(),
  builtin: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.soundBuiltInId).optional(),
  assetId: Id.optional(),
  volumeDb: z.number().min(-48).max(6).optional(),
  duration: z.number().positive().max(120).optional(),
  usageRule: z.string().trim().max(STYLE_GUIDE_LIMITS.usageRule).optional(),
});

const StyleGuideDefinitionGraphicInput = z.object({
  id: Id.optional(),
  name: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.itemName),
  kind: StyleGuideGraphicKind.optional(),
  assetId: Id.optional(),
  html: z.string().max(STYLE_GUIDE_LIMITS.graphicHtml).optional(),
  editableText: z.boolean().optional(),
  duration: z.number().positive().max(600).optional(),
  hold: StyleGuideGraphicHold.optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  hasAlpha: z.boolean().optional(),
  hasAudio: z.boolean().optional(),
  volumeDb: z.number().min(-48).max(6).optional(),
  placement: z.string().trim().max(STYLE_GUIDE_LIMITS.graphicPlacement).optional(),
  usageRule: z.string().trim().max(STYLE_GUIDE_LIMITS.usageRule).optional(),
});

const StyleGuideDefinitionTransitionInput = z.object({
  id: Id.optional(),
  name: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.itemName),
  type: StyleGuideTransitionType,
  duration: z.number().positive().max(10).optional(),
  direction: TransitionDirection.optional(),
  color: RenderColor.optional(),
  graphicId: Id.optional(),
  graphic: z.string().trim().min(1).max(120).optional(),
  packId: z.string().max(STYLE_GUIDE_LIMITS.transitionPackId).optional(),
  packName: z.string().max(STYLE_GUIDE_LIMITS.transitionPackName).optional(),
  packMode: TransitionPackMode.optional(),
  soundId: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.transitionSoundId).optional(),
  sound: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.transitionSoundId).optional(),
  usageRule: z.string().trim().max(STYLE_GUIDE_LIMITS.usageRule).optional(),
  isDefault: z.boolean().optional(),
});

const StyleGuideDefinitionColorLookInput = z.object({
  name: z.string().trim().max(STYLE_GUIDE_LIMITS.colorLookName).optional(),
  notes: z.string().trim().max(STYLE_GUIDE_LIMITS.colorLookNotes).optional(),
  lutAssetId: Id.optional(),
  grade: StyleGrade.optional(),
  references: ColorReferences.optional(),
  lutPurpose: LutPurpose.optional(),
  lutName: z.string().trim().max(STYLE_GUIDE_LIMITS.colorLookLutName).optional(),
  adjustments: StyleGuideColorAdjustments.partial().optional(),
});

/** A file in a style file can be 4 MB. Its base64 is a third longer. */
const MAX_FILE_BASE64 = Math.ceil(4 * 1024 * 1024 / 3) * 4;
/** As many files as linked computers send of a style. */
const MAX_FILES = 256;

const StyleGuideDefinitionPreviewLinkedInput = z.object({
  path: z.string().trim().min(1).max(255),
  dataBase64: z.string().min(1).max(MAX_FILE_BASE64),
});

const StyleGuideDefinitionPreviewInput = z.object({
  width: z.number().int().positive().max(3840).optional(),
  height: z.number().int().positive().max(2160).optional(),
  html: z.string().max(512 * 1024).optional(),
  pngBase64: z.string().min(1).max(5 * 1024 * 1024).optional(),
  linked: z.array(StyleGuideDefinitionPreviewLinkedInput).max(MAX_FILES).optional(),
});

const StyleGuideDefinitionAssetInput = z.object({
  id: Id.optional(),
  name: z.string().trim().min(1).max(STYLE_GUIDE_LIMITS.assetName),
  mime: z.string().max(STYLE_GUIDE_LIMITS.assetMime).optional(),
  dataBase64: z.string().min(1).max(MAX_FILE_BASE64),
});

const StyleGuideDefinitionSchema = z.object({
  version: z.number().int().positive().optional(),
  name: z.string().trim().max(120).optional(),
  description: z.string().max(STYLE_GUIDE_LIMITS.description).optional(),
  instructions: z.string().max(STYLE_GUIDE_LIMITS.instructions).optional(),
  captionStyle: CaptionStyle.partial().nullable().optional(),
  isDefault: z.boolean().optional(),
  transitions: z.array(StyleGuideDefinitionTransitionInput).max(32).optional(),
  graphics: z.array(StyleGuideDefinitionGraphicInput).max(64).optional(),
  sounds: z.array(StyleGuideDefinitionSoundInput).max(64).optional(),
  shots: z.array(StyleGuideShot).max(SHOT_LIMITS.perStyle).optional(),
  colorLook: StyleGuideDefinitionColorLookInput.nullable().optional(),
  preview: StyleGuideDefinitionPreviewInput.optional(),
  assets: z.array(StyleGuideDefinitionAssetInput).max(MAX_FILES).optional(),
});

export type StyleGuideDefinitionPreview = z.infer<typeof StyleGuideDefinitionPreviewInput>;
export type StyleGuideDefinitionAsset = z.infer<typeof StyleGuideDefinitionAssetInput>;

export interface ParsedStyleGuideDefinition {
  name?: string;
  description?: string;
  instructions?: string;
  captionStyle?: Partial<z.infer<typeof CaptionStyle>> | null;
  isDefault?: boolean;
  transitions?: StyleGuideTransition[];
  graphics?: StyleGuideGraphic[];
  sounds?: StyleGuideSound[];
  shots?: StyleGuideShot[];
  colorLook?: StyleGuideColorLook | null;
  preview?: StyleGuideDefinitionPreview;
  assets?: StyleGuideDefinitionAsset[];
}

const DEFINITION_SIGNAL_KEYS = ["description", "instructions", "captionStyle", "transitions", "graphics", "sounds", "shots", "colorLook"] as const;

function stableId(prefix: string, seed: string, index: number, used: Set<string>): string {
  const slug = slugifyStyleGuideName(seed).replace(/-/g, "_").slice(0, 32) || String(index + 1);
  let candidate = `${prefix}_${slug}`;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  for (let i = 2; i < 200; i++) {
    candidate = `${prefix}_${slug}_${i}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  candidate = `${prefix}_${index + 1}_${Date.now()}`;
  used.add(candidate);
  return candidate;
}

/**
 * Parse a portable JSON file defining a Style Guide's settings (graphics instructions, transitions,
 * sound effects, and camera color look). Returns `null` if the JSON is not a recognizable Style Guide
 * definition file (for example, arbitrary brand tokens JSON), so callers can fall back to sending it to Scarlet.
 */
export function parseStyleGuideDefinitionJson(
  rawText: string,
  opts: { fallbackName?: string; existingAssetIds?: ReadonlySet<string> } = {},
): ParsedStyleGuideDefinition | null {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const signals = DEFINITION_SIGNAL_KEYS.filter(key => key in obj);
  if (!signals.length) return null;
  // A brand file can have a description too. What a style file doesn't hold, such as its colors, is for Scarlet to read.
  if (signals.every(key => key === "description") && Object.keys(obj).some(key => !Object.hasOwn(StyleGuideDefinitionSchema.shape, key))) return null;

  const parsed = StyleGuideDefinitionSchema.safeParse(obj);
  if (!parsed.success) return null;
  const data = parsed.data;
  const availableAssets = new Set(opts.existingAssetIds ?? []);
  if (data.assets?.length) {
    for (const asset of data.assets) {
      if (asset.id) availableAssets.add(asset.id);
    }
  }

  const slug = data.name ? slugifyStyleGuideName(data.name) : (opts.fallbackName ? slugifyStyleGuideName(opts.fallbackName) : "");
  const out: ParsedStyleGuideDefinition = {
    ...(slug ? { name: slug } : {}),
    ...(data.description !== undefined ? { description: data.description.trim() } : {}),
    ...(data.instructions !== undefined ? { instructions: data.instructions } : {}),
    ...(data.captionStyle !== undefined ? { captionStyle: data.captionStyle } : {}),
    ...(data.isDefault !== undefined ? { isDefault: data.isDefault } : {}),
    ...(data.preview && (data.preview.pngBase64 || data.preview.html) ? { preview: data.preview } : {}),
    ...(data.assets?.length ? { assets: data.assets } : {}),
  };

  let normalizedSounds: StyleGuideSound[] | undefined;
  const soundIdByName = new Map<string, string>();
  const soundIdByBuiltIn = new Map<string, string>();
  if (data.sounds !== undefined) {
    const usedIds = new Set<string>();
    normalizedSounds = [];
    for (let i = 0; i < data.sounds.length; i++) {
      const s = data.sounds[i]!;
      const builtInSlug = s.builtInId ?? s.builtin;
      const builtIn = builtInSlug
        ? findBuiltInStyleSound(builtInSlug)
        : (s.source !== "asset" && s.name ? BUILT_IN_STYLE_SOUNDS.find(b => b.name.toLowerCase() === s.name!.toLowerCase()) : undefined);

      if (s.source === "asset" || (!builtIn && s.assetId)) {
        if (!s.assetId || !availableAssets.has(s.assetId)) continue;
        const id = s.id && !usedIds.has(s.id) ? (usedIds.add(s.id), s.id) : stableId("sfx", s.name ?? s.assetId, i, usedIds);
        const entry = StyleGuideSound.parse({
          id,
          name: s.name ?? "Custom sound",
          source: "asset",
          assetId: s.assetId,
          volumeDb: s.volumeDb ?? -14,
          ...(s.duration !== undefined ? { duration: s.duration } : {}),
          usageRule: s.usageRule ?? "",
        });
        normalizedSounds.push(entry);
        soundIdByName.set(entry.name.toLowerCase(), entry.id);
      } else if (builtIn) {
        const id = s.id && !usedIds.has(s.id) ? (usedIds.add(s.id), s.id) : stableId("sfx", builtIn.id, i, usedIds);
        const entry = StyleGuideSound.parse({
          id,
          name: s.name ?? builtIn.name,
          source: "builtin",
          builtInId: builtIn.id,
          volumeDb: s.volumeDb ?? builtIn.defaultVolumeDb,
          duration: s.duration ?? builtIn.duration,
          usageRule: s.usageRule ?? builtIn.defaultUsageRule,
        });
        normalizedSounds.push(entry);
        soundIdByName.set(entry.name.toLowerCase(), entry.id);
        soundIdByBuiltIn.set(builtIn.id, entry.id);
      }
    }
    out.sounds = normalizedSounds;
  }

  let normalizedGraphics: StyleGuideGraphic[] | undefined;
  const graphicIdByName = new Map<string, string>();
  if (data.graphics !== undefined) {
    const usedIds = new Set<string>();
    normalizedGraphics = [];
    for (let i = 0; i < data.graphics.length; i++) {
      const g = data.graphics[i]!;
      const keepAsset = Boolean(g.assetId && availableAssets.has(g.assetId));
      const hasHtml = Boolean(g.html?.trim());
      if (!keepAsset && !hasHtml) continue;
      const id = g.id && !usedIds.has(g.id) ? (usedIds.add(g.id), g.id) : stableId("gfx", g.name, i, usedIds);
      const entry = StyleGuideGraphic.parse({
        id,
        name: g.name,
        kind: g.kind ?? "graphic",
        ...(keepAsset && g.assetId ? { assetId: g.assetId } : {}),
        ...(hasHtml && g.html ? { html: g.html } : {}),
        editableText: Boolean(g.editableText),
        ...(g.duration !== undefined ? { duration: g.duration } : {}),
        ...(g.hold ? { hold: g.hold } : {}),
        ...(g.width !== undefined ? { width: g.width } : {}),
        ...(g.height !== undefined ? { height: g.height } : {}),
        ...(g.hasAlpha !== undefined ? { hasAlpha: g.hasAlpha } : {}),
        ...(g.hasAudio !== undefined ? { hasAudio: g.hasAudio } : {}),
        ...(g.volumeDb !== undefined ? { volumeDb: g.volumeDb } : {}),
        ...(g.placement ? { placement: g.placement } : {}),
        usageRule: g.usageRule ?? "",
      });
      normalizedGraphics.push(entry);
      graphicIdByName.set(entry.name.toLowerCase(), entry.id);
    }
    out.graphics = normalizedGraphics;
  }

  if (data.shots !== undefined) {
    // A shot whose shade isn't in the file can't be laid as it was, so it is left out rather than laid without it.
    const drawnBy = new Set(normalizedGraphics?.map(g => g.id));
    out.shots = portableShots(data.shots.filter(shot => shot.layers.every(l => !l.fixed || drawnBy.has(l.graphicId ?? "") || shot.designs?.some(d => d.id === l.graphicId))));
  }

  if (data.transitions !== undefined) {
    const usedIds = new Set<string>();
    let seenDefault = false;
    const normalizedTransitions: StyleGuideTransition[] = [];
    for (let i = 0; i < data.transitions.length; i++) {
      const t = data.transitions[i]!;
      const rawGraphicRef = t.graphicId ?? t.graphic;
      let resolvedGraphicId: string | undefined;
      if (rawGraphicRef) {
        if (normalizedGraphics?.some(g => g.id === rawGraphicRef)) {
          resolvedGraphicId = rawGraphicRef;
        } else if (graphicIdByName.has(rawGraphicRef.toLowerCase())) {
          resolvedGraphicId = graphicIdByName.get(rawGraphicRef.toLowerCase());
        }
      }
      if (t.type === "sting" && !resolvedGraphicId) continue;
      const id = t.id && !usedIds.has(t.id) ? (usedIds.add(t.id), t.id) : stableId("tr", t.name, i, usedIds);
      const rawSoundRef = t.soundId ?? t.sound;
      let resolvedSoundId: string | undefined;
      if (rawSoundRef) {
        if (normalizedSounds?.some(s => s.id === rawSoundRef)) {
          resolvedSoundId = rawSoundRef;
        } else if (soundIdByName.has(rawSoundRef.toLowerCase())) {
          resolvedSoundId = soundIdByName.get(rawSoundRef.toLowerCase());
        } else {
          const built = findBuiltInStyleSound(rawSoundRef);
          if (built) {
            resolvedSoundId = soundIdByBuiltIn.get(built.id) ?? `builtin:${built.id}`;
          } else if (rawSoundRef.startsWith("builtin:")) {
            resolvedSoundId = rawSoundRef;
          }
        }
      }
      const isDefault = Boolean(t.isDefault) && !seenDefault;
      if (isDefault) seenDefault = true;
      normalizedTransitions.push(StyleGuideTransition.parse({
        id,
        name: t.name,
        type: t.type,
        duration: t.duration ?? 0.4,
        direction: t.direction ?? "left",
        ...(t.color ? { color: t.color } : {}),
        ...(resolvedGraphicId ? { graphicId: resolvedGraphicId } : {}),
        ...(t.packId ? { packId: t.packId, ...(t.packName && { packName: t.packName }), ...(t.packMode && { packMode: t.packMode }) } : {}),
        ...(resolvedSoundId ? { soundId: resolvedSoundId } : {}),
        usageRule: t.usageRule ?? "",
        isDefault,
      }));
    }
    if (normalizedTransitions.length > 0 && !seenDefault && data.transitions.some(t => t.isDefault)) {
      normalizedTransitions[0] = { ...normalizedTransitions[0]!, isDefault: true };
    }
    out.transitions = normalizedTransitions;
  }

  if (data.colorLook !== undefined) {
    if (data.colorLook === null) {
      out.colorLook = null;
    } else {
      const keepLut = Boolean(data.colorLook.lutAssetId && availableAssets.has(data.colorLook.lutAssetId));
      out.colorLook = StyleGuideColorLook.parse({
        name: data.colorLook.name ?? "",
        notes: data.colorLook.notes ?? "",
        ...(keepLut ? { lutAssetId: data.colorLook.lutAssetId, lutName: data.colorLook.lutName, lutPurpose: data.colorLook.lutPurpose } : {}),
        ...(data.colorLook.grade && { grade: data.colorLook.grade }),
        ...(data.colorLook.references && { references: data.colorLook.references.filter(r => availableAssets.has(r.assetId)) }),
        adjustments: StyleGuideColorAdjustments.parse(data.colorLook.adjustments ?? {}),
      });
    }
  }

  return out;
}

/** Serialize a Style Guide into a clean portable JSON object containing all settings (graphics, transitions, sounds, color look). */
export function serializeStyleGuideDefinition(guide: StyleGuideRecord): Record<string, unknown> {
  return {
    version: 1,
    name: guide.name,
    description: guide.description,
    instructions: guide.instructions,
    ...(guide.captionStyle && Object.keys(guide.captionStyle).length ? { captionStyle: guide.captionStyle } : {}),
    transitions: guide.transitions.map(t => ({
      id: t.id,
      name: t.name,
      type: t.type,
      duration: t.duration,
      direction: t.direction,
      ...(t.color ? { color: t.color } : {}),
      ...(t.graphicId ? { graphicId: t.graphicId } : {}),
      ...(t.packId ? { packId: t.packId, ...(t.packName && { packName: t.packName }), ...(t.packMode && { packMode: t.packMode }) } : {}),
      ...(t.soundId ? { soundId: t.soundId } : {}),
      usageRule: t.usageRule,
      isDefault: t.isDefault,
    })),
    ...(guide.graphics.length
      ? {
          graphics: guide.graphics.map(g => ({
            id: g.id,
            name: g.name,
            kind: g.kind,
            ...(g.assetId ? { assetId: g.assetId } : {}),
            ...(g.html ? { html: g.html } : {}),
            ...(g.editableText ? { editableText: true } : {}),
            ...(g.duration !== undefined ? { duration: g.duration } : {}),
            ...(g.hold ? { hold: g.hold } : {}),
            ...(g.width !== undefined ? { width: g.width } : {}),
            ...(g.height !== undefined ? { height: g.height } : {}),
            ...(g.hasAlpha !== undefined ? { hasAlpha: g.hasAlpha } : {}),
            ...(g.hasAudio !== undefined ? { hasAudio: g.hasAudio } : {}),
            ...(g.volumeDb !== undefined ? { volumeDb: g.volumeDb } : {}),
            ...(g.placement ? { placement: g.placement } : {}),
            usageRule: g.usageRule,
          })),
        }
      : {}),
    ...(guide.shots?.length ? { shots: portableShots(guide.shots) } : {}),
    sounds: guide.sounds.map(s => ({
      id: s.id,
      name: s.name,
      source: s.source,
      ...(s.builtInId ? { builtInId: s.builtInId } : {}),
      ...(s.assetId ? { assetId: s.assetId } : {}),
      volumeDb: s.volumeDb,
      ...(s.duration !== undefined ? { duration: s.duration } : {}),
      usageRule: s.usageRule,
    })),
    ...(guide.colorLook
      ? {
          colorLook: {
            name: guide.colorLook.name,
            notes: guide.colorLook.notes,
            ...(guide.colorLook.lutName ? { lutName: guide.colorLook.lutName } : {}),
            ...(guide.colorLook.grade && { grade: guide.colorLook.grade }),
            ...(guide.colorLook.lutPurpose && { lutPurpose: guide.colorLook.lutPurpose }),
            adjustments: guide.colorLook.adjustments,
          },
        }
      : {}),
  };
}
