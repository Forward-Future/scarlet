import { defineConfig } from "vitest/config";

export default defineConfig({
  // Graphics are drawn by a real Chrome, which a Windows runner can take minutes over: a graphic test there timed out at
  // 60 s on 2026-12-01 while its file took four minutes.
  test: {
    testTimeout: process.platform === "win32" ? 180_000 : 60_000,
    hookTimeout: process.platform === "win32" ? 180_000 : 60_000,
  },
});
