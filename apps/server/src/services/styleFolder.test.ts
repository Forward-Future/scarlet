/** A style names its own files by path. What carries it to another library leaves that path behind, and names the files where they land. */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serializeStyleGuideDefinition, type StyleGuideRecord, type User } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { textEntry, writeZip, type ZipEntry } from "../zip.js";
import { importKit, inspectKit, makeKit } from "./kits.js";
import { localText, portableText } from "./styleFolder.js";
import { createStyleGuide, exportStyleGuideDefinition, importStyleGuideDefinition, saveStyleGuideAsset, styleGuideAssetPaths, updateStyleGuide } from "./styleGuides.js";

const user = { id: "usr_1", name: "Editor" } as User;
const LOGO = "Acme Logo.png", FONT = "Acme Display.woff2";
const PRESS = "https://acme.example/style-guides/sg_press/assets/logo.png";

let dir: string;
const open: ScarletApp[] = [];
/** A library on another computer. Its folder has a space, as a Mac's does, so a link can write the same path as %20. An apostrophe in it would end a link in single quotes. */
function library(account: string): ScarletApp {
  const app = createApp({ dataDir: join(dir, "Users", account, "Scarlet"), skillsSeedDir: join(dir, "none"), env: {}, log: () => {} });
  open.push(app);
  return app;
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scarlet-style-folder-")); });
afterEach(async () => {
  for (const app of open.splice(0)) await app.ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A page that links a file in each way one can. */
function linking(file: string) {
  const link = encodeURI(file.replaceAll("\\", "/")), url = pathToFileURL(file).href;
  return [`<img src="${file}">`, `<img src='${link}'>`, `<img src=${link}>`, `<img src="${url}">`,
    `<style>a { background: url(${link}) } b { background: url(${url}) }</style>`].join("\n");
}
/** The files such a page links. */
const linked = (page: string) => [...page.matchAll(/(?:src=|url\()(?:"([^"]*)"|'([^']*)'|([^\s"')>]+))/g)].map(match => {
  const link = match[1] ?? match[2] ?? match[3]!;
  return resolve(link.startsWith("file:") ? fileURLToPath(link) : decodeURI(link));
});
const own = ({ ctx }: ScarletApp, style: StyleGuideRecord, name: string) => styleGuideAssetPaths(ctx, style).find(a => a.name === name)!.path;
const page = ({ ctx }: ScarletApp, style: StyleGuideRecord) => join(ctx.paths.styleGuidePreview(style.id), "index.html");

/** A style whose rules, captions, graphics and preview name its logo and font by path, as `where` has them. */
async function branded(app: ScarletApp, where = (file: string) => file): Promise<StyleGuideRecord> {
  const { ctx } = app, { id } = createStyleGuide(ctx, null, { name: "acme" });
  for (const name of [LOGO, FONT]) await saveStyleGuideAsset(ctx, id, name, (async function* () { yield Buffer.from(name); })());
  const style = ctx.repos.styleGuides.get(id)!, logo = where(own(app, style, LOGO));
  mkdirSync(ctx.paths.styleGuidePreview(id), { recursive: true });
  writeFileSync(join(ctx.paths.styleGuidePreview(id), "preview.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  writeFileSync(page(app, style), linking(logo));
  return updateStyleGuide(ctx, null, style, {
    instructions: `See ${PRESS}\nOpen on ${logo}\nThe files are in “${encodeURI(ctx.paths.styleGuidesLibrary.replaceAll("\\", "/"))}”`, captionStyle: { fontFamily: where(own(app, style, FONT)) },
    graphics: [{ id: "gfx_card", name: "Card", kind: "graphic", html: linking(logo), editableText: false, usageRule: "" }],
    preview: { updatedAt: "2026-12-14T10:00:00.000Z", width: 1280, height: 720 },
  });
}
/** Every path in the style is to a file of its own, in this library. */
function expectOwn(app: ScarletApp, style: StyleGuideRecord) {
  const logo = own(app, style, LOGO), font = own(app, style, FONT);
  expect([logo, font].map(file => existsSync(file))).toEqual([true, true]);
  for (const html of [style.graphics[0]!.html!, readFileSync(page(app, style), "utf8")]) expect(linked(html)).toEqual(Array(6).fill(logo));
  expect(resolve(style.captionStyle!.fontFamily!)).toBe(font);
  const [press, rule] = style.instructions.split("\n");
  expect([press, resolve(rule!.replace("Open on ", ""))]).toEqual([`See ${PRESS}`, logo]);
}

/** What is sent, everything it says, and how another library opens it. */
interface Sent { text: string; open(to: ScarletApp, onto?: string): Promise<StyleGuideRecord> }
const said = (entry: ZipEntry) => entry.packed ? inflateRawSync(entry.packed).toString() : "";
const kit = (entries: ZipEntry[]): Sent => ({
  text: entries.map(said).join("\n"),
  async open({ ctx }) {
    const path = join(dir, `${Math.random()}.scarlet-kit`);
    writeFileSync(path, Buffer.concat(await Readable.from(writeZip(entries)).toArray()));
    await importKit(ctx, user, { path, digest: (await inspectKit(ctx, path)).digest, choices: {}, preferences: {} }, ctx.shutdown);
    // Opened again, it has nothing new.
    expect((await inspectKit(ctx, path)).items.map(item => item.status)).toEqual(["same"]);
    return ctx.repos.styleGuides.select("name = 'acme'", [])[0]!;
  },
});
const file = (definition: Record<string, unknown>): Sent => ({
  text: JSON.stringify(definition),
  async open({ ctx }, styleGuideId) {
    const result = await importStyleGuideDefinition(ctx, user, JSON.stringify(definition), "acme.style.json", { styleGuideId });
    if (!result.imported) throw new Error("It wasn’t read as a style.");
    return result.styleGuide;
  },
});
const inKit = async ({ ctx }: ScarletApp, style: StyleGuideRecord) => makeKit(ctx, { name: "Acme", items: [style.id], preferences: [] });
const inFile = async ({ ctx }: ScarletApp, style: StyleGuideRecord) => exportStyleGuideDefinition(ctx, style.id);

const ways = {
  "a kit": {
    send: async (app: ScarletApp, style: StyleGuideRecord) => kit(await inKit(app, style)),
    // It took out only the folder as it is, and put this one in the same way.
    async earlier(app: ScarletApp, style: StyleGuideRecord) {
      const [list, ...files] = await inKit(app, style), manifest = JSON.parse(said(list!));
      const { instructions, captionStyle, graphics } = JSON.parse(JSON.stringify(style).replaceAll(JSON.stringify(app.ctx.paths.styleGuidesLibrary).slice(1, -1), "{scarlet-styles}"));
      Object.assign(manifest.styles[0], { instructions, captionStyle, graphics });
      return kit([textEntry("kit.json", JSON.stringify(manifest)), ...files]);
    },
  },
  "a style file": {
    send: async (app: ScarletApp, style: StyleGuideRecord) => file(await inFile(app, style)),
    async earlier(app: ScarletApp, style: StyleGuideRecord) {
      const exported = await inFile(app, style);
      return file({ ...exported, ...serializeStyleGuideDefinition(style), preview: { ...exported.preview as object, html: readFileSync(page(app, style), "utf8") } });
    },
  },
};

describe.each(Object.entries(ways))("a style sent in %s", (_, way) => {
  it("leaves the maker's folders behind, and names the files that came with it where they are now", async () => {
    const maker = library("maker b"), there = library("someone's mac");
    const sent = await way.send(maker, await branded(maker));
    expect(sent.text).not.toMatch(/maker(?: |%20)b/);
    expectOwn(there, await sent.open(there));
  });

  it("leaves behind the folders it still names on the computer it came from", async () => {
    const maker = library("maker b"), there = library("someone else");
    const studio = (file: string) => file.endsWith(FONT)
      ? file.replace(maker.ctx.paths.styleGuidesLibrary, "C:/Users/studio mac/Scarlet/style-guides").replaceAll("/", "\\")
      : file.replace(maker.ctx.paths.styleGuidesLibrary, "/Users/studio mac/Library/Application Support/Scarlet/style-guides").replaceAll("\\", "/");
    const sent = await way.send(maker, await branded(maker, studio));
    expect(sent.text).not.toMatch(/(?:maker|studio)(?: |%20)(?:b|mac)/);
    expectOwn(there, await sent.open(there));
  });

  it("opens as well when an earlier version sent it, with the maker's folders in it", async () => {
    const maker = library("maker b"), there = library("someone else");
    const sent = await way.earlier(maker, await branded(maker));
    expect(sent.text).toMatch(/maker%20b/);
    expectOwn(there, await sent.open(there));
  });
});

it("writes a folder on Windows as each kind of link needs it, and takes it out again", () => {
  const sent = `<img src="{scarlet-styles}/sg_1/a.png"> <img src={scarlet-styles}/sg_1/a.png> url(file://{scarlet-styles}/sg_1/a.png)`;
  const drive = String.raw`D:\My Files\style-guides`, server = String.raw`\\nas\My Files\style-guides`;
  const here = localText(drive)(sent);
  expect(here).toBe(`<img src="${drive}/sg_1/a.png"> <img src=D:/My%20Files/style-guides/sg_1/a.png> url(file:///D:/My%20Files/style-guides/sg_1/a.png)`);
  expect(portableText(drive)(here)).toBe(sent);
  // Without quotes too, //nas would be an address on the web.
  expect(localText(server)(sent)).toBe(`<img src="${server}/sg_1/a.png"> <img src=file://nas/My%20Files/style-guides/sg_1/a.png> url(file://nas/My%20Files/style-guides/sg_1/a.png)`);
});

it("escapes a quote in the folder's name where it would end a link, and nowhere else", () => {
  const sent = `url('{scarlet-styles}/sg_1/a.png') <img src="{scarlet-styles}/sg_1/a.png"> The logo is '{scarlet-styles}/sg_1/a.png'.`;
  const text = (single: string, double: string, rule: string) => `url('${single}/sg_1/a.png') <img src="${double}/sg_1/a.png"> The logo is '${rule}/sg_1/a.png'.`;
  const user = String.raw`C:\Users\O'Brien\style-guides`, drive = `/Volumes/13" Mac/style-guides`;
  expect(localText(user)(sent)).toBe(text(user.replace("'", "%27"), user, user));
  expect(localText(drive)(sent)).toBe(text(drive, drive.replace('"', "%22"), drive));
  for (const folder of [user, drive]) expect(portableText(folder)(localText(folder)(sent))).toBe(sent);
});

it("takes out a style's path, and no word or web address beside it", () => {
  const text = (folder: string) => `Run /cuts and/or show “${folder}/sg_1/a.png” or ${folder}/sg_1/b.png. Press is at /press, //acme.example/style-guides/sg_press/a.png and ${PRESS}`;
  for (const folder of ["/Users/studio mac/Scarlet/style-guides", "/Users/studio%20mac/Scarlet/style-guides", "~/Library/Application Support/Scarlet/style-guides", String.raw`C:\Users\studio mac\Scarlet\style-guides`,
    // This one ends in the whole path of a library that a server keeps in /data.
    "/Users/studio mac/Scarlet/data/style-guides"]) {
    expect(portableText("/data/style-guides")(text(folder))).toBe(text("{scarlet-styles}"));
  }
});

it("takes out this library's own folder in any spelling, also with no style after it", () => {
  const text = (folder: string) => `The files are in “${folder}/”, the logo is “${folder}/sg_1/a.png”.`;
  for (const folder of ["/Users/maker b/Scarlet/style-guides", String.raw`C:\Users\maker b\Scarlet\style-guides`]) {
    const slashes = folder.replaceAll("\\", "/");
    for (const spelling of [folder, slashes, encodeURI(slashes)]) expect(portableText(folder)(text(spelling))).toBe(text("{scarlet-styles}"));
  }
});

it("leaves a backslash that escapes a character of a file's name", () => {
  const folder = "/Users/maker b/Scarlet/style-guides";
  const text = (folder: string) => String.raw`Logo: ${folder}/sg_1/assets/sga_1/Acme\_Logo.png and url("${folder}/sg_1/assets/sga_1/Acme\20 Logo.png")`;
  expect(portableText(folder)(text(folder))).toBe(text("{scarlet-styles}"));
});

it("names a style file's copies when it is opened beside the style it was made from, and the files already there when opened onto a style", async () => {
  const maker = library("maker b"), there = library("someone else");
  const made = await branded(maker), sent = file(await inFile(maker, made));
  const beside = await sent.open(maker);
  expect(beside.id).not.toBe(made.id);
  expectOwn(maker, beside);
  const again = await sent.open(maker, made.id);
  expect(again.assets).toEqual(made.assets);
  expectOwn(maker, again);

  const mine = createStyleGuide(there.ctx, user, { name: "mine" });
  expectOwn(there, await sent.open(there, mine.id));
  // One that came in a kit has the same files under a style of its own.
  const came = there.ctx.repos.styleGuides.put({ ...made, id: "sg_came", name: "came", instructions: "", graphics: [], captionStyle: undefined, preview: undefined });
  cpSync(maker.ctx.paths.styleGuideAssets(made.id), there.ctx.paths.styleGuideAssets(came.id), { recursive: true });
  const updated = await sent.open(there, came.id);
  expect(updated.assets).toEqual(made.assets);
  expectOwn(there, updated);
});
