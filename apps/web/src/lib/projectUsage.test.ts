import { Task, type UsageTotals } from "@scarlet/shared";
import { expect, it } from "vitest";
import { projectUsage, projectUsageTotals } from "./projectUsage";

const now = Date.parse("2026-12-10T10:00:00Z");
const ago = (ms: number) => new Date(now - ms).toISOString();
const task = (id: string, fields: Partial<Task> = {}): Task => Task.parse({
  id, projectId: "prj_1", kind: "edit", agent: "codex", instruction: "Tighten the intro",
  state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: ago(5000), ...fields,
});
const usage = (totalTokens: number, estimatedApiCostUsd?: number | null, extra: Partial<UsageTotals> = {}): UsageTotals => {
  const inputTokens = extra.inputTokens ?? 0;
  const cacheReadTokens = extra.cacheReadTokens ?? 0;
  const cacheWriteTokens = extra.cacheWriteTokens ?? 0;
  const outputTokens = extra.outputTokens ?? Math.max(0, totalTokens - inputTokens - cacheReadTokens - cacheWriteTokens);
  return {
    totalTokens, estimatedApiCostUsd, inputTokens, outputTokens, reasoningTokens: Math.floor(outputTokens / 2),
    cacheReadTokens, cacheWriteTokens, firstAt: null, lastAt: null, runs: 1, ...extra,
  };
};

it("keeps retries and resumes under the original words and lists reported requests newest first across mixes", () => {
  const tasks = [
    task("retry", { retryTaskId: "resume", workedMs: 2000 }),
    task("original", { context: { message: "Cut the pause" }, createdAt: ago(8000), retryTaskId: "retry", workedMs: 1000 }),
    task("resume", { resumeRootId: "retry", state: "running", startedAt: ago(500), workedMs: 100 }),
    task("next", { context: { branch: "Short" }, workedMs: 400 }),
    task("unreported"),
  ];
  const taskUsage = {
    retry: usage(40, 0.25, { inputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5 }),
    resume: usage(50, 0.125, { inputTokens: 5, cacheReadTokens: 40 }),
    original: usage(10, 0.125, { inputTokens: 2 }),
    next: usage(20, 0, { inputTokens: 4, cacheReadTokens: 12 }),
  };
  expect(projectUsage({ tasks, taskEvents: {}, taskUsage }, now)).toEqual({
    totalTokens: 120, inputTokens: 21, outputTokens: 22, cacheReadTokens: 72, cacheWriteTokens: 5,
    estimatedApiCostUsd: 0.5, activeMs: 4000,
    requests: [
      { id: "next", label: "Tighten the intro", branch: "Short", totalTokens: 20, inputTokens: 4, outputTokens: 4, cacheReadTokens: 12, cacheWriteTokens: 0, estimatedApiCostUsd: 0 },
      { id: "original", label: "Cut the pause", branch: "main", totalTokens: 100, inputTokens: 17, outputTokens: 18, cacheReadTokens: 60, cacheWriteTokens: 5, estimatedApiCostUsd: 0.5 },
    ],
  });
});

it("matches reopened totals when a live hand-off reports separately and breaks down other usage by category", () => {
  const data = {
    tasks: [task("request", { workedMs: 2000 })], taskEvents: {},
    handOffs: [
      task("helper", { kind: "hand_off", context: { checksTaskId: "request" }, workedMs: 900 }),
      task("listen", { kind: "listen_check", context: { checksTaskId: "request" } }),
    ],
  };
  const saved = {
    request: usage(100, 0.5, { inputTokens: 10, cacheReadTokens: 80 }),
    listen: usage(20, 0.25, { inputTokens: 4, cacheReadTokens: 16, runs: 2 }),
    listen2: usage(15, 0.05, { inputTokens: 5, cacheReadTokens: 10, category: "hearing", runs: 3 }),
    review: usage(25, 0.2, { inputTokens: 5, cacheReadTokens: 20, category: "final_review", runs: 1 }),
    background: usage(10, 0.125, { inputTokens: 10 }),
  };
  const taskUsage = { ...saved, helper: usage(40, 0.25, { inputTokens: 5, cacheReadTokens: 30 }) };
  const live = projectUsage({ ...data, taskUsage }, now);
  expect(projectUsageTotals(taskUsage, data.handOffs)).toEqual({
    totalTokens: 170, inputTokens: 34, outputTokens: 10, cacheReadTokens: 126, cacheWriteTokens: 0, estimatedApiCostUsd: 1.125,
  });
  expect(live).toEqual(projectUsage({ ...data, taskUsage: saved }, now));
  expect(live.other).toEqual({
    totalTokens: 70, inputTokens: 24, outputTokens: 0, cacheReadTokens: 46, cacheWriteTokens: 0, estimatedApiCostUsd: 0.625,
    items: [
      { key: "hearing", label: "Hearing", description: "Audio helper listening to clips", runs: 5, totalTokens: 35, inputTokens: 9, outputTokens: 0, cacheReadTokens: 26, cacheWriteTokens: 0, estimatedApiCostUsd: 0.3 },
      { key: "final_review", label: "Final review", description: "Independent review requested by you or the editing model", runs: 1, totalTokens: 25, inputTokens: 5, outputTokens: 0, cacheReadTokens: 20, cacheWriteTokens: 0, estimatedApiCostUsd: 0.2 },
      { key: "other", label: "Unclassified", description: "Earlier or removed background tasks", runs: 1, totalTokens: 10, inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedApiCostUsd: 0.125 },
    ],
  });
  expect(projectUsage({ ...data, taskUsage: { helper: usage(40, 0.25) } }, now).requests)
    .toEqual([{ id: "request", label: "Tighten the intro", branch: "main", totalTokens: 40, inputTokens: 0, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedApiCostUsd: 0.25 }]);
});

it("preserves unknown estimates without losing tokens and hides breakdown items when no categories exist", () => {
  const tasks = [task("edit", { retryTaskId: "retry" }), task("retry")];
  const taskUsage = { edit: usage(50, 0.5), retry: usage(20, null), check: usage(10), zero: usage(0) };
  expect(projectUsage({ tasks, taskEvents: {}, taskUsage }, now)).toEqual({
    totalTokens: 80, inputTokens: 0, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0,
    estimatedApiCostUsd: null, activeMs: undefined,
    requests: [{ id: "edit", label: "Tighten the intro", branch: "main", totalTokens: 70, inputTokens: 0, outputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedApiCostUsd: null }],
    other: { totalTokens: 10, inputTokens: 0, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedApiCostUsd: null, items: [] },
  });
});
