import { describe, expect, it } from "vitest";
import { Transform } from "@scarlet/timeline";
import {
  BUILT_IN_STYLE_SOUNDS,
  dbToLinearGain,
  editShots,
  findBuiltInStyleSound,
  ImportStyleGuideMediaRequest,
  ImportStyleGuideSoundRequest,
  parseStyleGuideDefinitionJson,
  serializeStyleGuideDefinition,
  StyleGuideColorLook,
  StyleGuideGraphic,
  StyleGuideRecord,
  styleGuideMentions,
  synthesizeBuiltInSfxWav,
  TaskStyleGuideDraft,
  type StyleGuideShot,
} from "./index.js";

it("keeps portable grade controls while excluding a shot’s masks and temporary matte", () => {
  const grade = { curves: { rgb: [[0, 0], [0.5, 0.6], [1, 1]] }, mix: 0.5 };
  expect(StyleGuideColorLook.parse({ grade }).grade).toEqual(grade);
  for (const extra of [{ matte: true }, { mask: { box: [0, 0, 1, 1] } }, { mix: 1.1 }]) {
    expect(StyleGuideColorLook.safeParse({ grade: { ...grade, ...extra } }).success).toBe(false);
  }
  const references = Array.from({ length: 9 }, (_, i) => ({ assetId: `asset_${i}` }));
  expect(StyleGuideColorLook.safeParse({ references }).success).toBe(false);
});

describe("built-in style guide sound effects", () => {
  it("synthesizes deterministic valid 48 kHz 16-bit PCM WAV buffers for every starter sound", () => {
    expect(BUILT_IN_STYLE_SOUNDS.map(s => s.id)).toEqual(expect.arrayContaining([
      "soft-whoosh", "subtle-pop", "airy-slide", "subtle-riser", "clean-chime", "crisp-tick",
      "marker-swipe", "soft-click", "soft-thud", "paper-flip",
    ]));
    const signatures = new Set<string>();
    for (const sound of BUILT_IN_STYLE_SOUNDS) {
      expect(findBuiltInStyleSound(sound.id)).toBe(sound);
      expect(findBuiltInStyleSound(`builtin:${sound.id}`)).toBe(sound);
      const wav1 = synthesizeBuiltInSfxWav(sound.id)!;
      const wav2 = synthesizeBuiltInSfxWav(`builtin:${sound.id}`)!;
      expect(wav1).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(wav1).equals(Buffer.from(wav2))).toBe(true);
      signatures.add(Buffer.from(wav1.subarray(44, Math.min(wav1.byteLength, 44 + 256))).toString("hex"));
      // RIFF / WAVE header checks
      expect(Buffer.from(wav1.subarray(0, 4)).toString("ascii")).toBe("RIFF");
      expect(Buffer.from(wav1.subarray(8, 12)).toString("ascii")).toBe("WAVE");
      const view = new DataView(wav1.buffer, wav1.byteOffset, wav1.byteLength);
      expect(view.getUint16(20, true)).toBe(1); // PCM
      expect(view.getUint32(24, true)).toBe(48_000); // 48 kHz
      expect(view.getUint16(34, true)).toBe(16); // 16-bit
      const expectedSamples = Math.round(sound.duration * 48_000);
      expect(view.getUint32(40, true)).toBe(expectedSamples * 2);
      // Ensure non-silent audio
      let peak = 0;
      for (let i = 44; i + 1 < wav1.byteLength; i += 2) {
        peak = Math.max(peak, Math.abs(view.getInt16(i, true)));
      }
      expect(peak).toBeGreaterThan(20_000);
    }
    expect(signatures.size).toBe(BUILT_IN_STYLE_SOUNDS.length);
    expect(synthesizeBuiltInSfxWav("does-not-exist")).toBeUndefined();
  });

  it("converts dB levels to clamped linear gain multipliers", () => {
    expect(dbToLinearGain(0)).toBe(1);
    expect(dbToLinearGain(-6)).toBeCloseTo(0.5012, 3);
    expect(dbToLinearGain(-14)).toBeCloseTo(0.1995, 3);
    expect(dbToLinearGain(-100)).toBe(dbToLinearGain(-48));
  });
});

