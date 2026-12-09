import { describe, expect, it } from "vitest";
import { EDITING_TOOL_GROUPS, SCARLET_TOOL_NAMES } from "./editingTools.js";

describe("the editing tools inventory", () => {
  it("lists every tool once, and leaves the authoring-only tools to the tasks that may use them", () => {
    const all = EDITING_TOOL_GROUPS.flatMap(g => [...g.tools]);
    const authoringOnly = new Set([
      "image_prepare_references",
      "image_submit",
      "skill_save_from_change",
      "skill_save_edit",
      "style_guide_update",
      "style_guide_preview_render",
      "style_guide_preview_get",
      "style_guide_preview_backdrop",
      "learn_session_get",
      "learn_video_frame",
      "learn_video_clip",
      "learn_video_audio",
      "learn_watch",
      "learn_listen",
      "learn_save_draft",
      "learn_preview_render",
    ]);
    expect(new Set(all).size).toBe(all.length);
    expect(SCARLET_TOOL_NAMES).toEqual(all.filter(name => !authoringOnly.has(name)));
    expect(SCARLET_TOOL_NAMES).toContain("timeline_propose");
  });

});
