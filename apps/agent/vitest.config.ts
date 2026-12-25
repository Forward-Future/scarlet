import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../test/vitestWorkers.mts";

export default defineConfig({
  // Tests here write files and run stand-ins for the engine and the coding tools. A busy Windows runner took longer
  // than the usual 5 s over some of them.
  test: { maxWorkers: vitestMaxWorkers(), testTimeout: 30_000 },
});
