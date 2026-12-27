/** Learn mode: study reference videos to produce a linked @style and /skill. */
import { z } from "zod/v3";
import { CaptionStyle, Id } from "@scarlet/timeline";
import { RunChoice } from "./agents.js";
import { SkillSlug } from "./skills.js";
import {
  slugifyStyleGuideName,
  STYLE_GUIDE_LIMITS,
  StyleGuideColorLook,
  StyleGuideGraphic,
  StyleGuidePreview,
  StyleGuideSound,
  StyleGuideTransition,
  TaskStyleGuideDraft,
} from "./styleGuides.js";

/** One sampled key frame from a reference video, used by Scarlet and the Compare view. */
export const LearnVideoKeyFrame = z.object({
  id: Id,
  time: z.number().nonnegative(),
  label: z.string().trim().max(120).optional(),
});
export type LearnVideoKeyFrame = z.infer<typeof LearnVideoKeyFrame>;

/** Measurements extracted from a reference video before the model studies it. */
export const LearnVideoMeasurements = z.object({
  cutsPerMinute: z.number().nonnegative().optional(),
  medianShotSeconds: z.number().nonnegative().optional(),
  sceneCount: z.number().int().nonnegative().optional(),
  integratedLufs: z.number().optional(),
  loudnessRangeLu: z.number().nonnegative().optional(),
  truePeakDbfs: z.number().optional(),
  /** Listening suggestions only. Captions can lag and a voice detector can pick up music. */
  speechGaps: z.object({
    source: z.enum(["captions", "local transcript", "voice activity"]),
    through: z.number().positive(),
    hasTranscript: z.boolean().optional(),
    windows: z.array(z.object({ start: z.number().nonnegative(), end: z.number().positive() })).max(5),
  }).optional(),
  /** Older studies measured silence in the entire mix. Never use these fields for speech timing. */
  pausesPerMinute: z.number().nonnegative().optional(),
  medianPauseSeconds: z.number().nonnegative().optional(),
  pausesOver1s: z.number().int().nonnegative().optional(),
});
export type LearnVideoMeasurements = z.infer<typeof LearnVideoMeasurements>;

/** One reference video added to a Learn session (local upload/file or downloaded web video). */
export const LearnVideo = z.object({
  id: Id,
  name: z.string().trim().min(1).max(255),
  source: z.enum(["upload", "url"]),
  /** When present, this recording is context for one finished video, never another style example. */
  originalFor: Id.optional(),
  sourceUrl: z.string().max(2048).optional(),
  duration: z.number().nonnegative().optional(),
  fps: z.number().positive().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  hasAudio: z.boolean().optional(),
  size: z.number().int().nonnegative().optional(),
  status: z.enum(["preparing", "ready", "failed"]),
  error: z.string().max(500).optional(),
  posterUpdatedAt: z.string().datetime().optional(),
  measurements: LearnVideoMeasurements.optional(),
  /** A grid of consecutive samples, separate from stills usable as color references. */
  closingSheet: z.object({
    frameId: Id,
    timestamps: z.array(z.number().nonnegative()).min(2).max(36),
  }).optional(),
  keyFrames: z.array(LearnVideoKeyFrame).max(24).default([]),
  createdAt: z.string().datetime(),
});
export type LearnVideo = z.infer<typeof LearnVideo>;

/**
 * Draft Style rules and assets built during a Learn session before (and after) saving to the library. It holds all that
 * TaskStyleGuideDraft lets through.
 */
export const LearnStyleDraft = z.object({
  description: z.string().max(STYLE_GUIDE_LIMITS.description).default(""),
  instructions: z.string().max(STYLE_GUIDE_LIMITS.instructions).default(""),
  captionStyle: CaptionStyle.partial().optional(),
  transitions: z.array(StyleGuideTransition).max(40).default([]),
  graphics: z.array(StyleGuideGraphic).max(64).default([]),
  sounds: z.array(StyleGuideSound).max(64).default([]),
  colorLook: StyleGuideColorLook.optional(),
  preview: StyleGuidePreview.optional(),
});
export type LearnStyleDraft = z.infer<typeof LearnStyleDraft>;

/** Draft Skill description and instructions built during a Learn session. */
export const LearnSkillDraft = z.object({
  description: z.string().max(500).default(""),
  instructions: z.string().max(50_000).default(""),
});
export type LearnSkillDraft = z.infer<typeof LearnSkillDraft>;

/**
 * What a study last wrote to its saved style and skill. Update brings over only what Learn changed since, so what the
 * editor changed there in the meantime stays.
 */
export const LearnLastSave = z.object({
  style: LearnStyleDraft,
  skill: z.object({
    description: z.string().default(""),
    content: z.string().default(""),
  }),
});
export type LearnLastSave = z.infer<typeof LearnLastSave>;

const MAX_LEARN_NAME = 64;

/** Turn a typed name or a video's title into a study's name, cut to the length one can have. Empty if nothing remains. */
export function learnStudyName(text: string): string {
  return slugifyStyleGuideName(text).slice(0, MAX_LEARN_NAME).replace(/-$/, "");
}

const LearnChoice = z.object({
  rule: z.string().trim().min(1).max(240),
  videoIds: z.array(Id).min(1).max(12).describe("Distinct finished video IDs supporting this rule."),
  fromOriginal: z.boolean().optional().describe("True when comparing these videos with their originals revealed this choice."),
}).strict();

// Keep previously saved reviews readable. New reviews are short enough to scan beside the footage.
const LearnReview = z.object({
  choices: z.array(LearnChoice).max(12),
  note: z.string().trim().max(320).optional(),
}).strict();

