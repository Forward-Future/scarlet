import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../test/vitestWorkers.mts";

export default defineConfig({
  // A property test tries hundreds of made-up timelines. A busy Windows runner took longer than the usual 5 s over one.
  test: { maxWorkers: vitestMaxWorkers(), testTimeout: 30_000 },
});
