import { describe, expect, it } from "vitest";
import type { Change, Timeline } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { callRowTooltip, cutRemovedSeconds, decidedCallRowTooltip, editRowTooltip, momentRowTooltip } from "./editRowTooltip";

const media = [
  { id: "med_main", name: "Interview.mov" },
  { id: "med_music", name: "Warm bed.wav" },
  { id: "med_broll", name: "city-skyline.mp4" },
  { id: "med_gfx", name: "opus-title.mov" },
  { id: "med_demo", name: "screen-demo.mp4" },
  { id: "med_riemann", name: "Riemann’s 1859 paper and the primes.mov" },
  { id: "med_blend", name: "My Screen Blend.mp4" },
];

const timeline = {
  version: "v3",
  tracks: [
    {
      id: "trk_v1", kind: "video", name: "Main", clips: [
        { id: "clp_main", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 60, speed: 1 },
        { id: "clp_demo", kind: "media", mediaId: "med_demo", timelineIn: 20, sourceIn: 0, sourceOut: 4, speed: 1 },
      ],
    },
    {
      id: "trk_v2", kind: "video", name: "Overlay", clips: [
        { id: "clp_gfx", kind: "media", mediaId: "med_gfx", timelineIn: 2, sourceIn: 0, sourceOut: 3, speed: 1, opacity: 1 },
      ],
    },
    {
      id: "trk_a1", kind: "audio", name: "Music", clips: [
        { id: "clp_music", kind: "media", mediaId: "med_music", timelineIn: 0, sourceIn: 0, sourceOut: 16, speed: 1, volume: 0.2 },
      ],
    },
    {
      id: "trk_c1", kind: "caption", name: "Captions", clips: [
        { id: "cap_1", kind: "caption", timelineIn: 0.2, timelineOut: 2.4, text: "Welcome back" },
      ],
    },
  ],
} as unknown as Timeline;

const edit = (over: Partial<Omit<ThreadEdit, "at">> = {}): Omit<ThreadEdit, "at"> => ({
  changeId: "chg_1",
  spot: 0,
  label: "Edit",
  range: { start: 10, end: 14 },
  previous: [],
  ...over,
});

const change = (over: Partial<Change> = {}): Change => ({ id: "chg_1", ...over } as Change);

