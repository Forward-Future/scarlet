import { Task, type UsageTotals } from "@scarlet/shared";
import { expect, it } from "vitest";
import { projectUsage, projectUsageTotals } from "./projectUsage";

const now = Date.parse("2026-12-10T10:00:00Z");
const ago = (ms: number) => new Date(now - ms).toISOString();
const task = (id: string, fields: Partial<Task> = {}): Task => Task.parse({
  id, projectId: "prj_1", kind: "edit", agent: "codex", instruction: "Tighten the intro",
  state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: ago(5000), ...fields,
});
const usage = (totalTokens: number, estimatedApiCostUsd?: number | null): UsageTotals => ({
  totalTokens, estimatedApiCostUsd, inputTokens: 0, outputTokens: totalTokens, reasoningTokens: Math.floor(totalTokens / 2),
  cacheReadTokens: 0, cacheWriteTokens: 0, firstAt: null, lastAt: null, runs: 1,
});

it("keeps retries and resumes under the original words and lists reported requests newest first across mixes", () => {
  const tasks = [
    task("retry", { retryTaskId: "resume", workedMs: 2000 }),
    task("original", { context: { message: "Cut the pause" }, createdAt: ago(8000), retryTaskId: "retry", workedMs: 1000 }),
    task("resume", { resumeRootId: "retry", state: "running", startedAt: ago(500), workedMs: 100 }),
    task("next", { context: { branch: "Short" }, workedMs: 400 }),
    task("unreported"),
  ];
  const taskUsage = { retry: usage(40, 0.25), resume: usage(50, 0.125), original: usage(10, 0.125), next: usage(20, 0) };
  expect(projectUsage({ tasks, taskEvents: {}, taskUsage }, now)).toEqual({
    totalTokens: 120, estimatedApiCostUsd: 0.5, activeMs: 4000,
    requests: [
      { id: "next", label: "Tighten the intro", totalTokens: 20, estimatedApiCostUsd: 0 },
      { id: "original", label: "Cut the pause", totalTokens: 100, estimatedApiCostUsd: 0.5 },
    ],
  });
});

it("matches reopened totals when a live hand-off reports separately and keeps other checks in the project", () => {
  const data = {
    tasks: [task("request", { workedMs: 2000 })], taskEvents: {},
    handOffs: [task("helper", { kind: "hand_off", context: { checksTaskId: "request" }, workedMs: 900 }),
      task("listen", { kind: "listen_check", context: { checksTaskId: "request" } })],
  };
  const saved = { request: usage(100, 0.5), listen: usage(20, 0.25), background: usage(10, 0.125) };
  const taskUsage = { ...saved, helper: usage(40, 0.25) };
  const live = projectUsage({ ...data, taskUsage }, now);
  expect(projectUsageTotals(taskUsage, data.handOffs)).toEqual({ totalTokens: 130, estimatedApiCostUsd: 0.875 });
  expect(live).toEqual(projectUsage({ ...data, taskUsage: saved }, now));
  expect(live).toEqual({
    totalTokens: 130, estimatedApiCostUsd: 0.875, activeMs: 2000,
    requests: [{ id: "request", label: "Tighten the intro", totalTokens: 100, estimatedApiCostUsd: 0.5 }],
    other: { totalTokens: 30, estimatedApiCostUsd: 0.375 },
  });
  expect(projectUsage({ ...data, taskUsage: { helper: usage(40, 0.25) } }, now).requests)
    .toEqual([{ id: "request", label: "Tighten the intro", totalTokens: 40, estimatedApiCostUsd: 0.25 }]);
});

it("preserves unknown estimates without losing tokens or showing a partial price", () => {
  const tasks = [task("edit", { retryTaskId: "retry" }), task("retry")];
  const taskUsage = { edit: usage(50, 0.5), retry: usage(20, null), check: usage(10), zero: usage(0) };
  expect(projectUsage({ tasks, taskEvents: {}, taskUsage }, now)).toEqual({
    totalTokens: 80, estimatedApiCostUsd: null, activeMs: undefined,
    requests: [{ id: "edit", label: "Tighten the intro", totalTokens: 70, estimatedApiCostUsd: null }],
    other: { totalTokens: 10, estimatedApiCostUsd: null },
  });
});
