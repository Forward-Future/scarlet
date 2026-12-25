import { describe, expect, it } from "vitest";
import { ScarletApiError, type ScarletClient, type Task } from "@scarlet/shared";
import { emptyTimeline } from "@scarlet/timeline";
import { DialogueEvidence } from "./dialogue-decisions.js";
import { createMediaSession, readWaveformEnvelope } from "./media-session.js";
import { createSessionErrorHelpers } from "./media-state.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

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

describe("readWaveformEnvelope", () => {
  it("fetches chunk 0 first to trigger a single prepare, bounds concurrency, and returns exact peaks", async () => {
    const count = 52_345; // 6 chunks: 5 x 10_000 + 2_345
    const source = Float64Array.from({ length: count }, (_, i) => ((i * 37) % 1000) / 1000);
    let prepared = false;
    let prepares = 0;
    let notFounds = 0;
    let active = 0;
    let maxActive = 0;
    const requested: Array<[number, number, number]> = [];
    const prepareGate = deferred();
    const restGates = new Map<number, ReturnType<typeof deferred>>();

    const client = {
      prepareMedia: async () => {
        prepares++;
        await prepareGate.promise;
        prepared = true;
        return { state: "ready" };
      },
    } as unknown as ScarletClient;
    const session = createMediaSession({ client, projectId: "prj", evidence: new DialogueEvidence(), errors: createSessionErrorHelpers(), postEvent: async () => ({ posted: true }) });

    const run = readWaveformEnvelope("m1", count, 50, session.readPrepared, async (from, to, points) => {
      requested.push([from, to, points]);
      if (!prepared) {
        notFounds++;
        throw new ScarletApiError(404, "not_found", "waveform missing");
      }
      active++;
      maxActive = Math.max(maxActive, active);
      const start = Math.round(from * 50);
      if (start > 0) {
        const gate = deferred();
        restGates.set(start, gate);
        await gate.promise;
      }
      active--;
      return { peaks: Array.from(source.subarray(start, start + points)) };
    }, "Retry.");

    // Wait until chunk 0 hits 404 and enters prepareMedia.
    while (prepares === 0) await new Promise(r => setTimeout(r, 1));
    expect(notFounds).toBe(1);
    expect(prepares).toBe(1);
    expect(requested).toEqual([[0, 200, 10_000]]);

    prepareGate.resolve();
    // Chunks 1..4 (at most 4 concurrent) should start; chunk 5 must wait for a slot.
    while (restGates.size < 4) await new Promise(r => setTimeout(r, 1));
    await new Promise(r => setTimeout(r, 5));
    expect(restGates.size).toBe(4);
    expect(maxActive).toBe(4);

    // Resolve chunks out of order to confirm assembly stays in ascending chunk order.
    restGates.get(40_000)!.resolve();
    while (!restGates.has(50_000)) await new Promise(r => setTimeout(r, 1));
    expect(maxActive).toBe(4);
    for (const start of [50_000, 30_000, 20_000, 10_000]) restGates.get(start)!.resolve();

    const result = await run;
    expect(result).toEqual(source);
    expect(notFounds).toBe(1);
    expect(prepares).toBe(1);
    expect(await readWaveformEnvelope("m1", 0, 50, session.readPrepared, async () => { throw new Error("unused"); }, "Retry.")).toEqual(new Float64Array());
  });

  it("rethrows failures in ascending chunk order regardless of settlement order", async () => {
    const client = {} as unknown as ScarletClient;
    const session = createMediaSession({ client, projectId: "prj", evidence: new DialogueEvidence(), errors: createSessionErrorHelpers(), postEvent: async () => ({ posted: true }) });
    const chunk1Gate = deferred<never>();
    const chunk3Failed = deferred();

    const run = readWaveformEnvelope("m1", 40_000, 50, session.readPrepared, async (from, _to, points) => {
      const start = Math.round(from * 50);
      if (start === 0) return { peaks: Array(points).fill(0.1) };
      if (start === 10_000) return chunk1Gate.promise;
      if (start === 30_000) {
        chunk3Failed.resolve();
        throw new Error("chunk 3 failed first");
      }
      return { peaks: Array(points - 5).fill(0.2) }; // chunk 2 is short
    }, "Retry hint.");

    await chunk3Failed.promise;
    chunk1Gate.reject(new Error("chunk 1 failed later"));
    await expect(run).rejects.toThrow("chunk 1 failed later");
  });
});

