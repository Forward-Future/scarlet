// A disposable library for the native navigation comparison. Never opens an existing database.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProject } from "@scarlet/timeline";
import { createApp } from "../dist/app.js";
import { createSampleProject } from "../dist/services/sampleProject.js";
import { localUser } from "../dist/auth.js";
import { createLearnSession } from "../dist/services/learn.js";
import { createStyleGuide } from "../dist/services/styleGuides.js";

const surfaces = process.argv.includes("--surfaces");
const root = await mkdtemp(join(tmpdir(), "scarlet-navigation-"));
const sampleDir = fileURLToPath(new URL("../../../samples/first-project/", import.meta.url));
const { ctx } = createApp({ dataDir: join(root, "data"), sampleDir, env: {}, log() {} });
try {
  if (surfaces) {
    ctx.repos.settings.update({ alphaFeatures: { learnFromVideos: true } });
    const user = localUser(ctx);
    createLearnSession(ctx, user, { name: "Interview" });
    createStyleGuide(ctx, user, { name: "interview", description: "Interview with supporting graphics" });
  }
  const others = surfaces ? 31 : 96;
  for (let i = 0; i < others; i++) ctx.repos.projects.insert(createProject("Episode " + i));
  const project = await createSampleProject(ctx);
  await writeFile(join(root, "project"), project.id);
  console.log(root);
} finally {
  await ctx.close();
}
