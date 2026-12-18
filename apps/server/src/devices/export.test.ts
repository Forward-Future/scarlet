import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { downloadHostExport, saveOnDevice } from "./export.js";

// Not every drive has hard links, and each system limits names in its own way. A test can answer as another drive would.
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link) };
});

const peer = randomUUID();
const videos = process.platform === "darwin" ? "Movies" : "Videos";
let root: string, folder: string, workspace: ScarletApp, project: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-host-export-"));
  folder = join(root, videos, "Scarlet Exports");
  workspace = createApp({ dataDir: join(root, "library"), env: { SCARLET_EXPORTS_DIR: join(root, videos) }, log: () => {} });
  project = workspace.ctx.repos.projects.insert(createProject("Interview")).id;
});
afterEach(async () => {
  vi.mocked(link).mockReset();
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

/** A finished export another computer asked this one to keep. */
function finished(name: string, video = "the finished video") {
  const { ctx } = workspace;
  const renderId = `rnd_${randomUUID()}`, owner = randomUUID();
  ctx.paths.ensureProject(project);
  writeFileSync(join(ctx.paths.renders(project), `${renderId}.mp4`), video);
  ctx.repos.renders.put({
    id: renderId, projectId: project, version: "v1", kind: "full", quality: "delivery", key: renderId, range: null, state: "done", progress: 1,
    path: `${renderId}.mp4`, export: { owner, name, ticket: 0, onHost: true, deviceId: peer }, createdAt: new Date().toISOString(),
  });
  return { renderId, owner };
}
type Finished = ReturnType<typeof finished>;
const save = (request: Finished) => saveOnDevice(workspace.ctx, peer, request);
const getFile = async ({ owner }: Finished) => (await downloadHostExport(workspace.ctx, peer, owner, new Request("http://localhost/"))).text();

/** Change one part of the identity kept with a saved video: device, file number, size, modified and changed times. */
function restamp(part: number, value: (saved: bigint) => bigint) {
  const { db } = workspace.ctx;
  const { stamp } = db.prepare("SELECT stamp FROM linked_saved_exports").get() as { stamp: string };
  db.prepare("UPDATE linked_saved_exports SET stamp = ?").run(stamp.split(":").map((saved, i) => i === part ? value(BigInt(saved)) : saved).join(":"));
}

it.each([
  // A new permission moves only the change time, as opening the video from the Finder or tagging it does.
  ["it was opened or tagged", (path: string) => chmodSync(path, 0o600)],
  // A drive gets another number when it is connected again.
  ["its drive was connected again", () => restamp(0, device => device + 4n)],
])("still offers a saved video once %s", async (_what, happens) => {
  const request = finished("Final Cut.mp4");
  const { path } = await save(request);
  happens(path);
  expect(await getFile(request)).toBe("the finished video");
  expect(await save(request)).toEqual({ path, downloadId: request.owner });
});

it.each([["file number", 1], ["size", 2], ["modified time", 3]])("refuses a file with another %s than the video it saved", async (_what, part) => {
  const request = finished("Final Cut.mp4");
  await save(request);
  restamp(part, saved => saved + 1n);
  await expect(getFile(request)).rejects.toMatchObject({ status: 404 });
  await expect(save(request)).rejects.toMatchObject({ status: 404 });
});

it("shortens a long Japanese name to what a Linux drive can hold", async () => {
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  // Linux allows 255 bytes a name and each of these letters takes three. A Mac allows more, so answer as Linux does.
  vi.mocked(link).mockImplementation(async (from, to) => {
    if (Buffer.byteLength(basename(String(to))) > 255) throw Object.assign(new Error("name too long"), { code: "ENAMETOOLONG" });
    await fs.link(from, to);
  });
  const title = "夏祭りの夜に".repeat(26);
  const first = await save(finished(title + ".mp4")), second = await save(finished(title + ".mp4", "another take"));
  expect(basename(first.path)).toBe(title.slice(0, 81) + ".mp4");
  expect(basename(second.path)).toBe(title.slice(0, 81) + " (2).mp4");
  expect([first, second].map(({ path }) => readFileSync(path, "utf8"))).toEqual(["the finished video", "another take"]);
});

it("saves a video named as one of Windows' devices under a name Windows can open, and leaves it alone elsewhere", async () => {
  const { platform } = process;
  const named = async (name: string) => basename((await save(finished(name))).path);
  if (platform !== "win32") expect(await named("CON.mp4")).toBe("CON.mp4");
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    expect([await named("CON.mp4"), await named("CON.mp4"), await named("Aux.final.mp4"), await named("Contact.mp4")])
      .toEqual(["CON_.mp4", "CON_ (2).mp4", "Aux_.final.mp4", "Contact.mp4"]);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
});

it.each(["ENOTSUP", "EPERM", "EISDIR"])("saves on a drive without hard links, which answers %s", async code => {
  vi.mocked(link).mockImplementation(async () => { throw Object.assign(new Error("no hard links on this drive"), { code }); });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "Final Cut.mp4"), "the editor's own file");
  // Two that finish together each keep their own video, and neither replaces the file that has the name.
  const requests = ["the finished video", "another take"].map(video => ({ video, ...finished("Final Cut.mp4", video) }));
  const saved = await Promise.all(requests.map(save));
  expect(saved.map(({ path }) => basename(path)).sort()).toEqual(["Final Cut (2).mp4", "Final Cut (3).mp4"]);
  expect(readdirSync(folder).sort()).toEqual(["Final Cut (2).mp4", "Final Cut (3).mp4", "Final Cut.mp4"]);
  expect(readFileSync(join(folder, "Final Cut.mp4"), "utf8")).toBe("the editor's own file");
  for (const [i, request] of requests.entries()) {
    expect(readFileSync(saved[i]!.path, "utf8")).toBe(request.video);
    expect(await getFile(request)).toBe(request.video);
    expect(await save(request)).toEqual(saved[i]);
  }
});

it("saves in the system's own Videos folder and keeps offering what it saved before it knew that folder", async () => {
  const home = join(root, "home"), system = join(home, "Vidéos");
  workspace.ctx.options.env = { HOME: home };
  const earlier = finished("Final Cut.mp4", "the earlier video");
  const before = await save(earlier);
  expect(before.path).toBe(join(home, videos, "Scarlet Exports", "Final Cut.mp4"));
  // The desktop app passes on where the system keeps Videos, such as in Vidéos on a French Linux computer.
  workspace.ctx.options.env = { HOME: home, [`SCARLET_FOLDER_${videos.toUpperCase()}`]: system };
  const later = finished("Final Cut.mp4");
  expect((await save(later)).path).toBe(join(system, "Scarlet Exports", "Final Cut.mp4"));
  expect(await getFile(later)).toBe("the finished video");
  expect(await getFile(earlier)).toBe("the earlier video");
  expect(await save(earlier)).toEqual(before);
});

it("saves in the home folder while the system's own Videos folder is out of reach", async () => {
  const home = join(root, "home"), missing = join(root, "drive");
  // As a drive that isn't connected: nothing can be made there.
  writeFileSync(missing, "");
  workspace.ctx.options.env = { HOME: home, [`SCARLET_FOLDER_${videos.toUpperCase()}`]: join(missing, "Videos") };
  const request = finished("Final Cut.mp4");
  expect((await save(request)).path).toBe(join(home, videos, "Scarlet Exports", "Final Cut.mp4"));
  expect(await getFile(request)).toBe("the finished video");
});
