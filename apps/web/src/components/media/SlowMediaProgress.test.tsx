// @vitest-environment happy-dom
import type { FileSend, Task } from "@scarlet/shared";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../../lib/desktop";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore } from "../../stores/project";
import { ImportProgress } from "./ImportProgress";
import { MediaStatusLine } from "./MediaStatusLine";
import { SendProgress } from "./SendProgress";
import { TranscriptLine } from "./TranscriptionAction";

const initial = useProjectStore.getState();
const db = buildDb();
const project = db.projects.find(p => p.id === PRJ)!;
const video = db.media[PRJ]!.find(m => m.kind === "video")!;
let el: HTMLDivElement, root: Root;
const render = (view: ReactNode) => act(() => root.render(view));
const wait = (ms = 60_000) => act(() => { vi.advanceTimersByTime(ms); });
const prompt = () => el.querySelector('[data-log-control="report-problem"]');

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.useFakeTimers();
  el = document.createElement("div");
  root = createRoot(el);
});

afterEach(async () => {
  await act(() => root.unmount());
  useProjectStore.setState(initial, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("tracks raw cache progress below the meter and leaves queued and complete jobs alone", async () => {
  const cache = (fraction?: number) => <MediaStatusLine name="a.mov" status={{ text: "Caching", tone: "busy" }}
    bar={{ label: "Caching a.mov", fraction }} />;
  await render(cache(0.25));
  await wait(59_000);
  await render(cache(0.2501));
  await wait(1_000);
  expect(prompt()).toBeNull();
  await wait(59_000);
  expect(prompt()?.textContent).toBe("Report a problem");
  expect(prompt()?.closest(".media-status")).toBeNull();
  await render(cache(1));
  await wait();
  expect(prompt()).toBeNull();
  await render(<MediaStatusLine name="a.mov" status={{ text: "Waiting to cache", tone: "busy" }} />);
  await wait();
  expect(prompt()).toBeNull();
});

it("resets on a transcription stage change and hides the prompt while paused or waiting", async () => {
  const update = (stage: NonNullable<Task["progress"]>["stage"], mediaPaused = false) => act(() => {
    const task: Task = { ...db.tasks[0]!, kind: "transcribe", state: "running", context: { mediaId: video.id },
      progress: { stage, fraction: stage === "queued" ? 0 : 0.3 } };
    useProjectStore.setState({ current: { id: PRJ, project: { ...project, mediaPaused }, media: [video], tasks: [task],
      timeline: null, changes: [], notes: [], renders: [], taskEvents: {}, versions: [] } });
  });
  await update("queued");
  await render(<TranscriptLine asset={video} />);
  await wait();
  expect(prompt()).toBeNull();
  await update("transcribing");
  await wait();
  expect(prompt()).not.toBeNull();
  await update("aligning");
  expect(prompt()).toBeNull();
  await wait();
  expect(prompt()).not.toBeNull();
  await update("aligning", true);
  await wait();
  expect(prompt()).toBeNull();
});

it("tracks local file checks and preparation separately, skipping unmeasured and finished steps", async () => {
  const local = { projectId: PRJ, name: "a.mov", path: "/a.mov", position: 1, total: 2 };
  await render(<ImportProgress localImport={local} />);
  await wait();
  expect(prompt()).toBeNull();
  await render(<ImportProgress localImport={{ ...local, checked: 0.4 }} />);
  await wait();
  expect(prompt()).not.toBeNull();
  await render(<ImportProgress localImport={{ ...local, checked: 0.4, position: 2 }} />);
  expect(prompt()).toBeNull();
  await render(<ImportProgress preparing={{ ...video, preparation: { stage: "preview", fraction: 0.4 } }} />);
  await wait();
  expect(prompt()).not.toBeNull();
  await render(<ImportProgress preparing={{ ...video, preparation: { stage: "waveform", fraction: 1 } }} />);
  await wait();
  expect(prompt()).toBeNull();
});

it("measures a transfer by bytes across a network stall and stops on pause, wait or completion", async () => {
  const send: FileSend = { id: "s", projectId: PRJ, destination: "peer", state: "sending", phase: "sending",
    name: "a.mov", file: 1, files: 1, sent: 10, total: 100 };
  await render(<SendProgress send={send} />);
  await wait(8_000);
  await render(<SendProgress send={{ ...send, phase: "stalled" }} />);
  await wait(52_000);
  expect(prompt()).not.toBeNull();
  await render(<SendProgress send={{ ...send, sent: 11 }} />);
  expect(prompt()).toBeNull();
  for (const change of [{ state: "paused" }, { state: "waiting" }, { phase: "finishing", sent: 100 }] as const) {
    await render(<SendProgress send={{ ...send, ...change }} />);
    await wait();
    expect(prompt()).toBeNull();
  }
});

it("offers one-click reporting after a media or transfer failure instead of a delay prompt", async () => {
  await render(<MediaStatusLine name="a.mov" status={{ text: "Couldn’t cache", tone: "bad" }} />);
  expect(prompt()?.textContent).toBe("Report this problem");
  const send = vi.spyOn(desktop, "sendProblemReport").mockResolvedValue({ id: "rep", reference: "AAAA-BBBB" });
  await render(<SendProgress send={{ id: "s", projectId: PRJ, destination: "peer", state: "failed",
    name: "a.mov", file: 1, files: 1, sent: 10, total: 100, error: "a.mov: No space left",
    items: [{ name: "a.mov", size: 100, sent: 10, state: "failed", error: "No space left" }] }} />);
  await wait();
  expect(prompt()?.textContent).toBe("Report this problem");
  expect(el.textContent).not.toContain("Taking longer than expected?");
  await act(async () => el.querySelector<HTMLButtonElement>('[data-log-control="report-problem"]')!.click());
  expect(send.mock.calls[0]![0].about).toBe("Sending files failed: No space left");
});
