import { expect, it } from "vitest";
import type { ScarletClient, Task } from "@scarlet/shared";
import { emptyTimeline } from "@scarlet/timeline";
import { DialogueEvidence } from "./dialogue-decisions.js";
import { createMediaSession } from "./media-session.js";
import { createSessionErrorHelpers } from "./media-state.js";

/** The video has moved on to v2, as a repair saved over the version these runs began on. */
function sessionOf(kind: Task["kind"]) {
  const project = { id: "prj", head: "v2", settings: { fps: 30 }, media: [] };
  const client = {
    projectInfo: async () => ({ project }), projectHeader: async () => ({ project }),
    timeline: async (_: string, version: string) => ({ timeline: { ...emptyTimeline("prj"), version: version === "head" ? "v2" : version } }),
  } as unknown as ScarletClient;
  return createMediaSession({ client, projectId: "prj", task: { kind, context: { version: "v1" } } as Task, evidence: new DialogueEvidence(),
    errors: createSessionErrorHelpers(), postEvent: async () => ({ posted: true }) });
}
const reads = async (session: ReturnType<typeof sessionOf>) => [(await session.getProject()).project.head, (await session.getHeader()).project.head,
  (await session.peekTimeline("head")).version, (await session.getTimeline()).version, (await session.getTimeline("head")).version, (await session.getTimeline("v3")).version];

it.each(["watch_review_check", "instruction_check"] as const)("keeps a %s on the version it was given while a repair saves over it", async kind => {
  expect(await reads(sessionOf(kind))).toEqual(["v1", "v1", "v1", "v1", "v1", "v3"]);
});

it("reads the video as it is now for any other run", async () => {
  expect(await reads(sessionOf("edit"))).toEqual(["v2", "v2", "v2", "v2", "v2", "v3"]);
});
