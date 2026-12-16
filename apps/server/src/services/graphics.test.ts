import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { renderGraphic } from "@scarlet/render";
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

it("draws the next graphic in line after one whose page never answers", async () => {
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

it("leaves a page alone when a link's escapes don't decode and name no file", async () => {
  const folder = join(directory, "page");
  mkdirSync(folder);
  const html = `<img src="/nowhere/100%zz.png"><a href="https://example.com/a b">x</a>`;
  expect(await adoptLinkedFiles(html, folder, [workspace.ctx.paths.project(project.id)])).toBe(html);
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