describe("extended StyleGuideRecord schemas", () => {
  it("defaults transitions and sounds for legacy records and validates transitions, sounds, and color looks", () => {
    const legacy = StyleGuideRecord.parse({
      id: "sg_old",
      name: "legacy-look",
      description: "Legacy visual guide",
      instructions: "Use Inter.",
      isDefault: false,
      assets: [],
    });
    expect(legacy.transitions).toEqual([]);
    expect(legacy.sounds).toEqual([]);
    expect(legacy.colorLook).toBeUndefined();

    const full = StyleGuideRecord.parse({
      id: "sg_full",
      name: "studio-kit",
      transitions: [
        { id: "tr_1", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_1", usageRule: "Default between sections", isDefault: true },
      ],
      sounds: [
        { id: "sfx_1", name: "Soft whoosh", source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, duration: 0.45, usageRule: "Paired with push transitions" },
      ],
      colorLook: {
        name: "Warm studio",
        notes: "Gentle warmth and soft highlight rolloff",
        lutAssetId: "sga_cube",
        lutName: "StudioWarm.cube",
        adjustments: { exposure: 0.15, warmth: 0.25, highlights: -0.2 },
      },
    });
    expect(full.transitions[0]!.type).toBe("push");
    expect(full.colorLook!.adjustments).toMatchObject({ exposure: 0.15, contrast: 1, saturation: 1, warmth: 0.25, highlights: -0.2 });

    expect(TaskStyleGuideDraft.safeParse({ colorLook: null }).success).toBe(true);
    expect(ImportStyleGuideSoundRequest.safeParse({ builtInId: "soft-whoosh" }).success).toBe(true);
    expect(ImportStyleGuideSoundRequest.safeParse({}).success).toBe(false);
  });

  it("parses and round-trips portable style definition JSON files, rejecting unrelated JSON", () => {
    const raw = JSON.stringify({
      version: 1,
      name: "Studio Editorial",
      description: "Obsidian cards & warm studio cameras",
      instructions: "## Palette\n- Surface: #141416",
      sounds: [
        { name: "Whoosh", builtInId: "soft-whoosh", volumeDb: -15 },
      ],
      transitions: [
        { name: "Section push", type: "push", duration: 0.4, direction: "left", sound: "Whoosh", usageRule: "Between sections", isDefault: true },
        { name: "Whip", type: "whip", duration: 0.3, sound: "airy-slide", isDefault: true },
        { name: "Ink", type: "pack", duration: 1, packId: "pk_ink", packName: "Ink bleed", packMode: "luma" },
      ],
      colorLook: {
        name: "Warm Studio",
        notes: "Gentle warmth and lifted shadows",
        adjustments: { exposure: 0.15, warmth: 0.24, highlights: -0.2 },
      },
    });
    const parsed = parseStyleGuideDefinitionJson(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.name).toBe("studio-editorial");
    expect(parsed!.sounds).toHaveLength(1);
    expect(parsed!.sounds![0]!).toMatchObject({ source: "builtin", builtInId: "soft-whoosh", volumeDb: -15 });
    expect(parsed!.transitions).toHaveLength(3);
    expect(parsed!.transitions![2]!).toMatchObject({ type: "pack", packId: "pk_ink", packName: "Ink bleed", packMode: "luma" });
    expect(parsed!.transitions![0]!.soundId).toBe(parsed!.sounds![0]!.id);
    expect(parsed!.transitions![0]!.isDefault).toBe(true);
    // Only the first transition keeps isDefault
    expect(parsed!.transitions![1]!.isDefault).toBe(false);
    expect(parsed!.transitions![1]!.soundId).toBe("builtin:airy-slide");
    expect(parsed!.colorLook!.adjustments).toMatchObject({ exposure: 0.15, warmth: 0.24, highlights: -0.2, contrast: 1 });

    // Round-trip via serializeStyleGuideDefinition
    const full = StyleGuideRecord.parse({
      id: "sg_rt",
      name: parsed!.name!,
      description: parsed!.description,
      instructions: parsed!.instructions,
      transitions: parsed!.transitions,
      sounds: parsed!.sounds,
      colorLook: parsed!.colorLook ?? undefined,
    });
    const exported = JSON.stringify(serializeStyleGuideDefinition(full));
    const reparsed = parseStyleGuideDefinitionJson(exported);
    expect(reparsed).toMatchObject({
      name: "studio-editorial",
      description: "Obsidian cards & warm studio cameras",
      colorLook: { name: "Warm Studio" },
    });
    expect(reparsed!.transitions![2]!).toMatchObject({ packId: "pk_ink", packName: "Ink bleed", packMode: "luma" });

    // Unrelated JSON (e.g. Figma tokens) returns null so Scarlet reads it via chat instead
    expect(parseStyleGuideDefinitionJson(JSON.stringify({ tokens: { brand: "#ff0000" } }))).toBeNull();
    expect(parseStyleGuideDefinitionJson("not json")).toBeNull();
  });

  it("parses bundled preview data and resolves custom sounds and LUTs against bundled assets", () => {
    const raw = JSON.stringify({
      version: 1,
      name: "portable-kit",
      description: "Kit with preview and bundled files",
      instructions: "# Portable Kit",
      assets: [
        { id: "sga_hit", name: "hit.wav", mime: "audio/wav", dataBase64: "UklGRg==" },
        { id: "sga_lut", name: "Warm.cube", mime: "text/plain", dataBase64: "TFVU" },
      ],
      sounds: [{ name: "Custom hit", source: "asset", assetId: "sga_hit", volumeDb: -12 }],
      transitions: [{ name: "Snap", type: "push", sound: "Custom hit" }],
      colorLook: { name: "Film", lutAssetId: "sga_lut", lutName: "Warm.cube", adjustments: { warmth: 0.2 } },
      preview: {
        width: 1920,
        height: 1080,
        html: "<div>Preview</div>",
        pngBase64: "iVBORw0KGgo=",
        linked: [{ path: "abc-logo.png", dataBase64: "iVBORw0KGgo=" }],
      },
    });
    const parsed = parseStyleGuideDefinitionJson(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.assets).toHaveLength(2);
    expect(parsed!.sounds).toEqual([expect.objectContaining({ source: "asset", assetId: "sga_hit" })]);
    expect(parsed!.transitions![0]!.soundId).toBe(parsed!.sounds![0]!.id);
    expect(parsed!.colorLook).toMatchObject({ lutAssetId: "sga_lut", lutName: "Warm.cube" });
    expect(parsed!.preview).toMatchObject({
      width: 1920,
      height: 1080,
      html: "<div>Preview</div>",
      pngBase64: "iVBORw0KGgo=",
      linked: [{ path: "abc-logo.png", dataBase64: "iVBORw0KGgo=" }],
    });
  });

  it("validates reusable graphics, sting transitions, and portable JSON round-trips", () => {
    expect(StyleGuideGraphic.safeParse({ id: "gfx_bad", name: "Empty" }).success).toBe(false);
    expect(StyleGuideGraphic.safeParse({ id: "gfx_lt", name: "Lower third", html: "<div>Name</div>", editableText: true }).success).toBe(true);
    expect(ImportStyleGuideMediaRequest.safeParse({ styleGuideId: "sg_1", graphicId: "gfx_1" }).success).toBe(true);
    expect(ImportStyleGuideMediaRequest.safeParse({ builtInId: "soft-whoosh" }).success).toBe(true);
    expect(ImportStyleGuideMediaRequest.safeParse({}).success).toBe(false);

    const raw = JSON.stringify({
      version: 1,
      name: "matt-brand",
      assets: [
        { id: "sga_sting", name: "ff-sting.mov", mime: "video/quicktime", dataBase64: "AAAA" },
        { id: "sga_bug", name: "ff-bug.png", mime: "image/png", dataBase64: "iVBORw0KGgo=" },
      ],
      graphics: [
        { id: "gfx_sting", name: "Logo sting", kind: "sting", assetId: "sga_sting", duration: 0.8, hasAlpha: true, hasAudio: true, volumeDb: -12, usageRule: "Covers the join" },
        { id: "gfx_lt", name: "Lower third", kind: "graphic", html: "<div>Name</div>", editableText: true, duration: 4, usageRule: "Speaker intro" },
        { id: "gfx_bug", name: "Corner bug", kind: "overlay", assetId: "sga_bug", placement: "top right", hasAlpha: true },
        { id: "gfx_missing", name: "Missing asset", kind: "overlay", assetId: "sga_nope" },
      ],
      transitions: [
        { name: "Topic change", type: "sting", duration: 0.8, graphic: "Logo sting", isDefault: true, usageRule: "Between topics" },
        { name: "Broken sting", type: "sting", duration: 0.5, graphic: "Missing asset" },
        { name: "Cut to screen", type: "whip", duration: 0.3, direction: "left" },
      ],
    });
    const parsed = parseStyleGuideDefinitionJson(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.graphics!.map(g => g.id)).toEqual(["gfx_sting", "gfx_lt", "gfx_bug"]);
    expect(parsed!.transitions!.map(t => [t.name, t.type, t.graphicId])).toEqual([
      ["Topic change", "sting", "gfx_sting"],
      ["Cut to screen", "whip", undefined],
    ]);

    const full = StyleGuideRecord.parse({
      id: "sg_mb",
      name: "matt-brand",
      graphics: parsed!.graphics,
      transitions: parsed!.transitions,
    });
    const exported = serializeStyleGuideDefinition(full);
    expect(exported.graphics).toHaveLength(3);
    expect(exported.transitions).toEqual([
      expect.objectContaining({ type: "sting", graphicId: "gfx_sting" }),
      expect.objectContaining({ type: "whip" }),
    ]);

    // If a default sting transition's graphic asset isn't available, the sting transition drops and default moves on.
    const withoutAssets = parseStyleGuideDefinitionJson(JSON.stringify(exported));
    expect(withoutAssets!.graphics!.map(g => g.id)).toEqual(["gfx_lt"]);
    expect(withoutAssets!.transitions!.map(t => [t.name, t.isDefault])).toEqual([["Cut to screen", true]]);
  });
});

describe("shots a style keeps", () => {
  const shot = (id: string, name: string): StyleGuideShot => ({ id, name, when: "", duration: 8, canvas: { width: 1920, height: 1080 }, layers: [{ plays: "camera", transform: Transform.parse({}) }] });
  const guide = StyleGuideRecord.parse({ id: "sg_1", name: "studio", createdAt: "2026-12-14T10:00:00.000Z", updatedAt: "2026-12-14T10:00:00.000Z",
    shots: [{ ...shot("shot_1", "Me beside a card"), pictureAssetId: "sga_still", from: { projectId: "prj_1", projectName: "Unreleased", time: 6 } }, shot("shot_2", "Corner")] });

  it("renames and takes out the ones named, and says which it doesn't have", () => {
    expect(editShots(guide, {})).toBeUndefined();
    const { shots } = editShots(guide, { shots: [{ id: "me beside a CARD", when: "when a post backs it up" }], removeShotIds: ["shot_2"] })!;
    expect(shots).toEqual([{ ...guide.shots![0], when: "when a post backs it up" }]);
    expect(editShots(guide, { removeShotIds: ["Split"] })!.error).toBe("@studio has no saved shot “Split”. It has “Me beside a card”, “Corner”.");
    expect(editShots(guide, { shots: [{ id: "Corner", name: "me beside a card" }] })!.error).toContain("two saved shots called");
    // Two that trade names end with one each.
    expect(editShots(guide, { shots: [{ id: "shot_1", name: "Corner" }, { id: "shot_2", name: "Me beside a card" }] })!.shots!.map(s => s.name)).toEqual(["Corner", "Me beside a card"]);
  });

  it("leaves in a style file without their stills or the video they came from", () => {
    const text = JSON.stringify(serializeStyleGuideDefinition(guide));
    expect(text).not.toContain("Unreleased");
    expect(text).not.toContain("sga_still");
    expect(parseStyleGuideDefinitionJson(text)!.shots).toEqual([shot("shot_1", "Me beside a card"), shot("shot_2", "Corner")]);
  });
});

describe("styleGuideMentions", () => {
  it("finds @style-name mentions beside markdown, quotes, possessives, and punctuation", () => {
    for (const text of [
      "**@neon-dark**",
      "`@neon-dark`",
      '"@neon-dark"',
      "“@neon-dark”",
      "'@neon-dark'",
      "‘@neon-dark’",
      "@neon-dark's",
      "@neon-dark’s",
      "Match **@neon-dark**'s palette",
      "(@neon-dark)",
      "@neon-dark.",
    ]) {
      expect(styleGuideMentions(text), text).toEqual(["neon-dark"]);
    }
  });

  it("ignores @ inside URLs, emails and longer handles", () => {
    expect(
      styleGuideMentions(
        'Use **@neon-dark** for https://x.com/@a, bob@b.com, alice.smith@c.com, alice+tag@d.com, https://www.youtube.com/results?search_query=@e, credit @f_studio, @g-dark_studio and @h-dark-v2_studio and "video team"@i.studio',
      ),
    ).toEqual(["neon-dark"]);
  });
});
