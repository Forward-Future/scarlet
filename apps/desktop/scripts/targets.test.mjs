import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { downloadVerifiedFile, fetchWithRetry, isRetryableStatus } from "./targets.mjs";

const sha256 = data => createHash("sha256").update(data).digest("hex");

test("classifies retryable HTTP statuses", () => {
  for (const code of [408, 429, 500, 502, 503, 504]) assert.equal(isRetryableStatus(code), true);
  for (const code of [200, 400, 401, 403, 404, 410]) assert.equal(isRetryableStatus(code), false);
});

test("fetchWithRetry retries transient 503, 429 (honoring Retry-After), and network failures", async () => {
  const delays = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return new Response("unavailable", { status: 503 });
    if (calls === 2) return new Response("slow down", { status: 429, headers: { "retry-after": "3" } });
    if (calls === 3) throw new TypeError("fetch failed");
    return new Response("ok", { status: 200 });
  };
  const res = await fetchWithRetry("https://example.test/file", {
    attempts: 5,
    baseDelayMs: 100,
    fetchImpl,
    sleep: async ms => { delays.push(ms); },
    log: () => {},
  });
  assert.equal(await res.text(), "ok");
  assert.equal(calls, 4);
  assert.deepEqual(delays, [100, 3000, 400]);
});

test("fetchWithRetry fails immediately on non-retryable 404 without retrying", async () => {
  let calls = 0;
  await assert.rejects(
    fetchWithRetry("https://example.test/missing", {
      attempts: 5,
      fetchImpl: async () => { calls++; return new Response("missing", { status: 404 }); },
      sleep: async () => { throw new Error("should not sleep"); },
      log: () => {},
    }),
    /download failed \(404\)/,
  );
  assert.equal(calls, 1);
});

test("downloadVerifiedFile retries transient 503 and truncated checksum mismatches, then writes verified file", async t => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-targets-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dest = join(dir, "archive.zip");
  const good = Buffer.from("verified archive contents");
  const expected = sha256(good);
  const delays = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return new Response("busy", { status: 503 });
    if (calls === 2) return new Response("truncated", { status: 200 });
    return new Response(good, { status: 200 });
  };
  await downloadVerifiedFile("https://example.test/archive.zip", dest, expected, {
    attempts: 4,
    baseDelayMs: 50,
    fetchImpl,
    sleep: async ms => { delays.push(ms); },
    log: () => {},
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [50, 100]);
  assert.deepEqual(readFileSync(dest), good);
});

test("downloadVerifiedFile removes corrupted file after exhausting retries and does not retry 404", async t => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-targets-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badDest = join(dir, "bad.zip");
  let badCalls = 0;
  await assert.rejects(
    downloadVerifiedFile("https://example.test/bad.zip", badDest, "0".repeat(64), {
      attempts: 3,
      baseDelayMs: 10,
      fetchImpl: async () => { badCalls++; return new Response("wrong bytes", { status: 200 }); },
      sleep: async () => {},
      log: () => {},
    }),
    /checksum mismatch/,
  );
  assert.equal(badCalls, 3);
  assert.equal(existsSync(badDest), false);

  const missingDest = join(dir, "missing.zip");
  let missingCalls = 0;
  await assert.rejects(
    downloadVerifiedFile("https://example.test/missing.zip", missingDest, "0".repeat(64), {
      attempts: 3,
      fetchImpl: async () => { missingCalls++; return new Response("not found", { status: 404 }); },
      sleep: async () => { throw new Error("should not sleep"); },
      log: () => {},
    }),
    /download failed \(404\)/,
  );
  assert.equal(missingCalls, 1);
  assert.equal(existsSync(missingDest), false);
});

