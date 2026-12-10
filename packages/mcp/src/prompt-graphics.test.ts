import { expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import { buildSystemPrompt } from "./prompt.js";

const project = createProject("Graphics");
const task = { instruction: "Put a lower third on Daniel, in our style", kind: "edit" as const, agent: "claude" as const, context: {} };

it("names the files the editor attached and the project's style guide", () => {
  const prompt = buildSystemPrompt({
    project: { project, timeline: null }, task, skills: [],
    attachments: [{ id: "att_1", name: "Inter-Bold.ttf", size: 300_000, path: "/lib/projects/p/attachments/att_1/Inter-Bold.ttf" }],
    styleGuide: { name: "Brand guide.pdf", path: "/lib/projects/p/style-guide/Brand guide.pdf", mime: "application/pdf" },
  });
  expect(prompt).toContain(`- File the editor attached: "Inter-Bold.ttf" (font file, 293 KB), attachment att_1, at /lib/projects/p/attachments/att_1/Inter-Bold.ttf`);
  // How closely each part of a guide is followed is taste, in the skills that read it (2026-11-30).
  expect(prompt).toContain(`# Style guide\n\nThe editor gave this project a style guide, "Brand guide.pdf".\n\nIt is in the PDF at /lib/projects/p/style-guide/Brand guide.pdf.`);
});

it("gives pasted guide text in full and says nothing of graphics a project doesn't have", () => {
  expect(buildSystemPrompt({ project: { project, timeline: null }, task, skills: [], styleGuide: { name: "House style", text: "White on red.\nNo drop shadows." } }))
    .toContain(`"House style".\n\nWhite on red.\nNo drop shadows.`);
  const plain = buildSystemPrompt({ project: { project, timeline: null }, task, skills: [] });
  expect(plain).not.toContain("# Style guide");
  expect(plain).not.toContain("File the editor attached");
});

it("says what the editor drew on the picture, where, and which attachment shows it", () => {
  const drawn = { ...task, instruction: "Blur the line and put the logo at the dot", context: { pictureMarks: {
    attachmentId: "att_frame", time: 7, version: "ver_1",
    marks: [
      { kind: "draw" as const, box: { x: 0.55, y: 0.4, w: 0.1, h: 0.2 }, points: [[0.55, 0.5], [0.65, 0.5]] as [number, number][] },
      { kind: "point" as const, box: { x: 0.7, y: 0.3, w: 0, h: 0 } },
    ],
  } } };
  const prompt = buildSystemPrompt({ project: { project, timeline: null }, task: drawn, skills: [],
    attachments: [{ id: "att_frame", name: "Marked frame 0.07.png", size: 9000, mime: "image/png", path: "/lib/projects/p/attachments/att_frame/Marked frame 0.07.png" }] });
  expect(prompt).toContain(`- The editor drew 2 marks on the picture at timeline 7.00 s (0:07.00) on version ver_1, in fractions of the frame from its top left: a line drawn by hand over 0.55–0.65 across and 0.40–0.60 down; a point at 0.70 across, 0.30 down. The frame with the marks drawn on it is attachment att_frame ("Marked frame 0.07.png").`);
  const answer = buildSystemPrompt({ project: { project, timeline: null }, task, skills: [],
    qa: [{ question: "Where?", answer: "Here", pictureMarks: drawn.context.pictureMarks }] });
  expect(answer).toContain("On attachment att_frame at 7 s of ver_1: a line drawn by hand over 0.55–0.65 across and 0.40–0.60 down; a point at 0.70 across, 0.30 down.");
  const one = buildSystemPrompt({ project: { project, timeline: null }, skills: [],
    task: { ...drawn, context: { pictureMarks: { ...drawn.context.pictureMarks, marks: [{ kind: "box" as const, box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }] } } } });
  expect(one).toContain("drew a mark on the picture at timeline 7.00 s (0:07.00) on version ver_1, in fractions of the frame from its top left: a box over 0.10–0.40 across and 0.20–0.60 down.");
});

it("gives a library style guide's caption style and rules as saved, with no graphics taste of the prompt's own", () => {
  const prompt = buildSystemPrompt({
    project: { project, timeline: null },
    task,
    skills: [],
    libraryStyleGuides: [
      {
        id: "sg_brand",
        name: "channel-brand",
        description: "Crisp white captions with amber highlight and slate cards",
        instructions: "Use Inter Bold for captions and lower thirds.",
        captionStyle: {
          fontFamily: "Inter",
          fontWeight: "bold",
          color: "#FFFFFF",
          highlightColor: "#F59E0B",
          backgroundColor: "#0F172ACC",
          y: 0.86,
        },
        reason: "default",
        assets: [{ id: "sga_1", name: "Inter-Bold.ttf", size: 220_000, mime: "font/ttf", path: "/lib/style-guides/sg_brand/assets/sga_1/Inter-Bold.ttf" }],
      },
    ],
  });
  expect(prompt).toContain(`## @channel-brand\nThe editor's default style (@channel-brand), which applies automatically unless another @style is named. Its styleGuideId is "sg_brand".`);
  expect(prompt).toContain("Use Inter Bold for captions and lower thirds.");
  expect(prompt).toContain("### Caption style");
  expect(prompt).toContain(`"fontWeight": "bold"`);
  expect(prompt).toContain(`"highlightColor": "#F59E0B"`);
  expect(prompt).toContain(`- "Inter-Bold.ttf" (font file, 215 KB), styleGuideId="sg_brand", assetId="sga_1", at /lib/style-guides/sg_brand/assets/sga_1/Inter-Bold.ttf`);
  // The skills say how closely graphics follow a guide, and each tool says how it uses the guide's data.
  for (const said of ["loosely as inspiration", "transparent overlay on A-cam", "full-screen opaque graphic", "applies these caption defaults", "Link fonts and images"]) expect(prompt).not.toContain(said);
});

it("tells a style_guide_edit run what a guide holds and what it has now, leaving field handling to the tools", () => {
  const prompt = buildSystemPrompt({
    project: { project, timeline: null },
    task: { instruction: "Set up my channel look", kind: "style_guide_edit", agent: "claude", context: { styleGuideId: "sg_brand" } },
    skills: [],
    editStyleGuide: {
      guide: {
        id: "sg_brand",
        name: "channel-brand",
        description: "",
        instructions: "",
        captionStyle: { fontFamily: "Inter", fontWeight: "semibold", color: "#FFFFFF" },
        isDefault: true,
        assets: [],
      },
      assets: [],
      hasPreview: false,
    },
  });
  expect(prompt).toContain("captions, lower thirds, callout boxes, and motion graphics");
  expect(prompt).toContain("a chapter title, a callout box, a lower third and a caption sample");
  expect(prompt).toContain("This style has no Graphics preview yet.");
  expect(prompt).toContain("Current caption style:");
  expect(prompt).toContain(`"fontWeight": "semibold"`);
  for (const said of ["loose inspiration", "missingFonts", "volumeDb` (e.g.", "give each item a short stable"]) expect(prompt).not.toContain(said);
});

it("classifies audio and video attachments, and leaves how to import them to the tools", () => {
  const prompt = buildSystemPrompt({
    project: { project, timeline: null },
    task,
    skills: [],
    capabilities: { files: true, images: true, audio: false, shell: true, web: false },
    attachments: [
      { id: "att_s", name: "whoosh.mp3", size: 42_000, mime: "audio/mpeg", path: "/lib/projects/p/attachments/att_s/whoosh.mp3" },
      { id: "att_v", name: "clip.mov", size: 2_500_000, path: "/lib/projects/p/attachments/att_v/clip.mov" },
    ],
  });
  expect(prompt).toContain(`- File the editor attached: "whoosh.mp3" (audio file, 41 KB), attachment att_s, at /lib/projects/p/attachments/att_s/whoosh.mp3`);
  expect(prompt).toContain(`- File the editor attached: "clip.mov" (video file, 2.4 MB), attachment att_v, at /lib/projects/p/attachments/att_v/clip.mov`);
  expect(prompt).not.toContain("asset_add");
});

it("names project media assets the editor dragged into the message with their mediaId and details", () => {
  const withMedia = {
    ...project,
    media: [
      { id: "med_clip", kind: "video" as const, name: "broll-office.mov", path: "media/broll-office.mov", hash: "abc", duration: 14.2 },
      { id: "med_logo", kind: "image" as const, name: "brand-logo.png", path: "media/brand-logo.png", hash: "def", width: 1024, height: 512 },
    ],
  };
  const prompt = buildSystemPrompt({
    project: { project: withMedia, timeline: null },
    task: { ...task, context: { mediaIds: ["med_clip", "med_logo"] } },
    skills: [],
  });
  expect(prompt).toContain(`- Project media referenced by the editor: "broll-office.mov" (video, 14.2 s), mediaId med_clip`);
  expect(prompt).toContain(`- Project media referenced by the editor: "brand-logo.png" (image, 1024×512), mediaId med_logo`);
});

it("leaves how graphics look to the skills and style, in every prompt Scarlet writes", () => {
  // Taste is the editor's, in a skill or style they can change (docs/AI-AGENTS.md rule 3): none of Scarlet's own
  // prompts says how a graphic should look. Each phrase below was once repeated across them (2026-12-05 to 12-06).
  const looks = /brand bar|edge.?fade|drop shadow|1px|backing (card|surface)|↑|text-and-arrow|flat (unstyled )?dark|low-craft|plain text-only|high-resolution, easy-to-read|full presence/i;
  const prompts = [
    buildSystemPrompt({ project: { project, timeline: null }, task, skills: [] }),
    buildSystemPrompt({ project: "", skills: [], watchCheck: { version: "v1", from: 0, to: 29, question: "How does this opening play?" } }),
    buildSystemPrompt({ project: "", skills: [], handOff: { name: "Motion graphics", request: "Add visuals" } }),
  ];
  for (const prompt of prompts) expect(prompt).not.toMatch(looks);
  expect(prompts[0]).toContain("The editor’s skills and style decide what goes on the graphic, how it looks and how long it stays.");
});
