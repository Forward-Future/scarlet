import { availableParallelism } from "node:os";

const isCi = (env: NodeJS.ProcessEnv) => Boolean(env.CI && env.CI !== "0" && env.CI.toLowerCase() !== "false");

/**
 * Bound local Vitest worker fan-out on many-core machines so parallel test suites and coding agents do not
 * oversubscribe CPU cores or spawn dozens of forked Node processes per package. Returns undefined on CI (so
 * dedicated CI runners keep Vitest's default) and honors `SCARLET_TEST_WORKERS` or CLI `--maxWorkers`.
 */
export function vitestMaxWorkers(
  cap = 8,
  { env = process.env, cores = availableParallelism() }: { env?: NodeJS.ProcessEnv; cores?: number } = {},
): number | undefined {
  const raw = env.SCARLET_TEST_WORKERS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  if (isCi(env)) return undefined;
  return Math.min(cap, Math.max(2, Math.floor(cores / 2)));
}
