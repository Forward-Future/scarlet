// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildDb, PRJ } from "./mock/fixtures";
import {
  buildWorkspaceSnapshot,
  captureFrameDataUrl,
  frameSourceAtPlayhead,
  loadRemoteSnapshot,
  remoteSnapshotKey,
  saveRemoteSnapshot,
  seedRemoteProjectHint,
  type RemoteProjectSnapshot,
} from "./remoteSnapshot";

const DEVICE = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function sampleSnapshot(projectId = PRJ, savedAt = Date.now(), extra: Partial<RemoteProjectSnapshot> = {}): RemoteProjectSnapshot {
  return {
    version: 1,
    savedAt,
    deviceId: DEVICE,
    deviceName: "Mac Studio",
    projectId,
    projectName: "Founder Interview",
    aspect: "16:9",
    width: 1920,
    height: 1080,
    duration: 20,
    playhead: 4.5,
    hasMedia: true,
    full: true,
    needsCount: 1,
    needsRows: [{ key: "r1", time: "0:04", label: "Tighten opening pause", needs: true }],
    workingCount: 0,
    doneCount: 5,
    clips: [{ start: 0, end: 10 }, { start: 10, end: 20 }],
    marks: [{ time: 4.5, need: true }],
    posterDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
    ...extra,
  };
}

it("builds, saves, and loads a remembered workspace snapshot for a remote project", () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const timeline = db.timelines[project.head!]!;
  const snap = buildWorkspaceSnapshot({
    deviceId: DEVICE,
    deviceName: "Mac Studio",
    project,
    timeline,
    media: project.media,
    rail: {
      need: 2,
      working: 1,
      done: 7,
      youRows: [
        { key: "chg_1/0", displayAt: 5.2, label: "Trim 0.4 s pause", needs: true, asks: false, value: "−0.4 s", version: 1, decided: false },
      ],
      conversationRows: [
        { id: "thr_q", title: "Keep the intro beat?", status: "Needs your answer", question: true, needs: true },
      ],
      rowThumbs: new Map([["chg_1/0", "data:image/jpeg;base64,THUMB"]]),
      marks: [{ time: 5.2, need: true }],
    },
    playhead: 5.2,
    posterDataUrl: "data:image/jpeg;base64,AAAA",
  });
  saveRemoteSnapshot(snap);
  const loaded = loadRemoteSnapshot(DEVICE, PRJ);
  expect(loaded).not.toBeNull();
  expect(loaded).toMatchObject({
    deviceId: DEVICE,
    deviceName: "Mac Studio",
    projectId: PRJ,
    projectName: project.name,
    full: true,
    needsCount: 2,
    workingCount: 1,
    doneCount: 7,
    posterDataUrl: "data:image/jpeg;base64,AAAA",
  });
  expect(loaded!.clips.length).toBeGreaterThan(0);
  expect(loaded!.needsRows[0]).toMatchObject({
    time: "0:05",
    label: "Trim 0.4 s pause",
    needs: true,
    value: "−0.4 s",
    thumbDataUrl: "data:image/jpeg;base64,THUMB",
  });
  expect(loaded!.conversationRows).toEqual([
    { id: "thr_q", title: "Keep the intro beat?", status: "Needs your answer", question: true, needs: true },
  ]);
});

it("upgrades older stored snapshots that still carry legacy turns and safeCount fields", () => {
  localStorage.setItem(remoteSnapshotKey(DEVICE, PRJ), JSON.stringify({
    ...sampleSnapshot(PRJ, 5000, { doneCount: 1 }),
    turns: [{ id: "t1", prompt: "Legacy turn" }],
    safeCount: 2,
  }));
  const loaded = loadRemoteSnapshot(DEVICE, PRJ)!;
  expect(loaded).not.toBeNull();
  expect(loaded.doneCount).toBe(3);
  expect("turns" in loaded).toBe(false);
  expect("safeCount" in loaded).toBe(false);
});

it("prunes the oldest remote snapshots once more than six are stored", () => {
  for (let i = 1; i <= 8; i++) {
    saveRemoteSnapshot(sampleSnapshot(`prj_${i}`, 1000 + i));
  }
  expect(loadRemoteSnapshot(DEVICE, "prj_1")).toBeNull();
  expect(loadRemoteSnapshot(DEVICE, "prj_2")).toBeNull();
  for (let i = 3; i <= 8; i++) {
    expect(loadRemoteSnapshot(DEVICE, `prj_${i}`)).not.toBeNull();
  }
});