describe("peekTimeline", () => {
  it("dedupes concurrent named version reads, retries after error, and skips head and draft", async () => {
    const calls: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<{ timeline: ReturnType<typeof emptyTimeline> }>>>();
    const client = {
      timeline: async (_: string, version: string) => {
        calls.push(version);
        const gate = gates.get(`${version}#${calls.filter(v => v === version).length}`);
        if (gate) return gate.promise;
        return { timeline: { ...emptyTimeline("prj"), version: version === "head" ? "v9" : version === "alias" ? "v99" : version } };
      },
    } as unknown as ScarletClient;
    const session = createMediaSession({ client, projectId: "prj", evidence: new DialogueEvidence(), errors: createSessionErrorHelpers(), postEvent: async () => ({ posted: true }) });

    // 5 concurrent reads of the same named version coalesce into 1.
    const v1Gate = deferred<{ timeline: ReturnType<typeof emptyTimeline> }>();
    gates.set("v1#1", v1Gate);
    const batch = Promise.all(Array.from({ length: 5 }, () => session.peekTimeline("v1")));
    expect(calls).toEqual(["v1"]);
    v1Gate.resolve({ timeline: { ...emptyTimeline("prj"), version: "v1" } });
    expect((await batch).map(t => t.version)).toEqual(["v1", "v1", "v1", "v1", "v1"]);

    // Rejection removes the in-flight entry so the next call retries.
    const errGate = deferred<{ timeline: ReturnType<typeof emptyTimeline> }>();
    gates.set("v_err#1", errGate);
    const failing = session.peekTimeline("v_err");
    errGate.reject(new Error("boom"));
    await expect(failing).rejects.toThrow("boom");
    expect((await session.peekTimeline("v_err")).version).toBe("v_err");
    expect(calls.filter(v => v === "v_err")).toHaveLength(2);

    // Mismatched returned version is not cached.
    expect((await session.peekTimeline("alias")).version).toBe("v99");
    expect((await session.peekTimeline("alias")).version).toBe("v99");
    expect(calls.filter(v => v === "alias")).toHaveLength(2);

    // "head" and "draft" are neither coalesced nor cached.
    const h1 = deferred<{ timeline: ReturnType<typeof emptyTimeline> }>();
    const h2 = deferred<{ timeline: ReturnType<typeof emptyTimeline> }>();
    gates.set("head#1", h1);
    gates.set("head#2", h2);
    const heads = Promise.all([session.peekTimeline("head"), session.peekTimeline("head")]);
    expect(calls.filter(v => v === "head")).toHaveLength(2);
    h1.resolve({ timeline: { ...emptyTimeline("prj"), version: "v9" } });
    h2.resolve({ timeline: { ...emptyTimeline("prj"), version: "v10" } });
    expect((await heads).map(t => t.version)).toEqual(["v9", "v10"]);

    const d1 = deferred<{ timeline: ReturnType<typeof emptyTimeline> }>();
    const d2 = deferred<{ timeline: ReturnType<typeof emptyTimeline> }>();
    gates.set("draft#1", d1);
    gates.set("draft#2", d2);
    const drafts = Promise.all([session.peekTimeline("draft"), session.peekTimeline("draft")]);
    expect(calls.filter(v => v === "draft")).toHaveLength(2);
    d1.resolve({ timeline: { ...emptyTimeline("prj"), version: "draft" } });
    d2.resolve({ timeline: { ...emptyTimeline("prj"), version: "draft" } });
    await drafts;
    await session.peekTimeline("draft");
    expect(calls.filter(v => v === "draft")).toHaveLength(3);
  });

  it("evicts the least recently used named version once more than four are cached", async () => {
    const calls: string[] = [];
    const client = {
      timeline: async (_: string, version: string) => {
        calls.push(version);
        return { timeline: { ...emptyTimeline("prj"), version } };
      },
    } as unknown as ScarletClient;
    const session = createMediaSession({ client, projectId: "prj", evidence: new DialogueEvidence(), errors: createSessionErrorHelpers(), postEvent: async () => ({ posted: true }) });

    for (const v of ["v1", "v2", "v3", "v4"]) await session.peekTimeline(v);
    // Touch v1 so v2 becomes the least recently used entry.
    await session.peekTimeline("v1");
    expect(calls).toEqual(["v1", "v2", "v3", "v4"]);

    await session.peekTimeline("v5");
    await session.peekTimeline("v1");
    await session.peekTimeline("v3");
    await session.peekTimeline("v4");
    expect(calls).toEqual(["v1", "v2", "v3", "v4", "v5"]);

    await session.peekTimeline("v2");
    expect(calls).toEqual(["v1", "v2", "v3", "v4", "v5", "v2"]);
  });
});

