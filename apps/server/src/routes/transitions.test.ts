import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransitionPack } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";

describe("transition packs API", () => {
  let fixtureDir: string;
  let dataDir: string;
  let scarlet: ScarletApp;
  let token: string;
  let sampleMp4: string;
  let sampleMatte: string;

  beforeAll(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), "scarlet-tx-api-"));
    dataDir = join(fixtureDir, "library");
    sampleMp4 = join(fixtureDir, "35mm-film_burn.mp4");
    sampleMatte = join(fixtureDir, "ink_wipe_matte.mp4");
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=#ff9933:s=160x90:r=30:d=0.6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", sampleMp4,
    ]);
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=white:s=160x90:r=30:d=0.6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", sampleMatte,
    ]);
    scarlet = createApp({ dataDir, env: {}, log: () => {} });
    const user = localUser(scarlet.ctx);
    token = accessToken(scarlet.ctx, user);
  });

  afterAll(async () => {
    await scarlet?.ctx.close();
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("imports, lists, streams, and deletes custom transition packs globally", async () => {
    const empty = await scarlet.app.request("/api/transitions", { headers: { Authorization: `Bearer ${token}` } });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ packs: [] });

    // Import via JSON file path (desktop import flow) -> detects screen mode + friendly name.
    const pathImport = await scarlet.app.request("/api/transitions/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: sampleMp4 }),
    });
    expect(pathImport.status).toBe(201);
    const { pack: burnPack } = (await pathImport.json()) as { pack: TransitionPack };
    expect(burnPack.name).toBe("35mm film burn");
    expect(burnPack.mode).toBe("screen");
    expect(burnPack.duration).toBeGreaterThan(0.4);

    // Import via multipart upload -> filename with "matte" detects luma mode.
    const form = new FormData();
    form.append("file", new File([readFileSync(sampleMatte)], "ink_wipe_matte.mp4", { type: "video/mp4" }));
    const uploadImport = await scarlet.app.request("/api/transitions/import", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    expect(uploadImport.status).toBe(201);
    const { pack: mattePack } = (await uploadImport.json()) as { pack: TransitionPack };
    expect(mattePack.name).toBe("Ink wipe matte");
    expect(mattePack.mode).toBe("luma");

    // List returns both packs newest-first.
    const listRes = await scarlet.app.request("/api/transitions", { headers: { Authorization: `Bearer ${token}` } });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { packs: TransitionPack[] };
    expect(listed.packs.map(p => p.id)).toEqual([mattePack.id, burnPack.id]);

    // Media endpoint streams video bytes cleanly.
    const mediaRes = await scarlet.app.request(`/api/transitions/${burnPack.id}/media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(mediaRes.status).toBe(200);
    expect((await mediaRes.arrayBuffer()).byteLength).toBeGreaterThan(200);

    // Delete removes both manifest entry and file on disk.
    const storedFile = join(scarlet.ctx.paths.transitions, burnPack.path);
    expect(existsSync(storedFile)).toBe(true);
    const delRes = await scarlet.app.request(`/api/transitions/${burnPack.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    expect(existsSync(storedFile)).toBe(false);

    const after = (await (await scarlet.app.request("/api/transitions", {
      headers: { Authorization: `Bearer ${token}` },
    })).json()) as { packs: TransitionPack[] };
    expect(after.packs.map(p => p.id)).toEqual([mattePack.id]);
  });
});