it("drops row thumbnails before dropping the poster frame if localStorage hits quota", () => {
  const realSet = localStorage.setItem.bind(localStorage);
  let calls = 0;
  const spy = vi.spyOn(localStorage, "setItem").mockImplementation((k: string, v: string) => {
    calls++;
    if (v.includes("thumbDataUrl")) throw new DOMException("Quota exceeded", "QuotaExceededError");
    return realSet(k, v);
  });
  try {
    const withThumb = sampleSnapshot(PRJ, 5000, {
      needsRows: [{ key: "r1", time: "0:04", label: "Trim pause", needs: true, thumbDataUrl: "data:image/jpeg;base64,THUMB" }],
    });
    saveRemoteSnapshot(withThumb);
    expect(calls).toBeGreaterThanOrEqual(2);
    const loaded = loadRemoteSnapshot(DEVICE, PRJ);
    expect(loaded?.projectName).toBe("Founder Interview");
    expect(loaded?.needsRows[0]?.thumbDataUrl).toBeUndefined();
    expect(loaded?.posterDataUrl).toBe("data:image/jpeg;base64,/9j/4AAQ");
  } finally {
    spy.mockRestore();
  }
});

it("drops the poster frame and retries if localStorage hits quota", () => {
  const realSet = localStorage.setItem.bind(localStorage);
  let calls = 0;
  const spy = vi.spyOn(localStorage, "setItem").mockImplementation((k: string, v: string) => {
    calls++;
    if (v.includes("posterDataUrl")) throw new DOMException("Quota exceeded", "QuotaExceededError");
    return realSet(k, v);
  });
  try {
    saveRemoteSnapshot(sampleSnapshot(PRJ, 5000));
    expect(calls).toBeGreaterThanOrEqual(2);
    const loaded = loadRemoteSnapshot(DEVICE, PRJ);
    expect(loaded?.projectName).toBe("Founder Interview");
    expect(loaded?.posterDataUrl).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

it("seeds a lightweight hint without overwriting a full remembered workspace snapshot", () => {
  const db = buildDb();
  const summary = db.summaries[PRJ]!;
  seedRemoteProjectHint(DEVICE, "Mac Studio", summary);
  const hinted = loadRemoteSnapshot(DEVICE, PRJ);
  expect(hinted).toMatchObject({ full: false, projectName: summary.name, deviceName: "Mac Studio", needsCount: summary.pendingChanges });

  // Once the full workspace snapshot is saved, re-clicking the card refreshes the name without wiping chat or edits.
  saveRemoteSnapshot(sampleSnapshot(PRJ, 9000, { projectName: "Old name" }));
  seedRemoteProjectHint(DEVICE, "Studio M4", { ...summary, name: "Renamed project" });
  const preserved = loadRemoteSnapshot(DEVICE, PRJ)!;
  expect(preserved.full).toBe(true);
  expect(preserved.projectName).toBe("Renamed project");
  expect(preserved.deviceName).toBe("Studio M4");
  expect(preserved.needsRows).toHaveLength(1);
  expect(preserved.posterDataUrl).toBe("data:image/jpeg;base64,/9j/4AAQ");
});

it("resolves a non-fade-in source timestamp for the poster frame and encodes image frames safely", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const timeline = db.timelines[project.head!]!;
  const atZero = frameSourceAtPlayhead(timeline, project.media, 0);
  expect(atZero?.mediaId).toBe(project.media[0]!.id);
  expect(atZero!.time).toBeGreaterThan(0);

  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(bytes, { status: 200, headers: { "content-type": "image/jpeg" } }));
  const url = await captureFrameDataUrl("http://127.0.0.1:4000/api/media/m1/frame?t=2");
  expect(url).toBe("data:image/jpeg;base64,/9j/4A==");

  // Rejects non-image responses or corrupt stored JSON gracefully.
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("nope", { status: 200, headers: { "content-type": "text/plain" } }));
  expect(await captureFrameDataUrl("http://127.0.0.1:4000/api/media/m1/frame?t=2")).toBeUndefined();
  localStorage.setItem(remoteSnapshotKey(DEVICE, "prj_bad"), "{bad json");
  expect(loadRemoteSnapshot(DEVICE, "prj_bad")).toBeNull();
});
