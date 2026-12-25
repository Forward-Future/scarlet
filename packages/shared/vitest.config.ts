import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../test/vitestWorkers.mts";

export default defineConfig({
  test: {
    maxWorkers: vitestMaxWorkers(),
  },
});
