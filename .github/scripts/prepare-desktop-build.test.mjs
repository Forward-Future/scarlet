import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("prepare-desktop-build.mjs", import.meta.url));
const read = name => JSON.parse(readFileSync(new URL("../../apps/desktop/src-tauri/" + name, import.meta.url), "utf8"));
const config = read("tauri.conf.json");
const stable = read("tauri.stable.conf.json");

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "scarlet-installer-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "apps/desktop/src-tauri");
  const dist = join(dir, config.build.frontendDist);
  mkdirSync(dir, { recursive: true });
  mkdirSync(dist, { recursive: true });
  const file = join(dir, "tauri.conf.json");
  writeFileSync(file, JSON.stringify(config));
  writeFileSync(join(dir, "tauri.stable.conf.json"), JSON.stringify(stable));
  return {
    buildRenderer: () => writeFileSync(join(dist, "index.html"), "<html></html>"),
    config: () => JSON.parse(readFileSync(file, "utf8")),
    run: channel => spawnSync(process.execPath, [script], {
      cwd, env: { ...process.env, SCARLET_RELEASE_CHANNEL: channel }, encoding: "utf8",
    }),
  };
}

test("installer steps cover each local prebuild command before skipping it", () => {
  assert.deepEqual(config.build.beforeBuildCommand.split(" && "), [
    "node scripts/build-whisper.mjs", "node scripts/build-net.mjs",
    "node scripts/build-speaker-gpu.mjs", "node scripts/stage-elevenlabs-cli.mjs",
    "pnpm --filter @scarlet/web build",
  ]);
});

test("the Mac app asks for a macOS whose WebKit can show the interface", () => {
  // The page and its styles need Safari 16.4's WebKit, which came with macOS 13.3. On 13.0 to 13.2 Scarlet installed
  // and only ever said it couldn't start.
  const [major, minor = 0] = config.bundle.macOS.minimumSystemVersion.split(".").map(Number);
  assert.ok(major > 13 || (major === 13 && minor >= 3), `minimum macOS is ${config.bundle.macOS.minimumSystemVersion}`);
});

test("the first window is fitted to the screen", () => {
  // At 1440 by 900 it reached past the bottom of a common Windows laptop's screen, with the message box under the taskbar.
  assert.equal(config.app.windows.find(window => window.label === "main").preventOverflow, true);
});

for (const workflow of ["desktop-build.yml", "linux-desktop.yml"]) {
  test(`${workflow} stages the ElevenLabs helper for the target before skipping local prebuild`, () => {
    const source = readFileSync(new URL("../workflows/" + workflow, import.meta.url), "utf8");
    const prepare = source.indexOf("node .github/scripts/prepare-desktop-build.mjs");
    assert.ok(prepare >= 0, "Installer preparation step is missing");
    assert.match(source.slice(0, prepare), /^ +run: node apps\/desktop\/scripts\/stage-elevenlabs-cli\.mjs --target \S+/m);
  });
}

for (const channel of ["stable", "early-access"]) {
  test(`${channel} reuses the built renderer and keeps the package checks and correct feed`, t => {
    const f = fixture(t);
    f.buildRenderer();
    const result = f.run(channel);
    assert.equal(result.status, 0, result.stderr);
    const expected = structuredClone(config);
    delete expected.build.beforeBuildCommand;
    if (channel === "stable") expected.plugins = { ...expected.plugins, ...stable.plugins };
    assert.deepEqual(f.config(), expected);
  });
}

test("missing renderer or unknown channel stops packaging without changing the checkout", t => {
  const f = fixture(t);
  assert.match(f.run("stable").stderr, /Missing built renderer/);
  f.buildRenderer();
  assert.match(f.run("other").stderr, /Unknown installer channel/);
  assert.deepEqual(f.config(), config);
});
