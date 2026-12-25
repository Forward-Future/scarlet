import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../test/vitestWorkers.mts";

// Scoped to evals/ so package test runs (each `vitest run` inside packages/* or apps/*) never pick these up.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    maxWorkers: vitestMaxWorkers(),
    include: ["test/**/*.test.ts"],
  },
});