/** A Learn session: reference videos, live Style + Skill drafts, and optional links to saved library records. */
export const LearnSession = z.object({
  id: Id,
  /** Slug for the saved @style and /skill. One the editor renamed keeps its own until this changes. Empty while untitled. */
  name: z.string().max(MAX_LEARN_NAME).default(""),
  review: LearnReview.extend({ finishedCount: z.number().int().min(0).max(12) }).optional(),
  needsStudy: z.boolean().optional(),
  videos: z.array(LearnVideo).max(12).default([]),
  styleDraft: LearnStyleDraft.default({}),
  skillDraft: LearnSkillDraft.default({}),
  /** Saved library Style created or updated by this session. */
  styleGuideId: Id.optional(),
  /** Saved library Skill created or updated by this session. */
  skillId: Id.optional(),
  savedAt: z.string().datetime().optional(),
  lastSave: LearnLastSave.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type LearnSession = z.infer<typeof LearnSession>;

export const CreateLearnSessionRequest = z.object({
  name: z.union([SkillSlug, z.literal("")]).optional(),
}).strict();
export type CreateLearnSessionRequest = z.infer<typeof CreateLearnSessionRequest>;

export const UpdateLearnStyleDraftRequest = z.object({
  description: z.string().max(STYLE_GUIDE_LIMITS.description).optional(),
  instructions: z.string().max(STYLE_GUIDE_LIMITS.instructions).optional(),
  captionStyle: CaptionStyle.partial().nullable().optional(),
  transitions: z.array(StyleGuideTransition).max(40).optional(),
  graphics: z.array(StyleGuideGraphic).max(64).optional(),
  sounds: z.array(StyleGuideSound).max(64).optional(),
  colorLook: StyleGuideColorLook.nullable().optional(),
}).strict();
export type UpdateLearnStyleDraftRequest = z.infer<typeof UpdateLearnStyleDraftRequest>;

export const UpdateLearnSkillDraftRequest = z.object({
  description: z.string().max(500).optional(),
  instructions: z.string().max(50_000).optional(),
}).strict();
export type UpdateLearnSkillDraftRequest = z.infer<typeof UpdateLearnSkillDraftRequest>;

export const UpdateLearnSessionRequest = z.object({
  name: z.union([SkillSlug, z.literal("")]).optional(),
  styleDraft: UpdateLearnStyleDraftRequest.optional(),
  skillDraft: UpdateLearnSkillDraftRequest.optional(),
}).strict();
export type UpdateLearnSessionRequest = z.infer<typeof UpdateLearnSessionRequest>;

export const AddLearnVideoUrlRequest = z.object({
  url: z.string().trim().min(1).max(2048),
}).strict();
export type AddLearnVideoUrlRequest = z.infer<typeof AddLearnVideoUrlRequest>;

export const RunLearnRequest = RunChoice.extend({
  prompt: z.string().default(""),
  videoIds: z.array(Id).max(12).optional(),
}).strict();
export type RunLearnRequest = z.infer<typeof RunLearnRequest>;

/** What Scarlet saves to a Learn session during an active `learn_from_video` task. */
export const TaskLearnDraft = z.object({
  review: z.object({
    choices: z.array(LearnChoice.extend({
      rule: z.string().trim().min(1).max(88).describe("One everyday editing choice in a short sentence. Leave technical settings, measurements and jargon in the detailed drafts."),
    })).min(1).max(6),
    note: z.string().trim().max(110).optional().describe("Only if useful, one plain sentence explaining a choice left out."),
  }).strict().optional(),
  name: SkillSlug.optional().describe("Suggested slug for an untitled study. Once the study has a name, it keeps it."),
  style: TaskStyleGuideDraft.optional(),
  skill: z.object({
    description: z.string().max(500).optional(),
    instructions: z.string().max(50_000).optional(),
  }).strict().optional(),
}).strict();
export type TaskLearnDraft = z.infer<typeof TaskLearnDraft>;

export const SaveLearnToLibraryRequest = z.object({
  name: SkillSlug.optional(),
}).strict();
export type SaveLearnToLibraryRequest = z.infer<typeof SaveLearnToLibraryRequest>;

export const LearnPreviewRenderRequest = z.object({
  html: z.string().min(1).max(200_000),
  width: z.number().int().min(320).max(3840).optional(),
  height: z.number().int().min(180).max(2160).optional(),
  at: z.number().min(0).max(30).optional(),
}).strict();
export type LearnPreviewRenderRequest = z.infer<typeof LearnPreviewRenderRequest>;

/** Whether a Learn session has any Style or Skill content ready to review or save. */
export function hasLearnDraftContent(session: Pick<LearnSession, "styleDraft" | "skillDraft">): boolean {
  const s = session.styleDraft;
  const k = session.skillDraft;
  return Boolean(
    s.preview
    || s.description.trim()
    || s.instructions.trim()
    || s.graphics.length
    || s.transitions.length
    || s.sounds.length
    || s.colorLook
    || (s.captionStyle && Object.keys(s.captionStyle).length > 0)
    || k.description.trim()
    || k.instructions.trim(),
  );
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"')\]}]+/gi;

/** Extract http(s) URLs from a chat message (stripped of trailing sentence punctuation) alongside the remaining prose. */
export function extractUrlsFromMessage(text: string): { urls: string[]; remainingText: string } {
  const urls: string[] = [];
  const seen = new Set<string>();
  const remaining = text.replace(URL_IN_TEXT, raw => {
    const clean = raw.replace(/[.,;:!?]+$/, "");
    try {
      const parsed = new URL(clean);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const href = parsed.toString();
        if (!seen.has(href)) {
          seen.add(href);
          urls.push(href);
        }
        return "";
      }
    } catch {
      // Leave invalid URL-like text intact.
    }
    return raw;
  });
  return { urls, remainingText: remaining.replace(/[ \t]{2,}/g, " ").trim() };
}
