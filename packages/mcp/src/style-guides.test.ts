import { describe, expect, it } from "vitest";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createProject, Transform } from "@scarlet/timeline";
import { ScarletClient, StyleGuideRecord, type Task } from "@scarlet/shared";
import { readStyleColorReference } from "./style-color-reference.js";
import { buildSystemPrompt } from "./prompt.js";
import { createScarletMcpServer } from "./server.js";

function makeClient(routes: Record<string, (init?: RequestInit) => unknown>) {
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname.replace(/^\/api/, "");
    const key = `${init?.method ?? "GET"} ${path}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ error: { code: "not_found", message: key } }), { status: 404, headers: { "Content-Type": "application/json" } });
    const data = handler(init);
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: fetcher });
}

describe("style guide MCP tools and prompts", () => {
  it("matches the saved style’s PNG and JPEG stills without reading an unrelated asset", async () => {
    const pixels = new PNG({ width: 64, height: 64 });
    for (let i = 0; i < pixels.data.length; i += 4) {
      pixels.data.set([i % 256, 60 + i % 160, 60 + i % 128, 255], i);
    }
    const png = PNG.sync.write(pixels).toString("base64");
    const jpg = jpeg.encode(pixels, 90).data.toString("base64");
    const guide = StyleGuideRecord.parse({
      id: "sg_studio", name: "studio",
      assets: ["a.png", "b.jpg", "other.png"].map(name => ({ id: name.split(".")[0], name, size: 100 })),
      colorLook: { references: [{ assetId: "a", label: "Bright" }, { assetId: "b" }] },
    });
    let reads = 0;
    const client = makeClient({
      "GET /style-guides/sg_studio": () => ({ styleGuide: guide, edits: [] }),
      "POST /style-guides/sg_studio/assets/a/read": () => ({ image: { mime: "image/png", data: png } }),
      "POST /style-guides/sg_studio/assets/b/read": () => ({ image: { mime: "image/jpeg", data: jpg } }),
      "POST /style-guides/sg_studio/assets/other/read": () => { reads++; return {}; },
      "POST /projects/prj_1/timeline-pictures": () => ({ pictures: [{ time: 1, png }] }),
    });
    const server = createScarletMcpServer(client, { projectId: "prj_1", agent: "claude" });
    const [cTr, sTr] = InMemoryTransport.createLinkedPair();
    await server.connect(sTr);
    const mcp = new Client({ name: "style-match", version: "1" });
    await mcp.connect(cTr);
    try {
      for (const { assetId } of guide.colorLook!.references!) {
        const reference = { styleGuideId: guide.id, assetId };
        const source = { version: "ver_a", times: [1] };
        const result = await mcp.callTool({ name: "color_match", arguments: { source, reference } });
        const text = (result.content as Array<{ text: string }>)[0]!.text;
        expect(result.isError, text).toBeFalsy();
        expect(JSON.parse(text)).toMatchObject({ reference, source: { version: "ver_a" } });
      }
      await expect(readStyleColorReference(client, guide.id, "other")).rejects.toThrow(/saved color reference/);
      expect(reads).toBe(0);
      const invalid = Buffer.from(png, "base64");
      invalid.writeUInt32BE(9999999, 16);
      const huge = makeClient({
        "GET /style-guides/sg_studio": () => ({ styleGuide: guide }),
        "POST /style-guides/sg_studio/assets/a/read": () => ({ image: { mime: "image/png", data: invalid.toString("base64") } }),
      });
      await expect(readStyleColorReference(huge, guide.id, "a")).rejects.toThrow(/megapixels/);
    } finally {
      await mcp.close();
      await server.close();
    }
  });

  it("reads style guides via style_guide_get and imports SFX via style_guide_sound_import", async () => {
    const guide = StyleGuideRecord.parse({
      id: "sg_studio",
      name: "studio-look",
      description: "Matte obsidian with warm camera grade",
      instructions: "Use #141416 panels.",
      captionStyle: { fontFamily: "Inter", fontWeight: "bold", color: "#FFFFFF" },
      isDefault: true,
      assets: [{ id: "sga_lut", name: "StudioWarm.cube", size: 2048, mime: "text/plain" }],
      transitions: [{ id: "tr_1", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_1", usageRule: "Default between sections", isDefault: true }],
      sounds: [{ id: "sfx_1", name: "Soft whoosh", source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, duration: 0.45, usageRule: "Paired with push" }],
      colorLook: { name: "Studio Warm", notes: "Warm highlights", lutAssetId: "sga_lut", lutName: "StudioWarm.cube", lutPurpose: "look", adjustments: { warmth: 0.2, highlights: -0.15 } },
    });

    const receivedImportBodies: unknown[] = [];
    const client = makeClient({
      "GET /style-guides": () => ({ styleGuides: [guide] }),
      "GET /style-guides/sg_studio": () => ({ styleGuide: guide, edits: [] }),
      "POST /projects/prj_1/media/from-style-sound": (init) => {
        receivedImportBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return {
          media: { id: "med_sfx1", kind: "audio", name: "Soft whoosh.wav", path: "med_sfx1.wav", duration: 0.45, hasAudio: true },
          name: "Soft whoosh",
          volumeDb: -14,
          volume: 0.1995,
          duration: 0.45,
          usageRule: "Paired with push",
        };
      },
    });

    const server = createScarletMcpServer(client, {
      projectId: "prj_1",
      author: { type: "agent", id: "claude", name: "Claude" },
    });
    const [cTr, sTr] = InMemoryTransport.createLinkedPair();
    await server.connect(sTr);
    const mcp = new Client({ name: "test", version: "1.0.0" });
    await mcp.connect(cTr);

    const listRes = await mcp.callTool({ name: "style_guide_get", arguments: {} });
    const listData = JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text);
    expect(listData.styleGuides[0]).toMatchObject({ name: "studio-look", hasCaptionStyle: true, transitionsCount: 1, soundsCount: 1, hasColorLook: true });
    expect(listData.builtInSounds.some((s: { id: string }) => s.id === "soft-whoosh")).toBe(true);

    const oneRes = await mcp.callTool({ name: "style_guide_get", arguments: { name: "@studio-look" } });
    const oneData = JSON.parse((oneRes.content as Array<{ text: string }>)[0]!.text);
    expect(oneData.styleGuide.captionStyle).toEqual({ fontFamily: "Inter", fontWeight: "bold", color: "#FFFFFF" });
    expect(oneData.styleGuide.colorLook.lutFile).toBe("sg_studio/assets/sga_lut/StudioWarm.cube");
    expect(oneData.styleGuide.colorLook.lutEffect.params).toEqual({ file: "sg_studio/assets/sga_lut/StudioWarm.cube", look: true });
    expect(oneData.styleGuide.sounds[0].volume).toBeCloseTo(0.1995, 3);

    const impRes = await mcp.callTool({ name: "style_guide_sound_import", arguments: { styleGuideId: "sg_studio", soundId: "sfx_1" } });
    const impData = JSON.parse((impRes.content as Array<{ text: string }>)[0]!.text);
    expect(impData).toMatchObject({ mediaId: "med_sfx1", volumeDb: -14, volume: 0.1995, duration: 0.45 });
    expect(receivedImportBodies[0]).toEqual({ styleGuideId: "sg_studio", soundId: "sfx_1" });

    // `builtin:` shorthand in soundId normalizes cleanly to builtInId
    await mcp.callTool({ name: "style_guide_sound_import", arguments: { soundId: "builtin:subtle-pop" } });
    expect(receivedImportBodies[1]).toEqual({ builtInId: "subtle-pop" });

    await mcp.close();
    await server.close();
  });

  it("allows style_guide_update to save transitions, sounds, and colorLook during style_guide_edit tasks", async () => {
    const savedBodies: unknown[] = [];
    const client = makeClient({
      "POST /projects/prj_1/tasks/tsk_sg/style-guide-edit": (init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        savedBodies.push(body);
        return {
          styleGuide: StyleGuideRecord.parse({
            id: "sg_studio",
            name: "studio-look",
            description: body.description ?? "",
            instructions: body.instructions ?? "",
            transitions: body.transitions ?? [],
            sounds: body.sounds ?? [],
            colorLook: body.colorLook ?? undefined,
          }),
        };
      },
    });
    const task = {
      id: "tsk_sg",
      projectId: "prj_1",
      kind: "style_guide_edit",
      state: "running",
      agent: "claude",
      hostId: "host_1",
      startedAt: "2026-11-26T10:00:00.000Z",
      instruction: "Add a push transition with soft whoosh and warm color look",
      context: { styleGuideId: "sg_studio" },
      createdBy: { type: "user", id: "u1", name: "Editor" },
    } as unknown as Task;

    const server = createScarletMcpServer(client, {
      projectId: "prj_1",
      taskId: task.id,
      task,
      agent: "claude",
      author: { type: "agent", id: "claude", name: "Claude" },
    });
    const [cTr, sTr] = InMemoryTransport.createLinkedPair();
    await server.connect(sTr);
    const mcp = new Client({ name: "test", version: "1.0.0" });
    await mcp.connect(cTr);

    // How each field is filled and what a missing font asks of the run are the tools' to say, not the prompt's (2026-11-30).
    const described = Object.fromEntries((await mcp.listTools()).tools.map(t => [t.name, t.description ?? ""]));
    expect(described.style_guide_update).toContain("transitions, graphics and sounds each replace the whole list: include the items to keep");
    expect(described.style_guide_update).toContain("A look file attached to this guide goes in colorLook as lutAssetId");
    expect(described.style_guide_preview_render).toContain("Use an installed font, or, when the editor asked for the font, ask them with task_question");

    const res = await mcp.callTool({
      name: "style_guide_update",
      arguments: {
        transitions: [{ id: "tr_1", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "builtin:soft-whoosh", usageRule: "Between sections", isDefault: true }],
        colorLook: { name: "Warm Studio", notes: "Warm highlights", adjustments: { exposure: 0.1, warmth: 0.25 } },
      },
    });
    const out = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    expect(out).toMatchObject({ transitionsCount: 1, hasColorLook: true });
    // Shots the editor kept are renamed or taken out by name; the rest of them stay.
    await mcp.callTool({ name: "style_guide_update", arguments: { shots: [{ id: "Me beside a card", name: "Beside a card" }], removeShotIds: ["Corner"] } });
    expect(savedBodies[1]).toEqual({ styleGuideId: "sg_studio", hostId: "host_1", shots: [{ id: "Me beside a card", name: "Beside a card" }], removeShotIds: ["Corner"] });
    expect(savedBodies[0]).toMatchObject({
      styleGuideId: "sg_studio",
      hostId: "host_1",
      transitions: [expect.objectContaining({ type: "push", soundId: "builtin:soft-whoosh" })],
      colorLook: expect.objectContaining({ name: "Warm Studio" }),
    });

    await mcp.close();
    await server.close();
  });

  it("injects transitions, sound effects, and camera color look into edit and style_guide_edit prompts", () => {
    const project = createProject("Demo");
    const editPrompt = buildSystemPrompt({
      project: { project, timeline: null },
      task: { instruction: "Grade and transition the sections", kind: "edit", agent: "claude", context: {} },
      skills: [],
      libraryStyleGuides: [{
        id: "sg_1",
        name: "studio-look",
        description: "Editorial dark",
        instructions: "Use matte black cards.",
        reason: "default",
        assets: [],
        transitions: [
          { id: "tr_1", name: "Section push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_1", usageRule: "Default between sections", isDefault: true },
          { id: "tr_swipe", name: "Swipe", type: "wipe", duration: 0.35, direction: "right", usageRule: "", isDefault: false },
          { id: "tr_ink", name: "Ink", type: "pack", duration: 1, direction: "left", packId: "pk_ink", packName: "Ink bleed", packMode: "luma", usageRule: "", isDefault: false },
        ],
        sounds: [{ id: "sfx_1", name: "Soft whoosh", source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, volumeLinear: 0.1995, duration: 0.45, usageRule: "On push" }],
        colorLook: { name: "Warm Studio", notes: "Subtle warmth", references: [{ assetId: "sga_frame", label: "Indoor daylight" }], grade: { mix: 0.75 }, lutPurpose: "look", lutAssetId: "sga_lut", lutName: "Warm.cube", lutFile: "sg_1/assets/sga_lut/Warm.cube", adjustments: { exposure: 0.15, contrast: 1.05, saturation: 1, warmth: 0.2, tint: 0, shadows: 0.1, highlights: -0.15, blacks: 0, whites: 0, gamma: 1 } },
      }],
    });
    expect(editPrompt).toContain("### Preferred transitions");
    expect(editPrompt).toContain("Section push [Default]: push left, 0.4 s");
    // A saved wipe keeps the way it travels, and a pack transition names the pack it plays (2026-12-01).
    expect(editPrompt).toContain("Swipe: wipe right, 0.35 s");
    expect(editPrompt).toContain(`Ink: pack "Ink bleed" (packId="pk_ink", luma), 1 s`);
    expect(editPrompt).toContain("### Sound effects (SFX)");
    expect(editPrompt).toContain(`- "Soft whoosh" (soundId="sfx_1", -14 dB / volume 0.1995, 0.45 s · when: On push)`);
    // How a sound comes into the project is style_guide_sound_import's to say (2026-11-30).
    expect(editPrompt).not.toContain("style_guide_sound_import");
    expect(editPrompt).toContain("### Camera color look");
    expect(editPrompt).toContain("sg_1/assets/sga_lut/Warm.cube");
    expect(editPrompt).toContain('Color reference (Indoor daylight): {"styleGuideId":"sg_1","assetId":"sga_frame"}');
    expect(editPrompt).toContain('Reusable grade settings: {"mix":0.75}');
    expect(editPrompt).toContain("look: true, after camera conversion");

    const guide = StyleGuideRecord.parse({
      id: "sg_1",
      name: "studio-look",
      transitions: [{ id: "tr_ink", name: "Ink", type: "pack", duration: 1, direction: "left", packId: "pk_ink", packName: "Ink bleed", packMode: "luma", usageRule: "", isDefault: false }],
    });
    const authorPrompt = buildSystemPrompt({
      project: { project, timeline: null },
      task: { instruction: "Add whoosh", kind: "style_guide_edit", agent: "claude", context: { styleGuideId: "sg_1" } },
      skills: [],
      editStyleGuide: { guide, assets: [], hasPreview: false },
    });
    // The still of a kept shot is Scarlet's, not a file to use; the shot itself is listed by name.
    const file = (id: string, name: string) => ({ id, name, size: 10, createdAt: "2026-12-14T10:00:00.000Z", path: `/styles/${name}` });
    const withShot = { ...guide, shots: [{ id: "shot_1", name: "Me beside a card", when: "when a post backs it up", duration: 8, canvas: { width: 1920, height: 1080 },
      layers: [{ plays: "camera" as const, transform: Transform.parse({}) }], pictureAssetId: "sga_still" }] };
    const files = [file("sga_logo", "logo.svg"), file("sga_still", "Me beside a card.jpg")];
    for (const prompt of [
      buildSystemPrompt({ project: { project, timeline: null }, task: { instruction: "Name it better", kind: "style_guide_edit", agent: "claude", context: { styleGuideId: "sg_1" } }, skills: [], editStyleGuide: { guide: withShot, assets: files, hasPreview: false } }),
      buildSystemPrompt({ project: { project, timeline: null }, task: { instruction: "Edit it", kind: "edit", agent: "claude", context: {} }, skills: [], libraryStyleGuides: [{ ...withShot, reason: "default", assets: files, sounds: [], colorLook: undefined }] }),
    ]) {
      expect(prompt).toContain("logo.svg");
      expect(prompt).toContain("Me beside a card");
      expect(prompt).not.toContain("sga_still");
    }
    expect(authorPrompt).toContain("soft-whoosh");
    expect(authorPrompt).toContain("Color look");
    expect(authorPrompt).toContain(`pack="Ink bleed" (packId="pk_ink", luma)`);
    expect(authorPrompt).not.toContain("lutAssetId");
  });

  it("supports reusable graphics and sting transitions across style_guide_get, style_guide_media_import, style_guide_update, and prompts", async () => {
    const guide = StyleGuideRecord.parse({
      id: "sg_brand",
      name: "matt-brand",
      description: "Clean titles and stings",
      instructions: "Red accent rule.",
      isDefault: true,
      assets: [{ id: "sga_sting", name: "ff-sting.mov", size: 2_000_000, mime: "video/quicktime", duration: 0.8, width: 1920, height: 1080, hasAlpha: true, hasAudio: true }],
      graphics: [
        { id: "gfx_sting", name: "Logo sting", kind: "sting", assetId: "sga_sting", duration: 0.8, hasAlpha: true, hasAudio: true, volumeDb: -12, usageRule: "Covers the join" },
        { id: "gfx_lt", name: "Lower third", kind: "graphic", html: "<div>Name</div>", editableText: true, duration: 4, usageRule: "First appearance" },
      ],
      transitions: [
        { id: "tr_topic", name: "Topic change", type: "sting", duration: 0.8, direction: "left", graphicId: "gfx_sting", isDefault: true, usageRule: "Between topics" },
      ],
    });

    const mediaBodies: unknown[] = [];
    const client = makeClient({
      "GET /style-guides": () => ({ styleGuides: [guide] }),
      "GET /style-guides/sg_brand": () => ({ styleGuide: guide, edits: [] }),
      "POST /projects/prj_1/media/from-style-media": (init) => {
        mediaBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return {
          media: { id: "med_sting", kind: "graphic", name: "Logo sting.mov", path: "med_sting.mov", duration: 0.8, width: 1920, height: 1080, hasAlpha: true, hasAudio: true },
          name: "Logo sting",
          graphicKind: "sting",
          duration: 0.8,
          width: 1920,
          height: 1080,
          hasAlpha: true,
          hasAudio: true,
          volumeDb: -12,
          volume: 0.2512,
          usageRule: "Covers the join",
        };
      },
    });

    const server = createScarletMcpServer(client, {
      projectId: "prj_1",
      author: { type: "agent", id: "claude", name: "Claude" },
    });
    const [cTr, sTr] = InMemoryTransport.createLinkedPair();
    await server.connect(sTr);
    const mcp = new Client({ name: "test", version: "1.0.0" });
    await mcp.connect(cTr);

    const listData = JSON.parse(((await mcp.callTool({ name: "style_guide_get", arguments: {} })).content as Array<{ text: string }>)[0]!.text);
    expect(listData.styleGuides[0]).toMatchObject({ name: "matt-brand", transitionsCount: 1, graphicsCount: 2 });

    const detailData = JSON.parse(((await mcp.callTool({ name: "style_guide_get", arguments: { styleGuideId: "sg_brand" } })).content as Array<{ text: string }>)[0]!.text);
    expect(detailData.styleGuide.graphics[0]).toMatchObject({ id: "gfx_sting", volumeDb: -12 });
    expect(detailData.styleGuide.graphics[0].volume).toBeCloseTo(0.2512, 3);

    const impRes = await mcp.callTool({ name: "style_guide_media_import", arguments: { styleGuideId: "sg_brand", graphicId: "gfx_sting" } });
    const impData = JSON.parse((impRes.content as Array<{ text: string }>)[0]!.text);
    expect(impData).toMatchObject({ mediaId: "med_sting", mediaKind: "graphic", graphicKind: "sting", duration: 0.8, hasAlpha: true, hasAudio: true, volumeDb: -12 });
    expect(mediaBodies[0]).toEqual({ styleGuideId: "sg_brand", graphicId: "gfx_sting" });

    // Refuses empty args without hitting server.
    const badRes = await mcp.callTool({ name: "style_guide_media_import", arguments: { styleGuideId: "sg_brand" } });
    expect(badRes.isError).toBe(true);
    expect(mediaBodies).toHaveLength(1);

    await mcp.close();
    await server.close();

    // Prompt injection includes Graphics and sting transitions without naming MCP tools.
    const project = createProject("Demo");
    const editPrompt = buildSystemPrompt({
      project: { project, timeline: null },
      task: { instruction: "Add our sting between topics", kind: "edit", agent: "claude", context: {} },
      skills: [],
      libraryStyleGuides: [{
        id: guide.id,
        name: guide.name,
        description: guide.description,
        instructions: guide.instructions,
        reason: "default",
        assets: [],
        transitions: guide.transitions,
        graphics: guide.graphics.map(gr => ({ ...gr, ...(gr.volumeDb !== undefined && { volumeLinear: 0.2512 }) })),
        sounds: [],
      }],
    });
    expect(editPrompt).toContain("### Preferred transitions");
    expect(editPrompt).toContain(`Topic change [Default]: sting (Logo sting, graphicId="gfx_sting"), 0.8 s · own sound (-12 dB / volume 0.2512) · when: Between topics`);
    expect(editPrompt).toContain("### Graphics");
    expect(editPrompt).toContain(`- "Logo sting" (graphicId="gfx_sting", sting, 0.80 s, alpha, audio -12 dB / volume 0.2512 · when: Covers the join)`);
    expect(editPrompt).toContain(`- "Lower third" (graphicId="gfx_lt", graphic, 4.00 s, words change each time, HTML graphic · when: First appearance)`);
    expect(editPrompt).not.toContain("style_guide_media_import");

    const authorPrompt = buildSystemPrompt({
      project: { project, timeline: null },
      task: { instruction: "Add sting", kind: "style_guide_edit", agent: "claude", context: { styleGuideId: guide.id } },
      skills: [],
      editStyleGuide: {
        guide,
        assets: [{ ...guide.assets[0]!, path: "/tmp/ff-sting.mov" }],
        hasPreview: false,
      },
    });
    expect(authorPrompt).toContain("Current reusable graphics:");
    expect(authorPrompt).toContain(`"Logo sting": sting, asset:sga_sting, 0.80s, alpha, audio -12 dB`);
    expect(authorPrompt).toContain("1920×1080, alpha, audio");
  });

  it("omits bulky graphic html from full style_guide_get by default, returns slots, fetches one graphic by graphicId, and lists slots in prompts", async () => {
    const templateHtml = `<!doctype html><html><body>
      <div class="ff-pub-name" data-slot="publication">The Signal</div>
      <h1 class="ff-headline" data-slot="headline">Headline</h1>
      <div class="ff-hl-wrap" data-slot-lines="highlight"><span class="ff-hl-line">Key line</span></div>
      ${"<!-- pad -->".repeat(2000)}
    </body></html>`;
    const guide = StyleGuideRecord.parse({
      id: "sg_ff",
      name: "ff-style",
      description: "Forward Future",
      instructions: "Use stepped orange corners.",
      isDefault: true,
      graphics: [
        { id: "gfx_ff_full_article", name: "Full-screen article", kind: "graphic", html: templateHtml, editableText: true, duration: 8, width: 1920, height: 1080, hasAlpha: false, placement: "full screen", usageRule: "Article excerpts" },
      ],
    });

    const client = makeClient({
      "GET /style-guides": () => ({ styleGuides: [guide] }),
      "GET /style-guides/sg_ff": () => ({ styleGuide: guide, edits: [] }),
    });
    const server = createScarletMcpServer(client, {
      projectId: "prj_1",
      author: { type: "agent", id: "claude", name: "Claude" },
    });
    const [cTr, sTr] = InMemoryTransport.createLinkedPair();
    await server.connect(sTr);
    const mcp = new Client({ name: "test", version: "1.0.0" });
    await mcp.connect(cTr);

    // Default guide read omits raw html so large multi-template guides stay well under harness spill limits.
    const compactText = ((await mcp.callTool({ name: "style_guide_get", arguments: { styleGuideId: "sg_ff" } })).content as Array<{ text: string }>)[0]!.text;
    expect(compactText.length).toBeLessThan(4000);
    const compact = JSON.parse(compactText);
    expect(compact.styleGuide.graphics[0]).toMatchObject({
      id: "gfx_ff_full_article",
      hasHtml: true,
      htmlChars: templateHtml.length,
    });
    expect(compact.styleGuide.graphics[0].html).toBeUndefined();
    expect(compact.styleGuide.graphics[0].slots.map((s: { name: string }) => s.name)).toEqual(["publication", "headline", "highlight"]);

    // A targeted lookup keeps exactly the same fields without putting the page into the conversation.
    const oneData = JSON.parse(((await mcp.callTool({ name: "style_guide_get", arguments: { name: "@ff-style", graphicId: "gfx_ff_full_article" } })).content as Array<{ text: string }>)[0]!.text);
    expect(oneData).toMatchObject({ styleGuideId: "sg_ff", styleGuideName: "ff-style" });
    expect(oneData.graphic).toEqual(compact.styleGuide.graphics[0]);
    const source = await mcp.callTool({ name: "style_guide_get", arguments: { styleGuideId: "sg_ff", graphicId: "gfx_ff_full_article", includeHtml: true } });
    expect(JSON.parse((source.content as Array<{ text: string }>)[0]!.text).graphic.html).toBe(templateHtml);

    // includeHtml: true still returns html when explicitly requested.
    const fullData = JSON.parse(((await mcp.callTool({ name: "style_guide_get", arguments: { styleGuideId: "sg_ff", includeHtml: true } })).content as Array<{ text: string }>)[0]!.text);
    expect(fullData.styleGuide.graphics[0].html).toBe(templateHtml);

    await mcp.close();
    await server.close();

    // Prompt injection surfaces discovered slot names beside the graphicId without naming MCP tools.
    const project = createProject("Demo");
    const editPrompt = buildSystemPrompt({
      project: { project, timeline: null },
      task: { instruction: "Add an article card", kind: "edit", agent: "claude", context: {} },
      skills: [],
      libraryStyleGuides: [{
        id: guide.id,
        name: guide.name,
        description: guide.description,
        instructions: guide.instructions,
        reason: "default",
        assets: [],
        graphics: guide.graphics,
      }],
    });
    expect(editPrompt).toContain(`- "Full-screen article" (graphicId="gfx_ff_full_article", graphic, full screen, 8.00 s, words change each time, HTML graphic, slots: publication, headline, highlight · when: Article excerpts)`);
  });
});
