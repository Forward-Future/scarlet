import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../test/vitestWorkers.mts";

export default defineConfig({
  // Graphics are drawn by a real Chrome, which a busy computer can take minutes over: tests that take 25 s timed out at
  // 60 s, on a Windows runner on 2026-12-01 and on a Mac one on 2026-12-18.
  test: {
    maxWorkers: vitestMaxWorkers(4),
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
