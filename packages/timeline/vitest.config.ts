import { defineConfig } from "vitest/config";

export default defineConfig({
  // A property test tries hundreds of made-up timelines. A busy Windows runner took longer than the usual 5 s over one.
  test: { testTimeout: 30_000 },
});