describe("editRowTooltip", () => {
  it("shows cut amount from beforeCut, and recovers it from rippleDelete ops when beforeCut is absent", () => {
    const withBefore = editRowTooltip(edit({
      label: "Trimmed the wait after “but”",
      kind: "cut",
      range: { start: 253, end: 253 },
      beforeCut: { version: "v1", removed: { start: 253, end: 254.8 } },
    }));
    expect(withBefore).toEqual({
      tip: "Trimmed the wait after “but”",
      meta: "Cut · −1.8 s",
    });

    const fromOps = editRowTooltip(
      edit({ label: "Trimmed the wait after “but”", kind: "cut", range: { start: 253, end: 253 } }),
      { change: change({ ops: [{ op: "rippleDelete", start: 253, end: 254.8 }] }) },
    );
    expect(fromOps).toEqual({
      tip: "Trimmed the wait after “but”",
      meta: "Cut · −1.8 s",
    });
    expect(cutRemovedSeconds(edit({ kind: "cut", range: { start: 253, end: 253 } }), change({ ops: [{ op: "rippleDelete", start: 253, end: 254.8 }] }))).toBeCloseTo(1.8);
  });

  it("shows concise plain-English details without clip filenames or redundant timestamps across edit kinds", () => {
    expect(editRowTooltip(edit({ label: "Punch in on keynote", kind: "zoom" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { transform: { scale: 1.4 } } }] }),
      timeline, media,
    })).toEqual({
      tip: "Punch in on keynote",
      meta: "Zoom to 140%",
    });

    expect(editRowTooltip(edit({ label: "Slow zoom in", kind: "zoom" }), {
      change: change({
        ops: [{ op: "updateClip", clipId: "clp_main", patch: { keyframes: [{ time: 0, transform: { scale: 1 } }, { time: 4, transform: { scale: 1.3 } }] } }],
      }),
      timeline, media,
    })).toEqual({
      tip: "Slow zoom in",
      meta: "Zooms in to 130%",
    });

    expect(editRowTooltip(edit({ label: "Picture-in-picture inset", kind: "reframe" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { transform: { scale: 0.3 } } }] }),
      timeline, media,
    })).toEqual({
      tip: "Picture-in-picture inset",
      meta: "Inset at 30%",
    });

    expect(editRowTooltip(edit({ label: "Lower music bed", kind: "audio", range: { start: 0, end: 16 } }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_music", patch: { volume: 0.5 } }] }),
      timeline, media,
    })).toEqual({
      tip: "Lower music bed",
      meta: "Audio · quieter (−6 dB)",
    });

    expect(editRowTooltip(edit({ label: "Duck music under speech", kind: "dip", range: { start: 0, end: 16 } }), {
      change: change({
        ops: [{
          op: "updateClip", clipId: "clp_music", patch: {
            volumeKeyframes: [
              { time: 1, db: 0, ease: "linear" },
              { time: 1.3, db: -18, ease: "linear" },
              { time: 4, db: 0, ease: "linear" },
            ],
          },
        }],
      }),
      timeline, media,
    }).meta).toContain("Music dip · lowered to");

    expect(editRowTooltip(edit({ label: "Clean room noise", kind: "voice", range: { start: 0, end: 16 } }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { effects: [{ type: "voiceCleanup", params: { mix: 0.6 }, enabled: true }] } }] }),
      timeline, media,
    })).toEqual({
      tip: "Clean room noise",
      meta: "Voice cleanup (60%)",
    });

    expect(editRowTooltip(edit({ label: "Speed up setup", kind: "speed" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { speed: 1.5 } }] }),
      timeline, media,
    })).toEqual({
      tip: "Speed up setup",
      meta: "1.5× faster",
    });

    expect(editRowTooltip(edit({ label: "Push into demo", kind: "transition", range: { start: 10, end: 10 } }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { transitionIn: { type: "push", duration: 0.4, direction: "right" } } }] }),
      timeline, media,
    })).toEqual({
      tip: "Push into demo",
      meta: "Push right transition · 0.4 s",
    });

    expect(editRowTooltip(edit({ label: "J-cut into answer", kind: "split", range: { start: 11.76, end: 12 } }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { splitEdit: { leads: 0.24 } } }] }),
      timeline, media, fps: 25,
    })).toEqual({
      tip: "J-cut into answer",
      meta: "Split edit · Sound leads by 6 frames",
    });

    expect(editRowTooltip(edit({ label: "Opening caption", kind: "text", range: { start: 0.2, end: 2.4 } }), {
      timeline, media,
    })).toEqual({
      tip: "Opening caption",
      meta: "Caption: “Welcome back” · 2.2 s",
    });

    // Skip duplicating the caption quote when the title already includes it.
    expect(editRowTooltip(edit({ label: "Added caption “Welcome back”", kind: "text", range: { start: 0.2, end: 2.4 } }), {
      timeline, media,
    })).toEqual({
      tip: "Added caption “Welcome back”",
      meta: "Caption · 2.2 s",
    });

    expect(editRowTooltip(edit({ label: "Add skyline cutaway", kind: "broll" }), {
      change: change({ ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c1", kind: "media", mediaId: "med_broll", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }] }),
      timeline, media,
    })).toEqual({
      tip: "Add skyline cutaway",
      meta: "B-roll · 4.0 s",
    });

    expect(editRowTooltip(edit({ label: "Hold Opus title", kind: "graphic", range: { start: 2, end: 5 } }), {
      timeline, media,
    })).toEqual({
      tip: "Hold Opus title",
      meta: "Graphic · 3.0 s",
    });

    expect(editRowTooltip(edit({ label: "Insert screen recording", kind: "insert", range: { start: 20, end: 24 } }), {
      timeline, media,
    })).toEqual({
      tip: "Insert screen recording",
      meta: "Insert · +4.0 s",
    });

    expect(editRowTooltip(edit({ label: "Restored laugh", kind: "restore", range: { start: 10, end: 12.4 } }))).toEqual({
      tip: "Restored laugh",
      meta: "Put back · +2.4 s",
    });
  });

  it("omits duplicate clip filenames and stale rationale on revising overlays while naming the active model cleanly", () => {
    const revisingOverlay = editRowTooltip(edit({
      label: "Added Riemann’s portrait and 1859, then brought in the primes as you named them.",
      summary: "Added Riemann’s portrait and 1859, then brought in the primes as you named them.",
      reason: "The portrait introduces Riemann and the row gives viewers examples as you explain his idea.",
      kind: "overlay",
      range: { start: 2, end: 14 },
    }), {
      change: change({
        ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c_r", kind: "media", mediaId: "med_riemann", timelineIn: 2, sourceIn: 0, sourceOut: 12, speed: 1 } }],
      }),
      timeline,
      media,
      status: "Revising…",
      by: "GPT-6.2-Sol",
    });
    expect(revisingOverlay).toEqual({
      tip: "Added Riemann’s portrait and 1859, then brought in the primes as you named them.",
      meta: "Overlay · 12 s · Revising with GPT-6.2-Sol",
    });

    // Handed-off task model names keep their separator intact.
    const handedOff = editRowTooltip(edit({
      label: "Added Riemann’s portrait",
      kind: "overlay",
      range: { start: 2, end: 14 },
    }), {
      status: "Revising…",
      by: "Motion graphics · Gemini 3 Pro",
    });
    expect(handedOff).toEqual({
      tip: "Added Riemann’s portrait",
      meta: "Overlay · 12 s · Revising… · Motion graphics · Gemini 3 Pro",
    });
  });

  it("infers clip details from the timeline on full-timeline saves without ops or filenames", () => {
    expect(editRowTooltip(edit({ label: "captions", kind: "other", range: { start: 0.2, end: 2.4 } }), { timeline, media })).toEqual({
      tip: "captions",
      meta: "Caption: “Welcome back” · 2.2 s",
    });
    expect(editRowTooltip(edit({ label: "captions", range: { start: 0.2, end: 2.4 } }), { timeline, media })).toEqual({
      tip: "captions",
      meta: "Caption: “Welcome back” · 2.2 s",
    });
    expect(editRowTooltip(edit({ label: "music bed", range: { start: 0, end: 16 } }), { timeline, media })).toEqual({
      tip: "music bed",
      meta: "Audio · quieter (−14 dB)",
    });
  });

  it("keeps actionable check cues and to-dos while omitting general rationale when kept or revising", () => {
    expect(editRowTooltip(edit({
      label: "Tightened transition",
      summary: "Tightened transition",
      reason: "Removed the 1.2 s breath before the next topic.",
      check: "Listen for the breath at the join.",
      kind: "cut",
      range: { start: 40, end: 40 },
      beforeCut: { version: "v1", removed: { start: 40, end: 41.2 } },
    }), { version: 2 })).toEqual({
      tip: "Tightened transition",
      meta: "Cut · −1.2 s",
      detail: "Listen for the breath at the join.",
    });

    // While revising or once kept, old check cues and general rationale stay off the hover tooltip.
    expect(editRowTooltip(edit({
      label: "Tightened transition",
      summary: "Tightened transition",
      reason: "Removed the 1.2 s breath before the next topic.",
      check: "Listen for the breath at the join.",
      kind: "cut",
      range: { start: 40, end: 40 },
      beforeCut: { version: "v1", removed: { start: 40, end: 41.2 } },
    }), { status: "Revising…", by: "GPT-6.2-Sol" })).toEqual({
      tip: "Tightened transition",
      meta: "Cut · −1.2 s · Revising with GPT-6.2-Sol",
    });

    expect(editRowTooltip(edit({
      label: "Tightened transition",
      summary: "Tightened transition",
      reason: "Removed the 1.2 s breath before the next topic.",
      check: "Listen for the breath at the join.",
      kind: "cut",
      range: { start: 40, end: 40 },
      beforeCut: { version: "v1", removed: { start: 40, end: 41.2 } },
    }), { status: "Kept" })).toEqual({
      tip: "Tightened transition",
      meta: "Cut · −1.2 s · Kept",
    });

    expect(editRowTooltip(edit({ label: "Need cutaway shot", marker: true, todo: "Drop in product B-roll from Alex.", range: { start: 30, end: 30 } }))).toEqual({
      tip: "Need cutaway shot",
      meta: "To do",
      detail: "Drop in product B-roll from Alex.",
    });

    expect(editRowTooltip(edit({ label: "False start", kind: "cut", rejected: true, range: { start: 2, end: 4.5 } }))).toEqual({
      tip: "False start",
      meta: "Rejected cut · 2.5 s",
    });
  });

  it("formats staged pass calls, decided calls, and moments without duplicating the title", () => {
    expect(callRowTooltip({
      summary: "Trimmed pause before pricing",
      reason: "1.8 s of dead air before the price reveal.",
      tag: "Cut",
      length: 1.8,
      state: "open",
      version: 1,
    })).toEqual({
      tip: "Trimmed pause before pricing",
      meta: "Cut · −1.8 s",
      detail: "1.8 s of dead air before the price reveal.",
    });

    expect(callRowTooltip({
      summary: "Trimmed pause before pricing",
      reason: "1.8 s of dead air before the price reveal.",
      tag: "Cut",
      length: 1.8,
      state: "revising",
      version: 1,
      word: "Revising…",
      by: "GPT-6.2-Sol",
    })).toEqual({
      tip: "Trimmed pause before pricing",
      meta: "Cut · −1.8 s · Revising with GPT-6.2-Sol",
    });

    expect(callRowTooltip({
      summary: "Kept the laugh",
      tag: "Check",
      length: 1.4,
      state: "approved",
      version: 2,
      earlier: { reason: "Cut the laugh", note: "Keep laughs in" },
    })).toEqual({
      tip: "Kept the laugh",
      meta: "Keep · 1.4 s · Kept",
      detail: "Earlier: Cut the laugh\nYou: “Keep laughs in”",
    });

    expect(decidedCallRowTooltip({ label: "Aside about weather", note: "Skipped by editor.", length: 3.2, approved: false })).toEqual({
      tip: "Aside about weather",
      meta: "Rejected cut · 3.2 s",
    });

    expect(momentRowTooltip(
      "Trimmed pause",
      [{ label: "Trimmed pause", value: "−1.2 s" }, { label: "Punch in", kind: "Zoom" }],
      { start: 30, end: 34 },
    )).toEqual({
      tip: "Trimmed pause",
      meta: "2 edits · −1.2 s, Zoom",
      detail: "Punch in",
    });
  });

  it("preserves colour card and visual, framing, mask, and video track effect details", () => {
    const colorCard = change({
      ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c_col", kind: "color", color: "#111111", timelineIn: 10, timelineOut: 14 } }],
    });
    expect(editRowTooltip(edit({ label: "Dark backdrop", kind: "overlay" }), { change: colorCard, timeline, media }).meta)
      .toBe("Overlay · Colour card · 4.0 s");
    expect(editRowTooltip(edit({ label: "Title card backing", kind: "graphic" }), { change: colorCard, timeline, media }).meta)
      .toBe("Graphic · Colour card · 4.0 s");

    expect(editRowTooltip(edit({ label: "Blur license plate", kind: "overlay" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { effects: [{ type: "spotBlur", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Overlay · Blurs a region · 4.0 s");

    expect(editRowTooltip(edit({ label: "Pixelate badge", kind: "overlay" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { effects: [{ type: "pixelate", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Overlay · Pixelates a region · 4.0 s");

    expect(editRowTooltip(edit({ label: "Flip shot", kind: "overlay" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { effects: [{ type: "flip", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Overlay · Flipped · 4.0 s");

    expect(editRowTooltip(edit({ label: "Screen light leak", kind: "overlay" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { blendMode: "screen" } }] }),
      timeline, media,
    }).meta).toBe("Overlay · Screen blend · 4.0 s");

    expect(editRowTooltip(edit({ label: "Blend texture", kind: "overlay" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { blendMode: "overlay" } }] }),
      timeline, media,
    }).meta).toBe("Overlay blend · 4.0 s");

    expect(editRowTooltip(edit({ label: "Frame callout", kind: "graphic" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { transform: { borderWidth: 4, shadow: { blur: 12 } } } }] }),
      timeline, media,
    }).meta).toBe("Graphic · Border & drop shadow · 4.0 s");

    expect(editRowTooltip(edit({ label: "Mirror graphic", kind: "graphic" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { transform: { flipX: true } } }] }),
      timeline, media,
    }).meta).toBe("Graphic · Flipped horizontally · 4.0 s");

    expect(editRowTooltip(edit({ label: "Tilt card", kind: "graphic" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { transform: { rotation: 12.5 } } }] }),
      timeline, media,
    }).meta).toBe("Graphic · Rotated 12.5° · 4.0 s");

    expect(editRowTooltip(edit({ label: "Spin card", kind: "graphic" }), {
      change: change({
        ops: [{ op: "updateClip", clipId: "clp_main", patch: { keyframes: [{ time: 0, transform: { rotation: 0 } }, { time: 4, transform: { rotation: -15 } }] } }],
      }),
      timeline, media,
    }).meta).toBe("Graphic · Rotates 0° → -15° · 4.0 s");

    expect(editRowTooltip(edit({ label: "Round inset", kind: "graphic" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { mask: { shape: "circle" } } }] }),
      timeline, media,
    }).meta).toBe("Graphic · Circular mask · 4.0 s");

    expect(editRowTooltip(edit({ label: "Clear mask", kind: "graphic" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { mask: null } }] }),
      timeline, media,
    }).meta).toBe("Graphic · Removed mask · 4.0 s");

    expect(editRowTooltip(edit({ label: "Wipe reveal", kind: "graphic" }), {
      change: change({
        ops: [{ op: "updateClip", clipId: "clp_main", patch: { keyframes: [{ time: 0, transform: { cropRight: 1 } }, { time: 4, transform: { cropRight: 0 } }] } }],
      }),
      timeline, media,
    }).meta).toBe("Graphic · Animated crop · 4.0 s");

    expect(editRowTooltip(edit({ label: "Grade main track", kind: "overlay" }), {
      change: change({ ops: [{ op: "updateTrack", trackId: "trk_v1", patch: { effects: [{ type: "lut", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Overlay · Track effects on Main · 4.0 s");

    expect(editRowTooltip(edit({ label: "Clear track grade", kind: "overlay" }), {
      change: change({ ops: [{ op: "updateTrack", trackId: "trk_v1", patch: { effects: [] } }] }),
      timeline, media,
    }).meta).toBe("Overlay · Cleared effects on Main · 4.0 s");
  });

  it("preserves audio clip, track, and master effect details", () => {
    expect(editRowTooltip(edit({ label: "Soften sibilance", kind: "audio" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_music", patch: { effects: [{ type: "deesser", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Audio · De-esser · 4.0 s");

    expect(editRowTooltip(edit({ label: "Remove mouth clicks", kind: "audio" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_music", patch: { effects: [{ type: "declick", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Audio · Click removal · 4.0 s");

    expect(editRowTooltip(edit({ label: "EQ music track", kind: "audio" }), {
      change: change({ ops: [{ op: "updateTrack", trackId: "trk_a1", patch: { effects: [{ type: "eq", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Audio · Track effects on Music · 4.0 s");

    expect(editRowTooltip(edit({ label: "Clear music EQ", kind: "audio" }), {
      change: change({ ops: [{ op: "updateTrack", trackId: "trk_a1", patch: { effects: [] } }] }),
      timeline, media,
    }).meta).toBe("Audio · Cleared effects on Music · 4.0 s");

    expect(editRowTooltip(edit({ label: "Add master limiter", kind: "audio" }), {
      change: change({ ops: [{ op: "setTimeline", patch: { audioEffects: [{ type: "limiter", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Audio · Master audio mix effects · 4.0 s");

    expect(editRowTooltip(edit({ label: "Clear master chain", kind: "audio" }), {
      change: change({ ops: [{ op: "setTimeline", patch: { audioEffects: [] } }] }),
      timeline, media,
    }).meta).toBe("Audio · Cleared master audio effects · 4.0 s");
  });

  it("gates voice cleanup rewriting while passing through non-cleanup audio details and hiding raw filenames", () => {
    expect(editRowTooltip(edit({ label: "Clean voice track", kind: "voice" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { effects: [{ type: "voiceCleanup", params: { mix: 0.6 }, enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Voice cleanup (60%)");

    expect(editRowTooltip(edit({ label: "Polish voice track", kind: "voice" }), {
      change: change({ ops: [{ op: "updateTrack", trackId: "trk_a1", patch: { effects: [{ type: "eq", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Voice cleanup · Track effects on Music · 4.0 s");

    expect(editRowTooltip(edit({ label: "Trim loud voice", kind: "voice" }), {
      change: change({
        ops: [{ op: "updateClip", clipId: "clp_main", patch: { volume: 0.5, effects: [{ type: "voiceCleanup", params: { mix: 0.6 }, enabled: true }] } }],
      }),
      timeline, media,
    }).meta).toBe("Voice cleanup · quieter (−6 dB)");

    expect(editRowTooltip(edit({ label: "De-ess dialogue", kind: "voice" }), {
      change: change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { effects: [{ type: "deesser", enabled: true }] } }] }),
      timeline, media,
    }).meta).toBe("Voice cleanup · De-esser · 4.0 s");

    const rawBlendClip = change({
      ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c_b", kind: "media", mediaId: "med_blend", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }],
    });
    const rawSkylineClip = change({
      ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c_s", kind: "media", mediaId: "med_broll", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }],
    });
    expect(editRowTooltip(edit({ label: "Add blend asset", kind: "overlay" }), { change: rawBlendClip, timeline, media }).meta).toBe("Overlay · 4.0 s");
    expect(editRowTooltip(edit({ label: "Add blend graphic", kind: "graphic" }), { change: rawBlendClip, timeline, media }).meta).toBe("Graphic · 4.0 s");
    expect(editRowTooltip(edit({ label: "Add skyline cutaway", kind: "broll" }), { change: rawSkylineClip, timeline, media }).meta).toBe("B-roll · 4.0 s");
    expect(editRowTooltip(edit({ label: "Add audio clip", kind: "audio" }), { change: rawSkylineClip, timeline, media }).meta).toBe("Audio · 4.0 s");
    expect(editRowTooltip(edit({ label: "Add voice clip", kind: "voice" }), { change: rawSkylineClip, timeline, media }).meta).toBe("Voice cleanup · 4.0 s");
  });

  it("hides effect-like media filenames and labels on addClip even with overlapping clips, and renders all schema blend modes", () => {
    const effectNamedMedia = [
      ...media,
      { id: "med_border", name: "Border.mp4" },
      { id: "med_screen_blend", name: "Screen blend.mp4" },
      { id: "med_coffee_blend", name: "Coffee blend.mp4" },
      { id: "med_deesser", name: "De-esser.wav" },
    ];
    const timelineWithOverlapCard = {
      ...timeline,
      tracks: timeline.tracks.map(t =>
        t.id === "trk_v2"
          ? { ...t, clips: [...t.clips, { id: "clp_overlap_card", kind: "color", timelineIn: 10, timelineOut: 14, color: "#111111" }] }
          : t),
    } as unknown as Timeline;

    const addMediaCases = [
      change({ ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c_border", kind: "media", mediaId: "med_border", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }] }),
      change({ ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c_screen", kind: "media", mediaId: "med_screen_blend", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }] }),
      change({ ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c_coffee", kind: "media", mediaId: "med_coffee_blend", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }] }),
      change({ ops: [{ op: "addClip", trackId: "trk_v2", clip: { id: "c_shadow", kind: "media", mediaId: "med_broll", label: "Drop shadow", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }] }),
    ];
    for (const c of addMediaCases) {
      expect(editRowTooltip(edit({ label: "Add clip", kind: "overlay" }), { change: c, timeline: timelineWithOverlapCard, media: effectNamedMedia }).meta).toBe("Overlay · 4.0 s");
      expect(editRowTooltip(edit({ label: "Add clip", kind: "graphic" }), { change: c, timeline: timelineWithOverlapCard, media: effectNamedMedia }).meta).toBe("Graphic · 4.0 s");
      expect(editRowTooltip(edit({ label: "Add clip", kind: "broll" }), { change: c, timeline: timelineWithOverlapCard, media: effectNamedMedia }).meta).toBe("B-roll · 4.0 s");
    }

    const addDeesserAudio = change({
      ops: [{ op: "addClip", trackId: "trk_a1", clip: { id: "c_deess", kind: "media", mediaId: "med_deesser", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1 } }],
    });
    expect(editRowTooltip(edit({ label: "Add audio", kind: "audio" }), { change: addDeesserAudio, timeline, media: effectNamedMedia }).meta).toBe("Audio · 4.0 s");

    const blendExpected: Array<[string, string]> = [
      ["screen", "Overlay · Screen blend · 4.0 s"],
      ["multiply", "Overlay · Multiply blend · 4.0 s"],
      ["overlay", "Overlay blend · 4.0 s"],
      ["add", "Overlay · Add blend · 4.0 s"],
    ];
    for (const [blendMode, expected] of blendExpected) {
      const c = change({ ops: [{ op: "updateClip", clipId: "clp_main", patch: { blendMode } }] });
      expect(editRowTooltip(edit({ label: "Blend overlay", kind: "overlay" }), { change: c, timeline, media }).meta).toBe(expected);
    }
  });

  it("preserves timelineFallbackDetail for non-addClip ops when updateClip targets a stale or non-overlapping clipId", () => {
    const splitZoomTimeline = {
      ...timeline,
      tracks: timeline.tracks.map(t =>
        t.id === "trk_v1"
          ? {
            ...t,
            clips: [
              { id: "clp_before_split", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 6, speed: 1 },
              { id: "clp_zoomed_part", kind: "media", mediaId: "med_main", timelineIn: 10, sourceIn: 10, sourceOut: 14, speed: 1, transform: { scale: 1.5 } },
            ],
          }
          : t),
    } as unknown as Timeline;

    const nonOverlappingUpdate = change({
      ops: [{ op: "updateClip", clipId: "clp_before_split", patch: { transform: { scale: 1.5 } } }],
    });
    const staleUpdate = change({
      ops: [{ op: "updateClip", clipId: "clp_deleted_original", patch: { keyframes: [] } }],
    });

    expect(editRowTooltip(edit({ label: "Push in", kind: "zoom" }), { change: nonOverlappingUpdate, timeline: splitZoomTimeline, media }).meta).toBe("Zoom to 150%");
    expect(editRowTooltip(edit({ label: "Push in", kind: "zoom" }), { change: staleUpdate, timeline: splitZoomTimeline, media }).meta).toBe("Zoom to 150%");
  });

  it("preserves timelineFallbackDetail in multi-op changes with a far media addClip", () => {
    const farClip = { id: "clp_far_broll", kind: "media", mediaId: "med_broll", timelineIn: 40, sourceIn: 0, sourceOut: 4, speed: 1 };
    const farMediaAddOp = { op: "addClip", trackId: "trk_v2", clip: farClip };

    const splitZoomTimeline = {
      ...timeline,
      tracks: timeline.tracks.map(t =>
        t.id === "trk_v1"
          ? {
            ...t,
            clips: [
              { id: "clp_before_split", kind: "media", mediaId: "med_main", timelineIn: 0, sourceIn: 0, sourceOut: 6, speed: 1 },
              { id: "clp_zoomed_part", kind: "media", mediaId: "med_main", timelineIn: 10, sourceIn: 10, sourceOut: 14, speed: 1, transform: { scale: 1.5 } },
            ],
          }
          : t.id === "trk_v2"
            ? { ...t, clips: [...t.clips, farClip] }
            : t),
    } as unknown as Timeline;

    const mixedZoom = change({
      ops: [
        farMediaAddOp,
        { op: "updateClip", clipId: "clp_before_split", patch: { transform: { scale: 1.5 } } },
      ],
    });
    expect(editRowTooltip(edit({ label: "Push in", kind: "zoom" }), { change: mixedZoom, timeline: splitZoomTimeline, media }).meta).toBe("Zoom to 150%");

    const rotationKeyframes = [
      { time: 0, transform: { rotation: 0 } },
      { time: 4, transform: { rotation: 30 } },
    ];
    const reframeTimeline = {
      ...timeline,
      tracks: timeline.tracks.map(t =>
        t.id === "trk_v1"
          ? {
            ...t,
            clips: [
              { id: "clp_rotated", kind: "media", mediaId: "med_main", timelineIn: 10, sourceIn: 10, sourceOut: 14, speed: 1, keyframes: rotationKeyframes },
            ],
          }
          : t.id === "trk_v2"
            ? { ...t, clips: [...t.clips, farClip] }
            : t),
    } as unknown as Timeline;

    const mixedReframe = change({
      ops: [
        farMediaAddOp,
        { op: "updateClip", clipId: "clp_rotated", patch: { keyframes: rotationKeyframes } },
      ],
    });
    expect(editRowTooltip(edit({ label: "Tilt shot", kind: "reframe" }), { change: mixedReframe, timeline: reframeTimeline, media }).meta).toBe("Reframe · Rotates 0° → 30° · 4.0 s");
  });

  it("preserves timelineFallbackDetail for unclassified kind 'other' with a matching media addClip", () => {
    const overlayClip = { id: "clp_other_overlay", kind: "media", mediaId: "med_broll", timelineIn: 10, sourceIn: 0, sourceOut: 4, speed: 1, opacity: 0.5 };
    const overlayTimeline = {
      ...timeline,
      tracks: timeline.tracks.map(t =>
        t.id === "trk_v2"
          ? { ...t, clips: [...t.clips, overlayClip] }
          : t),
    } as unknown as Timeline;

    const otherAdd = change({
      ops: [{ op: "addClip", trackId: "trk_v2", clip: overlayClip }],
    });
    expect(editRowTooltip(edit({ label: "Soft overlay", kind: "other" }), { change: otherAdd, timeline: overlayTimeline, media }).meta).toBe("Overlay · 50% opacity · 4.0 s");
  });
});