describe("recordingEnd", () => {
  it("shares one in-flight getProject call, caches truthy durations without overwriting, skips missing durations, and retries after failure", async () => {
    let projectInfoCalls = 0;
    let currentMedia: Array<{ id: string; kind: string; duration?: number; audioTrack?: number }> = [
      { id: "m1", kind: "audio", duration: 10 },
      { id: "m2", kind: "audio", duration: 20 },
      { id: "m3", kind: "audio", duration: 30 },
      { id: "m4", kind: "audio", duration: 40 },
      { id: "m5", kind: "audio", duration: 50 },
      { id: "m_extra", kind: "audio", duration: 45 },
      { id: "m_ingesting", kind: "audio" },
      { id: "m_zero", kind: "audio", duration: 0 },
    ];
    let gate: ReturnType<typeof deferred<void>> | undefined = deferred();
    const evidence = new DialogueEvidence();
    evidence.scans.push({ mediaId: "m1", start: 0, end: 5, audioStream: 0, audioTrack: 1 });
    const waveformRanges: Array<{ mediaId: string; to: number }> = [];
    const client = {
      projectInfo: async () => {
        projectInfoCalls++;
        if (gate) await gate.promise;
        return { project: { id: "prj", head: "v1", settings: { fps: 30 }, media: currentMedia } };
      },
      waveform: async (mediaId: string, from: number, to: number, points: number) => {
        waveformRanges.push({ mediaId, to });
        return { mediaId, from, to, peaks: Array(points).fill(0.1), rms: Array(points).fill(0.05), speechActivity: [] };
      },
    } as unknown as ScarletClient;
    const session = createMediaSession({ client, projectId: "prj", evidence, errors: createSessionErrorHelpers(), postEvent: async () => ({ posted: true }) });

    // 5 concurrent recordingEnd lookups share 1 getProject() call.
    const batch = Promise.all(["m1", "m2", "m3", "m4", "m5"].map(id => session.readLevels(id, 0, 0)));
    expect(projectInfoCalls).toBe(1);
    gate.resolve();
    gate = undefined;
    await batch;

    // getProject() ran dropOtherTracks (m1's chosen track is 0, scan was track 1).
    expect(evidence.scans).toEqual([]);

    // Unrequested asset with truthy duration was populated without another projectInfo call.
    expect((await session.readLevels("m_extra", 0, 100)).to).toBe(45);
    expect(projectInfoCalls).toBe(1);

    // Unrelated still-ingesting/zero-duration media were NOT cached; a later lookup refetches and picks up new durations,
    // without overwriting already-cached m1 (10, not 999).
    currentMedia = [
      { id: "m1", kind: "audio", duration: 999 },
      { id: "m_ingesting", kind: "audio", duration: 25 },
      { id: "m_zero", kind: "audio", duration: 12 },
    ];
    expect((await session.readLevels("m_ingesting", 0, 100)).to).toBe(25);
    expect(projectInfoCalls).toBe(2);
    expect((await session.readLevels("m_zero", 0, 100)).to).toBe(12);
    expect(projectInfoCalls).toBe(2);
    expect((await session.readLevels("m1", 0, 50)).to).toBe(10);
    expect(waveformRanges.map(r => [r.mediaId, r.to])).toEqual([["m_extra", 45], ["m_ingesting", 25], ["m_zero", 12], ["m1", 10]]);

    // Failed getProject clears both the shared in-flight promise and requested entries so the next call retries.
    gate = deferred();
    const failBatch = Promise.all([session.readLevels("m_late", 0, 0), session.readLevels("m_late2", 0, 0)]);
    expect(projectInfoCalls).toBe(3);
    gate.reject(new Error("offline"));
    gate = undefined;
    await failBatch;

    currentMedia = [{ id: "m_late", kind: "audio", duration: 33 }];
    expect((await session.readLevels("m_late", 0, 50)).to).toBe(33);
    expect(projectInfoCalls).toBe(4);
  });
});
