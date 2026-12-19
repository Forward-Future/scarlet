// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Task, type FilesOnTheWay } from "@scarlet/shared";
import { useWorkspaceQueue } from "./useWorkspaceQueue";

const createdAt = "2026-12-06T10:00:00.000Z";
const request = (id: string, fields: Partial<Task> = {}) => Task.parse({
  id, projectId: "project", kind: "edit", agent: "claude", instruction: "Add captions",
  createdBy: { type: "human", name: "Editor" }, state: "queued", createdAt, ...fields,
});

let files: FilesOnTheWay[];
vi.mock("./workspaceHooks", () => ({
  useFilesOnTheWay: (_project: string, on: boolean) => on ? files : [],
}));

let root: ReturnType<typeof createRoot>;
let queue: ReturnType<typeof useWorkspaceQueue>;
type Options = Parameters<typeof useWorkspaceQueue>[0];
function Harness(props: Options) {
  queue = useWorkspaceQueue(props);
  return null;
}
const draw = (tasks: Task[], options: Partial<Options> = {}) => act(async () => {
  root.render(<Harness projectId="project" tasks={tasks} changes={[]} rootOf={task => task.id}
    mapSpot={range => range} spots={[]} cutName={() => undefined} {...options} />);
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: Date.parse(createdAt) });
  files = [];
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("updates both labels when a request has waited 15 seconds without another project update", async () => {
  await draw([request("new")]);
  expect(queue.queuedWord("new")).toBe("Starting…");
  const key = queue.queueStatusKey;
  await act(async () => { vi.advanceTimersByTime(15_100); });
  expect(queue.queuedWord("new")).toBe("Waiting for an agent");
  expect(queue.byId.get("new")?.status?.short).toBe("Waiting for an agent");
  expect(queue.queueStatusKey).not.toBe(key);
});

it("says the connection was lost until the request's wait to try again is over, then that it waits for an agent", async () => {
  // The next attempt at a request that already has its place in the chat, as the engine puts it in line.
  await draw([request("again", { resumeRootId: "first", retryAfter: new Date(Date.now() + 60_000).toISOString() })],
    { rootOf: task => task.resumeRootId ?? task.id });
  const status = () => queue.byId.get("again")?.status;
  expect(status()).toEqual({ word: "Reconnecting…", short: "Reconnecting…", line: "Connection lost. Trying again…" });
  // A free agent gets the moment a new request gets to start.
  await act(async () => { vi.advanceTimersByTime(74_000); });
  expect(status()?.word).toBe("Reconnecting…");
  await act(async () => { vi.advanceTimersByTime(1_100); });
  expect(status()).toEqual({ word: "Waiting for an agent", short: "Waiting for an agent", line: "Waiting for an agent to be free" });
});

it("checks for transfers while drafting, then follows the actual hold on the sent request", async () => {
  files = [{ since: createdAt, sent: 1, total: 2 }];
  await draw([]);
  expect(queue.transfer).toBeUndefined();
  await draw([], { drafting: true });
  expect(queue.transfer).toBe("pending");
  const tasks = [request("new")];
  await draw(tasks);
  expect(queue.transfer).toBe("queued");
  await draw([request("new", { startsBeforeCalls: true })]);
  expect(queue.transfer).toBeUndefined();
  files = [];
  await draw(tasks);
  expect(queue.transfer).toBeUndefined();
});

it("counts only files chosen before the request and hides the start action when paused", async () => {
  files = [
    { since: createdAt, sent: 1, total: 2 },
    { since: createdAt, sent: 2, total: 10 },
    { since: "2026-12-06T10:01:00.000Z", sent: 100, total: 100 },
  ];
  const tasks = [request("new")];
  await draw(tasks);
  expect(queue.byId.get("new")).toMatchObject({
    waitingForFiles: true, status: { word: "Waiting for files", short: "Waiting for files · 25%" },
  });
  await draw(tasks, { paused: true });
  expect(queue.nextQueuedId).toBeUndefined();
  expect(queue.byId.get("new")).toBeUndefined();
  expect(queue.queuedWord("new")).toBeUndefined();
});

it("keeps a resumed request in Working without giving it a new bubble, using the blocking edit's mapped time", async () => {
  const running = request("running", { state: "running", context: { time: 7 } });
  const resumed = request("resumed", { startedAt: createdAt, context: { time: 8 } });
  await draw([running, resumed], { spots: [{ task: running, original: { start: 7, end: 7 }, range: { start: 0, end: 0 } }] });
  expect(queue.byId.get("resumed")?.status).toEqual({
    word: "After 0:00", short: "After 0:00", line: "Starts after 0:00, which is working close by",
  });
  expect(queue.queuedWord("resumed")).toBeUndefined();
});
