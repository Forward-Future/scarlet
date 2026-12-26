import { LIBRARY_PROJECT_ID, type AgentUsage, type Task, type UsageCategory, type UsageEntry, type UsageGroup, type UsageGroupBy, type UsageResponse, type UsageTotals } from "@scarlet/shared";
import { newId } from "@scarlet/timeline";
import { now, type Db } from "../db.js";
import { estimateApiTokenCost, priceLabel, speedTier } from "./apiTokenCost.js";
import type { PriceLookup } from "./modelPrices.js";

interface TotalsRow {
  key?: string | null;
  models?: string;
  claims?: string;
  category?: UsageCategory | null;
  runs: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  first_at: string | null;
  last_at: string | null;
}

/** The request a row's task worked for, when that task is a hand-off. */
const HAND_OFF_ASKER = `(SELECT json_extract(t.json, '$.context.checksTaskId') FROM tasks t WHERE t.id = task_usage.task_id AND t.kind = 'hand_off')`;

/** Plain category for background and helper tasks outside the edit conversation; NULL for edit requests and unknown tasks. */
const taskCategorySql = (idExpr: string) => `(SELECT CASE t.kind
  WHEN 'listen_check' THEN CASE WHEN json_extract(t.json, '$.context.watchCheck') IS NOT NULL THEN 'vision' ELSE 'hearing' END
  WHEN 'watch_review_check' THEN 'final_review'
  WHEN 'instruction_check' THEN 'instruction_check'
  WHEN 'learning_check' THEN 'learning_check'
  WHEN 'area_check' THEN 'area_check'
  WHEN 'layer_check' THEN 'layer_check'
  WHEN 'image_generate' THEN 'image_generate'
  WHEN 'skill_edit' THEN 'skill_edit'
  WHEN 'skill_from_change' THEN 'skill_edit'
  WHEN 'style_guide_edit' THEN 'style_guide_edit'
  WHEN 'learn_from_video' THEN 'learn_from_video'
  ELSE NULL END FROM tasks t WHERE t.id = ${idExpr})`;

/** Fixed SQL per grouping, so a query value never reaches the statement text. */
const GROUP_KEY: Record<UsageGroupBy, string> = {
  project: "project_id",
  thread: "thread_id",
  // A hand-off's tokens are its request's: the request handed it the work, and the chat shows the request alone.
  task: `coalesce(${HAND_OFF_ASKER}, task_id)`,
  agent: "agent",
  model: "model",
  // The day on the engine's own clock, which is the editor's: `at` is UTC, and their evening isn't tomorrow.
  day: "local_day(at)",
};

const SUMS = `count(*) AS runs,
  sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
  sum(cache_read_tokens) AS cache_read_tokens, sum(cache_write_tokens) AS cache_write_tokens,
  sum(reasoning_tokens) AS reasoning_tokens,
  min(at) AS first_at, max(at) AS last_at`;
const TASK_SUMS = `${SUMS}, json_group_array(DISTINCT model ORDER BY model) FILTER (WHERE model IS NOT NULL) AS models,
  json_group_array(json_array(model, coalesce(run_started_at, at), input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    (SELECT json_extract(t.json, '$.serviceTier') FROM tasks t WHERE t.id = task_usage.task_id),
    (SELECT json_extract(t.json, '$.fast') FROM tasks t WHERE t.id = task_usage.task_id))) AS claims`;

type Claim = [model: string | null, at: string, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number,
  serviceTier: string | null, fast: number | boolean | null];

/** Price each claim before combining its usage with claims for other models. A run at a speed is priced at that speed. */
function estimateClaims(claims: string, prices?: PriceLookup): { cost: number | null; unpriced: string[] } {
  let total = 0;
  const unpriced = new Set<string>();
  for (const [model, at, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, serviceTier, fast] of JSON.parse(claims) as Claim[]) {
    const tier = speedTier(serviceTier, !!fast);
    const cost = estimateApiTokenCost(model, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }, at, { tier, prices });
    if (cost === undefined) unpriced.add(priceLabel(model, tier));
    else total += cost;
  }
  if (unpriced.size) prices?.missed();
  return { cost: unpriced.size ? null : total, unpriced: [...unpriced] };
}

