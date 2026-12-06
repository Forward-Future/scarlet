/**
 * Shared per-step token and prompt-cache-miss reporting for Gemini, Claude Code, and Codex App Server.
 * Mirrors apps/desktop/src-tauri/src/host/usage_steps.rs.
 */
import type { AgentUsage } from "@scarlet/shared";
import type { RunnerEvent } from "./types.js";

/** One model step's tokens: what it sent uncached and cached, and what it wrote. */
export interface StepTokens {
  step?: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** A step that read much less from the cache than the step before sent: the provider billed the rest uncached. */
export interface CacheMiss {
  step?: number;
  context: number;
  cached: number;
  missed: number;
}

/** A run's steps: how many, the largest context one sent, and its cache misses with the tokens they re-sent uncached. */
export interface StepsReport {
  steps: number;
  peakContext: number;
  misses: CacheMiss[];
  missedTokens: number;
}

/** Least shortfall, in tokens and as a share of the step before's context, read as a miss rather than a trimmed prompt. */
export const MISS_TOKENS = 4_096;
export const MISS_SHARE = 0.25;

/** The context a step sent: its input, uncached and cached. */
export const contextOf = (s: Pick<StepTokens, "input" | "cacheRead" | "cacheWrite">): number =>
  s.input + s.cacheRead + s.cacheWrite;

/** Convert a normalized per-step `AgentUsage` (where `inputTokens` already excludes cache) into `StepTokens`. */
export function stepTokensFromUsage(u: AgentUsage, step?: number): StepTokens {
  return {
    ...(step !== undefined && { step }),
    input: u.inputTokens,
    cacheRead: u.cacheReadTokens,
    cacheWrite: u.cacheWriteTokens,
    output: u.outputTokens,
  };
}

/**
 * Whether `step` missed the cache: a healthy cached turn reads nearly the whole prior context from cache, so a sharp
 * drop in `cacheRead` relative to `before`'s context means that context was re-sent uncached.
 */
export function cacheMiss(before: StepTokens, step: StepTokens): CacheMiss | undefined {
  const context = contextOf(before);
  const missed = context - step.cacheRead;
  return missed > Math.max(MISS_TOKENS, context * MISS_SHARE)
    ? { ...(step.step !== undefined && { step: step.step }), context, cached: step.cacheRead, missed }
    : undefined;
}

/** What a run's steps add up to, or undefined when the run reported no per-step counts. */
export function stepsReport(steps: readonly StepTokens[]): StepsReport | undefined {
  if (!steps.length) return undefined;
  const misses = steps.slice(1).flatMap((step, i) => cacheMiss(steps[i]!, step) ?? []);
  return {
    steps: steps.length,
    peakContext: Math.max(...steps.map(contextOf)),
    misses,
    missedTokens: misses.reduce((sum, m) => sum + m.missed, 0),
  };
}

/**
 * A run's steps, peak context and cache misses, as a task event the evals and warm-session guard read (`usage_steps`,
 * no text, so the editor sees nothing) and a line of the host's log.
 */
export function reportSteps(report: StepsReport | undefined, onEvent: (ev: RunnerEvent) => void, log: (line: string) => void): void {
  if (!report) return;
  onEvent({ type: "log", text: "", data: { kind: "usage_steps", ...report } });
  log(`${report.steps} step${report.steps === 1 ? "" : "s"}, peak context ${report.peakContext} tokens, ` +
    `${report.misses.length} cache miss${report.misses.length === 1 ? "" : "es"}${report.misses.length ? ` (${report.missedTokens} tokens sent again uncached)` : ""}`);
}