/** CMake and Visual Studio: the program they build is standInWhisper, with the manifest its CMakeLists.txt names and the path reading of its source. */
function standInCmake() {
  const { cpSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
  const [mode, from, , build] = process.argv.slice(2);
  if (mode === "-S") {
    cpSync(`${from}/examples/cli`, build, { recursive: true });
    return cpSync(`${from}/src/whisper.cpp`, `${build}/whisper.cpp`);
  }
  const sources = /add_executable\(\$\{TARGET\} (.*)\)/.exec(readFileSync(`${from}/CMakeLists.txt`, "utf8"))[1].split(" ");
  const manifest = sources.filter(name => name.endsWith(".manifest")).map(name => readFileSync(`${from}/${name}`, "utf8")).join("");
  const codePage = /<activeCodePage [^>]*>UTF-8</.test(manifest) && !process.env.MANIFEST_LOST ? "utf8" : "latin1";
  const units = readFileSync(`${from}/whisper.cpp`, "utf8").includes("codecvt_utf8<wchar_t>") ? "single" : "pairs";
  mkdirSync(`${from}/bin/Release`, { recursive: true });
  writeFileSync(`${from}/bin/Release/whisper-cli.exe`, `#!/bin/sh\nexec "${process.execPath}" "${__dirname}/whisper.cjs" ${codePage} ${units} "$@"\n`, { mode: 0o755 });
}

/**
 * whisper-cli.exe: Windows gives it its arguments in `codePage`, and whisper.cpp reads the model's path as UTF-8 or ends.
 * Of a letter that takes two of Windows' 16-bit units it makes `units`: one it can't, unless it is told to make pairs.
 */
function standInWhisper() {
  const { existsSync } = require("node:fs");
  const [codePage, units, ...args] = process.argv.slice(2);
  if (!args.includes("-m")) return;
  const path = Buffer.from(args[args.indexOf("-m") + 1], codePage);
  if (!existsSync(path.toString(codePage))) return console.error("error: model file not found");
  try { new TextDecoder("utf-8", { fatal: true }).decode(path); }
  catch { return console.error("0xC0000409: std::range_error"); }
  if (units === "single" && /[\u{10000}-\u{10ffff}]/u.test(path.toString("utf8"))) return console.error("0xC0000409: std::range_error");
  console.error("whisper_model_load: invalid model data (bad magic)");
}

test("the Windows whisper-cli opens a model in a folder with an accented or Japanese name or an emoji", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "scarlet-whisper-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text, mode = 0o644) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text, { mode });
    return join(root, file);
  };
  const script = readFileSync(new URL("build-whisper.mjs", import.meta.url), "utf8");
  const source = `whisper.cpp-${/const revision = "(\w+)"/.exec(script)[1]}`;
  // Two of its functions open a model.
  write(`${source}/src/whisper.cpp`, "    std::wstring_convert<std::codecvt_utf8<wchar_t>> converter;\n".repeat(2) + `
    int32_t exp_n_audio_ctx = 0;
    // auto-detect language if not specified
        const auto lang_id = whisper_lang_auto_detect_internal(
        if (!whisper_encode_internal(*ctx, *state, seek, params.n_threads,
`);
  write(`${source}/examples/cli/CMakeLists.txt`, "set(TARGET whisper-cli)\nadd_executable(${TARGET} cli.cpp)\n\ninclude(DefaultTargetOptions)\n");
  // Only the lines the script looks for.
  write(`${source}/examples/cli/cli.cpp`, `#include "grammar-parser.h"
    bool carry_initial_prompt = false;
        else if (arg == "-f"    || arg == "--file")
    if (params.fname_inp.empty()) {
    for (int f = 0; f < (int) params.fname_inp.size(); ++f) {
        wparams.new_segment_callback           = fout_factory.print_segment_callback;
        if (fout_factory.failed) {
            n_failed++;
        }
    }
`);
  const archive = join(root, "source.tgz");
  execFileSync("tar", ["-czf", archive, source], { cwd: root });
  const pinned = script.replace(/const sourceHash = "\w+"/, `const sourceHash = "${sha256(readFileSync(archive))}"`);
  assert.notEqual(pinned, script); // Or it would ask GitHub.
  write("scripts/build-whisper.mjs", pinned);
  for (const name of ["targets.mjs", "whisper-serve.h"]) copyFileSync(new URL(name, import.meta.url), join(root, "scripts", name));
  write("windows.mjs", `import { readFileSync } from "node:fs";
Object.defineProperties(process, { platform: { value: "win32" }, arch: { value: "x64" } });
globalThis.fetch = async () => new Response(readFileSync(${JSON.stringify(archive)}));
`);
  mkdirSync(join(root, "Windows/System32"), { recursive: true });
  symlinkSync("/usr/bin/tar", join(root, "Windows/System32/tar.exe"));
  write("whisper.cjs", `(${standInWhisper})();`);
  const cmake = write("cmake", `#!${process.execPath}\n(${standInCmake})();`, 0o755);
  // As GitHub builds the installers, with both programs.
  const build = env => spawnSync(process.execPath, ["--import", "./windows.mjs", "scripts/build-whisper.mjs"], {
    cwd: root, encoding: "utf8",
    env: {
      PATH: process.env.PATH, TMPDIR: root, TEMP: root, SystemRoot: join(root, "Windows"), CMAKE_COMMAND: cmake,
      GITHUB_ACTIONS: "true", VULKAN_SDK: root, ...env,
    },
  });
  const built = build();
  assert.equal(built.status, 0, built.stderr);

  const [cli, gpu] = ["whisper-cli-x86_64-pc-windows-msvc.exe", "whisper-gpu/whisper-cli.exe"].map(name => join(root, "src-tauri/binaries", name));
  const opened = "whisper_model_load: invalid model data (bad magic)";
  for (const program of [cli, gpu]) {
    const said = Object.fromEntries(["ana", "José", "田中", "Edits 🎬"].map(name =>
      [name, spawnSync(program, ["--serve", "-m", write(`${name}/model.bin`, "not a model")], { encoding: "utf8" }).stderr.trim()]));
    assert.deepEqual(said, { ana: opened, José: opened, 田中: opened, "Edits 🎬": opened });
  }

  // A manifest that doesn't reach the program stops the build, so no installer ships without it.
  rmSync(`${cli}.sha256`);
  assert.match(build({ MANIFEST_LOST: "1" }).stderr, /can't open a model whose path has an accented or non-Latin letter or an emoji/);
  assert.equal(existsSync(`${cli}.sha256`), false);
  // A developer's older Windows 10 ignores it, and builds all the same.
  const older = build({ MANIFEST_LOST: "1", GITHUB_ACTIONS: "" });
  assert.equal(older.status, 0, older.stderr);
});