function toTotals(r: TotalsRow | undefined, prices?: PriceLookup): UsageTotals {
  const estimate = r?.claims !== undefined ? estimateClaims(r.claims, prices) : undefined;
  const input = r?.input_tokens ?? 0;
  const output = r?.output_tokens ?? 0;
  const cacheRead = r?.cache_read_tokens ?? 0;
  const cacheWrite = r?.cache_write_tokens ?? 0;
  return {
    runs: r?.runs ?? 0,
    ...(r?.models !== undefined && { models: JSON.parse(r.models) as string[] }),
    ...(r?.runs && r.category ? { category: r.category } : {}),
    ...(estimate && { estimatedApiCostUsd: estimate.cost }),
    ...(estimate?.unpriced.length && { unpricedModels: estimate.unpriced }),
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: r?.reasoning_tokens ?? 0,
    totalTokens: input + output + cacheRead + cacheWrite,
    firstAt: r?.first_at ?? null,
    lastAt: r?.last_at ?? null,
  };
}

/** Agent token usage, one row per run of a task. */
export class UsageRepo {
  constructor(private readonly db: Db, private readonly prices?: PriceLookup) {}

  /**
   * Record one run. A repeated report for the same claim replaces the earlier one when its total is at least as large:
   * reports are cumulative, so a snapshot that arrives after the final total is older, and is dropped.
   */
  record(task: Task, usage: AgentUsage, runStartedAt?: string): void {
    this.db.prepare(`INSERT INTO task_usage (id, task_id, project_id, thread_id, agent, model, run_started_at,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (task_id, run_started_at) DO UPDATE SET model = coalesce(?, task_usage.model, excluded.model),
        input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
        cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens,
        reasoning_tokens = excluded.reasoning_tokens, at = excluded.at
      WHERE excluded.input_tokens + excluded.output_tokens + excluded.cache_read_tokens + excluded.cache_write_tokens
        >= task_usage.input_tokens + task_usage.output_tokens + task_usage.cache_read_tokens + task_usage.cache_write_tokens`).run(
      newId("use"), task.id, task.projectId, task.context.threadId ?? task.id, task.agent,
      usage.model ?? task.model ?? null, runStartedAt ?? null,
      usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.reasoningTokens, now(),
      usage.model ?? null,
    );
  }

  /** Whether this claim of the task has reported tokens before. */
  reported(taskId: string, runStartedAt: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM task_usage WHERE task_id = ? AND run_started_at = ?").get(taskId, runStartedAt);
  }

  /** One task's totals across its runs, with those of the work it handed to other models unless excluded. */
  taskTotals(taskId: string, opts?: { projectId?: string; includeHandOffs?: boolean }): UsageTotals {
    const base = `SELECT ${TASK_SUMS}, ${taskCategorySql("?")} AS category FROM task_usage WHERE task_id = ?`;
    if (opts?.includeHandOffs === false) {
      return toTotals(this.db.prepare(base).get(taskId, taskId) as TotalsRow | undefined, this.prices);
    }
    if (opts?.projectId !== undefined) {
      // Keep project_id inside the subquery: without ANALYZE, adding it to the outer WHERE switches task_usage from
      // task_usage_run (task_id=?) to scanning the whole project via task_usage_project (project_id=?).
      return toTotals(this.db.prepare(`${base}
      OR task_id IN (SELECT id FROM tasks WHERE project_id = ? AND kind = 'hand_off' AND json_extract(json, '$.context.checksTaskId') = ?)`)
        .get(taskId, taskId, opts.projectId, taskId) as TotalsRow | undefined, this.prices);
    }
    return toTotals(this.db.prepare(`${base}
      OR task_id IN (SELECT id FROM tasks WHERE kind = 'hand_off' AND json_extract(json, '$.context.checksTaskId') = ?)`)
      .get(taskId, taskId, taskId) as TotalsRow | undefined, this.prices);
  }

