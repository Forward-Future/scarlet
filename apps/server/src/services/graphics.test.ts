import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hasChrome, renderGraphic } from "@scarlet/render";
import { createProject, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { adoptLinkedFiles, attachmentName, GraphicLane, graphicRoom, saveStyleGuide, swapInFolder } from "./graphics.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-graphics-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  project = workspace.ctx.repos.projects.insert(createProject("Graphics"));
  workspace.ctx.paths.ensureProject(project.id);
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

function linked(folder: string) {
  return existsSync(join(folder, "linked")) ? readdirSync(join(folder, "linked")) : [];
}

it("gives the next graphic its turn when a queued draw is cancelled as its turn arrives", async () => {
  const lane = new GraphicLane();
  const held = Promise.withResolvers<void>();
  const stopped = new AbortController();
  const signal = new AbortController().signal;
  const ran: string[] = [];
  const first = lane.run(signal, () => held.promise);
  const second = lane.run(stopped.signal, async () => { ran.push("cancelled"); });
  const third = lane.run(signal, async () => { ran.push("next"); });
  held.resolve();
  queueMicrotask(() => stopped.abort());
  await first;
  await expect(second).rejects.toMatchObject({ name: "AbortError" });
  expect(ran).toEqual(["next"]);
  await third;
});

it.skipIf(!hasChrome())("draws the next graphic in line after one whose page never answers", async () => {
  const lane = new GraphicLane();
  const signal = new AbortController().signal;
  const draw = async (name: string, script: string) => {
    const htmlFile = join(directory, `${name}.html`);
    writeFileSync(htmlFile, `<!doctype html><body style="margin:0"><div id="box" style="position:absolute;width:20px;height:20px;background:#0f0"></div><script>${script}</script>`);
    return lane.run(signal, () => renderGraphic({ htmlFile, width: 100, height: 60, fps: 4, duration: 1, output: join(directory, `${name}.mov`), answerMs: 1500, signal }));
  };
  const stuck = draw("stuck", "const ready = new Promise(() => {}); window.scarletSeek = () => ready;");
  const next = draw("next", "window.scarletSeek = t => { document.getElementById('box').style.left = t * 40 + 'px'; };");
  await expect(stuck).rejects.toThrow(/stopped answering at 0 s/);
  await expect(next).resolves.toMatchObject({ frames: 4 });
}, 30_000);

it("gives a graphic the memory that is spare and the cores the editor isn't using, up to a render limit they chose", () => {
  const GB = 1024 ** 3, host = { cores: 28, memory: 96 * GB, available: 40 * GB, editorActive: false };
  expect(graphicRoom(workspace.ctx, host)).toEqual({ cores: 28, memory: 10 * GB });
  expect(graphicRoom(workspace.ctx, { ...host, editorActive: true }).cores).toBe(14);
  // Short of memory for everything else, a graphic counts on none.
  expect(graphicRoom(workspace.ctx, { ...host, available: 7 * GB }).memory).toBe(0);
  workspace.ctx.repos.settings.update({ render: { concurrency: 2, concurrencyChosen: true } });
  expect(graphicRoom(workspace.ctx, host).cores).toBe(12);
  expect(graphicRoom(workspace.ctx, { ...host, cores: 8 }).cores).toBe(8);
});

it("brings in a linked file whose name has a space, a percent sign or a %-escape, and links its copy", async () => {
  const root = workspace.ctx.paths.project(project.id);
  const files = join(root, "attachments", "att_1");
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, "My Logo.png"), "logo");
  writeFileSync(join(files, "100%.png"), "full");
  writeFileSync(join(files, "a b.png"), "spaced");
  const folder = join(directory, "page");
  mkdirSync(folder);
  const html = [
    `<img src="${join(files, "My Logo.png")}">`,
    `<img src='${join(files, "100%.png")}'>`,
    `<img src="${pathToFileURL(join(files, "a b.png")).href}">`,
    `<div style="background: url(${join(files, "a%20b.png")})"></div>`,
  ].join("\n");
  const out = await adoptLinkedFiles(html, folder, [root]);
  expect(linked(folder).map(n => n.slice(9)).sort()).toEqual(["100%.png", "My Logo.png", "a b.png"]);
  // Each link now names its copy, encoded as a URL, in the quotes it had.
  const links = [...out.matchAll(/(?:src=|url\()(["']?)([^"')]+)\1/g)].map(m => m[2]!);
  expect(links).toHaveLength(4);
  for (const link of links) {
    expect(link.startsWith("linked/")).toBe(true);
    expect(existsSync(join(folder, decodeURIComponent(link)))).toBe(true);
  }
  expect(readFileSync(join(folder, decodeURIComponent(links[1]!)), "utf8")).toBe("full");
  // The file URL and the %-escaped path name the same file, so both use one copy.
  expect(links[2]).toBe(links[3]);
  expect(readFileSync(join(folder, decodeURIComponent(links[3]!)), "utf8")).toBe("spaced");
});

it("brings in a linked file whose name the page writes with HTML escapes, in either quotes, and links its copy", async () => {
  const root = workspace.ctx.paths.project(project.id);
  const files = join(root, "attachments", "att_1");
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, "Matt's headshot (1).png"), "matt");
  writeFileSync(join(files, "Q&A card.png"), "card");
  const folder = join(directory, "page");
  mkdirSync(folder);
  const matt = join(files, "Matt's headshot (1).png"), card = join(files, "Q&A card.png");
  const html = [
    `<img src="${matt.replace("'", "&#39;")}">`,
    `<img src='${matt.replace("'", "&#x27;")}'>`,
    `<img src="${card.replace("&", "&amp;")}">`,
    // Written as it is, and in a style sheet, which has no HTML escapes.
    `<img src="${card}">`,
    `<style>.logo { background: url('${card}') }</style>`,
  ].join("\n");
  const copies = new Map<string, string>();
  const out = await adoptLinkedFiles(html, folder, [root], copies);
  expect(linked(folder).map(n => n.slice(9)).sort()).toEqual(["Matt's headshot (1).png", "Q&A card.png"]);
  const links = [...out.matchAll(/(?:src=|url\()(["'])(.*?)\1/g)].map(m => m[2]!);
  expect(links.map(link => readFileSync(join(folder, decodeURIComponent(link)), "utf8"))).toEqual(["matt", "matt", "card", "card", "card"]);
  // A slot's value names the file as it is, not as the page writes it.
  expect(copies.get(matt)).toBe(links[0]);
  expect(copies.get(card)).toBe(links[2]);
});

it("leaves a page alone when a link's escapes don't decode and name no file", async () => {
  const folder = join(directory, "page");
  mkdirSync(folder);
  const html = `<img src="/nowhere/100%zz.png"><a href="https://example.com/a b">x</a>`;
  expect(await adoptLinkedFiles(html, folder, [workspace.ctx.paths.project(project.id)])).toBe(html);
});

/** A file of a style in this library, and a page's folder beside it. */
function styleFile(name: string) {
  const library = workspace.ctx.paths.styleGuidesLibrary;
  const file = join(library, "sg_1", "assets", "sga_1", name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, name);
  const folder = join(directory, "page");
  mkdirSync(folder);
  return { library, folder };
}

it("brings in a style's own file that a page links where another computer keeps it, or where it was before the library moved", async () => {
  const { library, folder } = styleFile("brand logo.png");
  const mac = "/Users/studio/Library/Application Support/Scarlet/style-guides/sg_1/assets/sga_1/brand logo.png";
  const html = [
    `<img src="${mac}">`,
    `<img src=${encodeURI(mac)}>`,
    `<div style="background: url('file://${encodeURI(mac)}')"></div>`,
    String.raw`<img src='C:\Users\studio\AppData\Roaming\Scarlet\style-guides\sg_1\assets\sga_1\brand logo.png'>`,
    `<div style="background: url(file:///C:/Users/studio/AppData/Roaming/Scarlet/style-guides/sg_1/assets/sga_1/brand%20logo.png)"></div>`,
  ].join("\n");
  const out = await adoptLinkedFiles(html, folder, [workspace.ctx.paths.project(project.id), library]);
  expect(linked(folder)).toHaveLength(1);
  const copy = `linked/${encodeURIComponent(linked(folder)[0]!)}`;
  expect(out.split("\n")).toEqual([
    `<img src="${copy}">`, `<img src=${copy}>`, `<div style="background: url('${copy}')"></div>`, `<img src='${copy}'>`, `<div style="background: url(${copy})"></div>`,
  ]);
  expect(readFileSync(join(folder, decodeURIComponent(copy)), "utf8")).toBe("brand logo.png");
});

it("finds such a file when the page writes its name with HTML escapes", async () => {
  const { library, folder } = styleFile("Q&A logo.png");
  const there = "/Users/studio/Scarlet/style-guides/sg_1/assets/sga_1";
  const out = await adoptLinkedFiles(`<img src="${there}/Q&amp;A logo.png"><img src="${there}/Q&A logo.png">`, folder, [library]);
  const copy = `linked/${encodeURIComponent(linked(folder)[0]!)}`;
  expect(out).toBe(`<img src="${copy}"><img src="${copy}">`);
});

it("follows another library's path only to a file in this one's styles, never out of them or to the web", async () => {
  const { library, folder } = styleFile("logo.png");
  writeFileSync(join(directory, "secret.png"), "secret");
  const there = "/Users/studio/Scarlet/style-guides/sg_1";
  const html = [
    `<img src="${there}/../../secret.png">`,
    `<img src="${there}/assets/%2e%2e/%2e%2e/%2e%2e/secret.png">`,
    `<img src="${there}/assets/..%2f..%2f..%2fsecret.png">`,
    String.raw`<img src="C:\Scarlet\style-guides\sg_1\..\..\secret.png">`,
    `<img src="${there}/assets/sga_1/gone.png">`,
    `<img src="https://example.com/style-guides/sg_1/assets/sga_1/logo.png">`,
    `<img src="//example.com/style-guides/sg_1/assets/sga_1/logo.png">`,
  ].join("\n");
  expect(await adoptLinkedFiles(html, folder, [library])).toBe(html);
  expect(linked(folder)).toEqual([]);
});

it("puts a staged folder in place, and keeps the one there when the new one can't go in", async () => {
  const folder = join(directory, "guide");
  mkdirSync(folder);
  writeFileSync(join(folder, "old.txt"), "old");
  await expect(swapInFolder(join(directory, "missing-staging"), folder)).rejects.toThrow();
  expect(readFileSync(join(folder, "old.txt"), "utf8")).toBe("old");

  const staging = join(directory, "guide.next");
  mkdirSync(staging);
  writeFileSync(join(staging, "new.txt"), "new");
  await swapInFolder(staging, folder);
  expect(readdirSync(folder)).toEqual(["new.txt"]);
  expect(readdirSync(directory).filter(n => n.startsWith("guide"))).toEqual(["guide"]);
});

it("swaps folders, and puts the old one back, though a scanner on Windows holds a file in each for a moment", async () => {
  const folder = join(directory, "guide"), staging = join(directory, "guide.next");
  for (const [path, name] of [[folder, "old.txt"], [staging, "new.txt"]] as const) {
    mkdirSync(path);
    writeFileSync(join(path, name), name);
  }
  const rename = fs.rename.bind(fs), held = new Set<unknown>();
  const moves = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (held.has(from)) return rename(from, to);
    held.add(from);
    throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  try {
    await swapInFolder(staging, folder);
    expect(readdirSync(folder)).toEqual(["new.txt"]);
    held.clear();
    await expect(swapInFolder(join(directory, "missing-staging"), folder)).rejects.toThrow("ENOENT");
    expect(readdirSync(folder)).toEqual(["new.txt"]);
    expect(readdirSync(directory).filter(n => n.startsWith("guide"))).toEqual(["guide"]);
  } finally { moves.mockRestore(); syncBuiltinESMExports(); }
});

// Windows ignores a file mode of 0, and root reads through it, so neither can make the copy fail this way.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("leaves no staging folder and keeps the guide there when its file can't be copied", async () => {
  const { ctx } = workspace;
  const attachment = join(ctx.paths.attachments(project.id), "att_guide");
  mkdirSync(attachment, { recursive: true });
  writeFileSync(join(attachment, "guide.pdf"), "guide");
  await saveStyleGuide(ctx, project.id, { name: "House style", attachmentId: "att_guide" }, null);
  chmodSync(join(attachment, "guide.pdf"), 0o000);
  try {
    await expect(saveStyleGuide(ctx, project.id, { name: "New style", attachmentId: "att_guide" }, null)).rejects.toThrow();
  } finally {
    chmodSync(join(attachment, "guide.pdf"), 0o600);
  }
  const root = ctx.paths.project(project.id);
  expect(readdirSync(root).filter(n => n.startsWith("style-guide"))).toEqual(["style-guide"]);
  expect(readFileSync(join(ctx.paths.styleGuides(project.id), "guide.pdf"), "utf8")).toBe("guide");
});

it("keeps an attachment's name as given, minus what could leave its folder or hide it", () => {
  expect(attachmentName("C:\\Users\\me\\Brand: guide?.pdf")).toBe("Brand_ guide_.pdf");
  expect(attachmentName("../..//.hidden")).toBe("hidden");
  expect(attachmentName("tab\there.png")).toBe("tab_here.png");
});

it("runs two independent graphics and drains to one when capacity falls", async () => {
  let capacity = 2;
  const lane = new GraphicLane(() => capacity);
  const signal = new AbortController().signal;
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const started: number[] = [];
  const jobs = [0, 1, 2].map(i => lane.run(signal, async () => {
    started.push(i);
    await gates[i]?.promise;
  }));
  expect(started).toEqual([0, 1]);
  capacity = 1;
  gates[0]!.resolve();
  await jobs[0];
  expect(started).toEqual([0, 1]);
  gates[1]!.resolve();
  await Promise.all(jobs);
  expect(started).toEqual([0, 1, 2]);
});

it("gives an attachment a name every system can hold", () => {
  // Windows keeps some names for devices, whatever follows them, and drops a dot or a space at the end.
  expect(["AUX.wav", "con.txt", "Com1", "nul .tar.gz"].map(attachmentName)).toEqual(["AUX_.wav", "con_.txt", "Com1_", "nul_ .tar.gz"]);
  expect(["Auxiliary.wav", "com10.wav", "my aux.wav"].map(attachmentName)).toEqual(["Auxiliary.wav", "com10.wav", "my aux.wav"]);
  expect(attachmentName("Notes for the edit.")).toBe("Notes for the edit");
  // Also where a long name is cut.
  expect(attachmentName("a".repeat(199) + ". take 2")).toBe("a".repeat(199));
  expect(attachmentName("a".repeat(198) + " . take 2")).toBe("a".repeat(198));
});

it("keeps the ending of a long attachment name, which says what the file is", () => {
  expect(attachmentName("a".repeat(246) + ".pdf")).toBe("a".repeat(196) + ".pdf");
  expect(attachmentName("a".repeat(197) + ".srt")).toBe("a".repeat(196) + ".srt");
  expect(attachmentName("a".repeat(196) + ".srt")).toBe("a".repeat(196) + ".srt");
  expect(attachmentName("a".repeat(199) + ". take 2.wav")).toBe("a".repeat(196) + ".wav");
  expect(attachmentName("a".repeat(246) + ".pdf.")).toBe("a".repeat(196) + ".pdf");
  // A name of 200 Japanese letters is more than Linux takes.
  const japanese = attachmentName("字".repeat(196) + ".txt");
  expect(japanese).toMatch(/^字+\.txt$/);
  expect(Buffer.byteLength(japanese)).toBeLessThanOrEqual(255);
});
