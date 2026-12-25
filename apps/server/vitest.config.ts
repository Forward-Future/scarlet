import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../test/vitestWorkers.mts";

// The shipped skills and the record of retired ones are compiled from skills/ (src/bundledSkills.ts, not in git). Build
// them before any test, so a checkout that hasn't run a full build never tests against an old copy.
execFileSync(process.execPath, [fileURLToPath(new URL("./scripts/gen-skills.mjs", import.meta.url))], { stdio: "ignore" });

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // These long files would each hold a full run on one worker. A full run spreads them over their part files
    // instead; named on the command line, each runs whole on its own.
    exclude: [...configDefaults.exclude, ...["workspace", "devices/linkedDevices"].map(file =>
      process.argv.some(arg => arg.includes(`${file.split("/").pop()}.test`)) ? `src/${file}.part*.test.ts` : `src/${file}.test.ts`)],
    maxWorkers: vitestMaxWorkers(),
    testTimeout: 90_000,
    hookTimeout: 60_000,
  },
});
