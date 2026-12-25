import { configDefaults, defineConfig } from "vitest/config";

const PARTED = ["graphic", "pictureClock", "nativePlan", "transitions", "render"];

export default defineConfig({
  // Graphics are drawn by a real Chrome, which a busy computer can take minutes over: tests that take 25 s timed out at
  // 60 s, on a Windows runner on 2026-12-01 and on a Mac one on 2026-12-18.
  test: {
    // These long files would each hold a full run on one worker (and pin a shard in CI). A full run spreads them over
    // their part files instead; named on the command line, each runs whole on its own.
    exclude: [...configDefaults.exclude, ...PARTED.map(file =>
      process.argv.some(arg => arg.includes(`${file}.test`)) ? `src/${file}.part*.test.ts` : `src/${file}.test.ts`)],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
