import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { expect, it } from "vitest";
import { createApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { findAttachment } from "../services/graphics.js";

it("keeps documents in the selected folder without changing originals or breaking existing messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-reference-"));
  const { app, ctx } = createApp({ dataDir: join(dir, "library"), env: {}, log() {} });
  try {
    const id = ctx.repos.projects.insert(createProject("Weekly interview")).id;
    const call = (route: string, body?: unknown, token = editorToken(ctx)) => app.request("/api/projects/" + id + route, {
      method: body ? "POST" : "DELETE", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    });
    const path = join(dir, "Interview.MD");
    writeFileSync(path, "Questions");
    const choice = { path, referenceFolder: "Interview/Scripts" };
    expect((await call("/attachments", choice, accessToken(ctx))).status).toBe(403);
    expect((await call("/attachments", { path, referenceFolder: ".." })).status).toBe(400);
    expect((await call("/attachments", { ...choice, path: path + ".exe" })).status).toBe(400);
    const response = await call("/attachments", choice);
    expect(response.status).toBe(201);
    const reference = ctx.repos.projects.get(id)?.referenceFiles?.[0];
    expect(reference).toMatchObject({ name: "Interview.MD", folder: "Interview/Scripts", size: 9 });
    const route = "/references/" + reference!.id;
    expect((await call(route, undefined, accessToken(ctx))).status).toBe(403);
    expect((await call(route)).status).toBe(200);
    expect(ctx.repos.projects.get(id)?.referenceFiles).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("Questions");
    const saved = await findAttachment(ctx, id, reference!.id);
    expect(readFileSync(saved!.path, "utf8")).toBe("Questions");
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