  /** The minimum needed to count a run once across libraries, even if the source project is still in Trash. */
  entries(): Pick<UsageResponse, "entries" | "previousIds"> {
    const entries = this.db.prepare(`SELECT id, project_id AS projectId, agent, model, at,
      input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens,
      cache_write_tokens AS cacheWriteTokens, reasoning_tokens AS reasoningTokens FROM task_usage`).all() as UsageEntry[];
    // A returning project gets fresh ids where it collides with a copy in Trash. Only this library knows
    // that part of the chain, even after the project moves on. Share just the run id changes.
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('linked_incoming') WHERE name='names'").get()) return { entries };
    const changes = this.db.prepare(`SELECT j.key AS original, j.value AS replacement
      FROM linked_incoming m, json_each(m.names) j
      WHERE m.state='done' AND json_valid(m.names) AND j.key GLOB 'use_*' AND j.value GLOB 'use_*'`).all() as { original: string; replacement: string }[];
    const previousIds = Object.fromEntries(changes.map(({ replacement, original }) => [replacement, original]));
    return { entries, previousIds };
  }

  /** Read all of Settings' breakdowns and labels from one snapshot, sharing the total across tabs. */
  report(includeRuns: boolean): UsageResponse {
    return this.db.transaction(() => {
      const summary = this.summary("project");
      const rows = this.db.prepare(`SELECT id, name, deleted_at IS NOT NULL AS trashed FROM projects
        WHERE id IN (SELECT DISTINCT project_id FROM task_usage)`).all() as { id: string; name: string; trashed: number }[];
      const projects = rows.map(row => ({ ...row, trashed: !!row.trashed }));
      if (!projects.some(p => p.id === LIBRARY_PROJECT_ID) &&
          this.db.prepare("SELECT 1 FROM task_usage WHERE project_id = ? LIMIT 1").get(LIBRARY_PROJECT_ID)) {
        projects.push({ id: LIBRARY_PROJECT_ID, name: "Library", trashed: false });
      }
      if (includeRuns) return { ...summary, projects, ...this.entries() };
      const breakdowns = { agent: this.groups("agent"), model: this.groups("model"), day: this.groups("day") };
      return { ...summary, projects, breakdowns };
    })();
  }

  private groups(by: UsageGroupBy, projectId?: string): UsageGroup[] {
    const where = projectId === undefined ? "" : " WHERE project_id = ?";
    const params = projectId === undefined ? [] : [projectId];
    const key = GROUP_KEY[by];
    const sql = by === "task"
      ? `SELECT g.*, ${taskCategorySql("g.key")} AS category FROM (SELECT ${key} AS key, ${TASK_SUMS} FROM task_usage${where} GROUP BY ${key}) g ORDER BY g.last_at DESC, g.key ASC`
      : `SELECT ${key} AS key, ${SUMS} FROM task_usage${where} GROUP BY ${key} ORDER BY last_at DESC, key ASC`;
    const rows = this.db.prepare(sql).all(...params) as TotalsRow[];
    return rows.map(r => ({ key: r.key ?? null, ...toTotals(r, this.prices) }));
  }

  /** Totals and groups, most recently used first. Omit `projectId` for every project. */
  summary(by: UsageGroupBy, projectId?: string): UsageResponse {
    const where = projectId === undefined ? "" : " WHERE project_id = ?";
    const params = projectId === undefined ? [] : [projectId];
    const total = this.db.prepare(`SELECT ${SUMS} FROM task_usage${where}`).get(...params) as TotalsRow | undefined;
    return { by, total: toTotals(total), groups: this.groups(by, projectId) };
  }
}
