// Build the self-contained whisper-cli sidecars from the pinned upstream source, with the --serve mode the engine
// keeps running between readings (addServeMode, whisper-serve.h).
//
// macOS: one build, which runs on the GPU through Metal.
// Linux: portable and optimized CPU builds plus Vulkan and, on NVIDIA hosts with the toolkit, CUDA.
// Windows: the CPU build every PC can run, and a Vulkan build in binaries/whisper-gpu/ that the engine tries first.
// Vulkan runs on any recent NVIDIA, AMD or Intel GPU and needs only the driver's loader at run time. Building it
// needs the Vulkan SDK (VULKAN_SDK with Include, Lib/vulkan-1.lib and Bin/glslc.exe); GitHub's workflow installs it.
//
// GitHub builds the released installers, so there the Vulkan build is required. Anywhere else (a developer's PC, or
// the Windows main launcher, which also sets CI) a missing SDK or a failed Vulkan build costs only the GPU: this
// says so and ships the CPU build, so a PC without the SDK keeps building and updating.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, freemem, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadVerifiedFile, hostTripleOrNone } from "./targets.mjs";

const revision = "d1be6fde11ac6e0407606b4e42fe72d34add8037"; // whisper.cpp v1.9.5
const sourceHash = "645445da884df6dbd52b30f82d7be7c01d1767c938714e477e786b88d529e9f4";
const target = hostTripleOrNone();
if (!target || (process.env.TAURI_ENV_TARGET_TRIPLE && process.env.TAURI_ENV_TARGET_TRIPLE !== target)) {
  throw new Error("Build whisper-cli on the target architecture (Windows x64, macOS arm64/x64 or Linux x64/arm64).");
}
const windows = process.platform === "win32";
const linux = process.platform === "linux";
// Linux builds a portable executable and a second one for CPUs with all the required extensions.
const linuxX64 = linux && process.arch === "x64";
const linuxArm = linux && process.arch === "arm64";
const platformFlags = {
  win32: ["-A", "x64", "-DCMAKE_POLICY_DEFAULT_CMP0091=NEW", "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded"],
  darwin: ["-DCMAKE_OSX_DEPLOYMENT_TARGET=13.0", "-DGGML_METAL_EMBED_LIBRARY=ON"],
  linux: [],
}[process.platform];
// Pin both instruction sets: ggml's native-build defaults also depend on SOURCE_DATE_EPOCH.
const x64Features = ["SSE42", "AVX", "F16C", "FMA", "AVX2", "BMI2"];
const x64Flags = value => x64Features.map(feature => `-DGGML_${feature}=${value}`);
const bin = fileURLToPath(new URL("../src-tauri/binaries/", import.meta.url));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const serveHeader = fileURLToPath(new URL("./whisper-serve.h", import.meta.url));
const recipe = sha(Buffer.concat([readFileSync(fileURLToPath(import.meta.url)), readFileSync(serveHeader)]));

/**
 * `whisper-cli --serve` (whisper-serve.h): the same whisper-cli, which can also stay running with its model loaded and
 * read one request after another, each in a fresh whisper_state, as a new run would. Loading the model took most of a
 * short reading's time. Run without --serve, whisper-cli reads exactly as before. Each edit must find its place exactly
 * once, so a different whisper.cpp source stops the build instead of patching the wrong line.
 */
function addServeMode(source) {
  const edit = (file, find, replace) => {
    const path = join(source, file);
    const text = readFileSync(path, "utf8");
    const at = text.indexOf(find);
    if (at < 0 || text.indexOf(find, at + 1) >= 0) throw new Error(`whisper.cpp patch: ${file} has no single ${JSON.stringify(find.split("\n")[0])}`);
    writeFileSync(path, text.slice(0, at) + replace + text.slice(at + find.length));
  };
  copyFileSync(serveHeader, join(source, "examples/cli/whisper-serve.h"));
  const cli = "examples/cli/cli.cpp";
  edit(cli, `#include "grammar-parser.h"\n`, `#include "grammar-parser.h"\n#include "whisper-serve.h"\n`);
  edit(cli, "    bool carry_initial_prompt = false;\n", "    bool carry_initial_prompt = false;\n    bool serve                = false; // Scarlet: whisper-serve.h\n");
  edit(cli, `        else if (arg == "-f"    || arg == "--file")`,
    `        else if (                  arg == "--serve")                { params.serve = true; }\n        else if (arg == "-f"    || arg == "--file")`);
  edit(cli, "    if (params.fname_inp.empty()) {\n", "    if (params.fname_inp.empty() && !params.serve) {\n");
  edit(cli, "    for (int f = 0; f < (int) params.fname_inp.size(); ++f) {\n", `\
    // Scarlet: with --serve, each request on stdin runs the loop below as a run of its own would (whisper-serve.h).
    const whisper_params scarlet_base = params;
    scarlet_request scarlet_req;
    for (bool scarlet_first = true; params.serve ? scarlet_next_request(scarlet_req) : scarlet_first; scarlet_first = false) {
    if (params.serve) {
        params = scarlet_base;
        params.fname_inp = { scarlet_req.wav };
        params.fname_out = { scarlet_req.out };
        std::string scarlet_language = scarlet_req.language;
        params.language       = whisper_param_turn_lowercase(&scarlet_language[0]);
        params.prompt         = scarlet_req.prompt;
        params.max_context    = scarlet_req.max_context;
        params.print_progress = scarlet_req.progress;
        std::string scarlet_error;
        if (scarlet_req.wav.empty() || scarlet_req.wav == "-" || scarlet_req.out.empty() || scarlet_req.out == "-") {
            scarlet_error = "a request needs an input file and an output prefix";
        } else if (params.language != "auto" && whisper_lang_id(params.language.c_str()) == -1) {
            scarlet_error = "unknown language '" + params.language + "'";
        } else if (whisper_scarlet_reset_state(ctx, scarlet_req.dictation) != 0) {
            scarlet_error = "failed to initialize a whisper state";
        }
        if (!scarlet_error.empty()) {
            fprintf(stderr, "error: %s\\n", scarlet_error.c_str());
            scarlet_reply(scarlet_req.id, scarlet_error);
            n_failed++;
            break;
        }
    }
    for (int f = 0; f < (int) params.fname_inp.size(); ++f) {
`);
  edit(cli, "wparams.new_segment_callback           = fout_factory.print_segment_callback;",
    "wparams.new_segment_callback           = params.serve ? nullptr : fout_factory.print_segment_callback;");
  edit(cli, "        if (fout_factory.failed) {\n            n_failed++;\n        }\n    }\n", `\
        if (fout_factory.failed) {
            n_failed++;
        }
    }
        if (params.serve) {
            scarlet_reply(scarlet_req.id, n_failed > 0 ? "the input file could not be read, or its output could not be written" : "");
            if (n_failed > 0) {
                break;
            }
        }
    }
`);
  // Language detection already encoded the first window and left its cross-attention cache
  // intact. In a fresh dictation state with the same offset and context, reuse it exactly once.
  // Keep the ordinary path for footage, explicit languages and every subsequent window.
  const whisper = "src/whisper.cpp";
  edit(whisper, "    int32_t exp_n_audio_ctx = 0;", "    bool scarlet_dictation = false;\n    int32_t exp_n_audio_ctx = 0;");
  edit(whisper, "    // auto-detect language if not specified", "    bool scarlet_encoded = false;\n    // auto-detect language if not specified");
  edit(whisper, "        const auto lang_id = whisper_lang_auto_detect_internal(",
    "        scarlet_encoded = state->scarlet_dictation && params.audio_ctx == 0 && state->exp_n_audio_ctx == 0;\n        const auto lang_id = whisper_lang_auto_detect_internal(");
  edit(whisper, "        if (!whisper_encode_internal(*ctx, *state, seek, params.n_threads,",
    `        const bool reuse_first_window = scarlet_encoded && seek == 0;
        scarlet_encoded = false;
        if (!reuse_first_window && !whisper_encode_internal(*ctx, *state, seek, params.n_threads,`);
  const library = join(source, whisper);
  writeFileSync(library, readFileSync(library, "utf8") + `
// Scarlet: whisper-cli --serve reads each request in a fresh state, as a new whisper-cli run would (whisper-serve.h).
extern "C" int whisper_scarlet_reset_state(struct whisper_context * ctx, bool dictation) {
    whisper_free_state(ctx->state);
    ctx->state = whisper_init_state(ctx);
    if (ctx->state) ctx->state->scarlet_dictation = dictation;
    return ctx->state ? 0 : -1;
}
`);
}

/**
 * Windows gives a program its arguments in the computer's code page, while whisper.cpp reads the model's path as UTF-8
 * and crashes on anything else: with the library in C:\Users\José, nothing was ever transcribed. This manifest makes
 * the program's own code page UTF-8, so every path and prompt arrives as Scarlet sent it. CMake puts a .manifest source
 * into the program it builds. Windows 10 before version 1903 ignores it. whisper.cpp also turns the path into Windows'
 * 16-bit letters one for one, and crashes on an emoji or a rare Japanese name, which takes two.
 */
function takeUtf8Arguments(source) {
  writeFileSync(join(source, "examples/cli/utf8.manifest"), `\
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <application>
    <windowsSettings>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
    </windowsSettings>
  </application>
</assembly>
`);
  const lists = join(source, "examples/cli/CMakeLists.txt");
  const [before, after, ...more] = readFileSync(lists, "utf8").split("add_executable(${TARGET} cli.cpp)");
  if (after === undefined || more.length) throw new Error("whisper.cpp patch: examples/cli/CMakeLists.txt builds whisper-cli another way");
  writeFileSync(lists, `${before}add_executable(\${TARGET} cli.cpp utf8.manifest)${after}`);
  const model = join(source, "src/whisper.cpp");
  const parts = readFileSync(model, "utf8").split("std::codecvt_utf8<wchar_t>");
  if (parts.length !== 3) throw new Error("whisper.cpp patch: src/whisper.cpp opens a model another way");
  writeFileSync(model, parts.join("std::codecvt_utf8_utf16<wchar_t>"));
}

const gpuRequired = !!process.env.GITHUB_ACTIONS;
const verified = ({ output, key = recipe }) => {
  const receipt = output + ".sha256";
  return existsSync(receipt) && existsSync(output) && readFileSync(receipt, "utf8") === `${key} ${sha(readFileSync(output))}`;
};

// Keep both builds on ARMv8-A. Only the second may use the extra instructions checked in localModel.ts.
const armFlags = extensions => ["-DGGML_CPU_ARM_ARCH=armv8-a" + extensions];
const baseline = linuxX64 ? x64Flags("OFF") : linuxArm ? armFlags("") : [];
const variants = [{ name: "CPU", output: join(bin, `whisper-cli-${target}${windows ? ".exe" : ""}`), flags: baseline }];
if (linuxX64) variants.push({ name: "Haswell", output: join(bin, "whisper-cpu", "whisper-cli"), flags: x64Flags("ON") });
if (linuxArm) variants.push({ name: "ARM dot product", output: join(bin, "whisper-cpu", "whisper-cli-arm64"), flags: armFlags("+dotprod+fp16") });
// Linux desktop releases use Vulkan across GPU vendors. Source-built servers can also target the local CUDA GPU.
const linuxGpu = folder => join(bin, folder, `whisper-cli-${process.arch}`);
if (linux) {
  if (gpuRequired || spawnSync("glslc", ["--version"]).status === 0) {
    variants.push({ name: "Vulkan", output: linuxGpu("whisper-vulkan"),
      flags: [...baseline, "-DGGML_VULKAN=ON"], optional: !gpuRequired });
  }
  const nvcc = process.env.CUDACXX || (existsSync("/usr/local/cuda/bin/nvcc") ? "/usr/local/cuda/bin/nvcc" : "nvcc");
  const compiler = spawnSync(nvcc, ["--version"], { encoding: "utf8" });
  const arch = process.env.CUDAARCHS || "native";
  if (compiler.status === 0 && (process.env.CUDAARCHS || existsSync("/dev/nvidiactl") || existsSync("/dev/dxg"))) {
    variants.push({ name: "CUDA", output: linuxGpu("whisper-cuda"), key: sha(recipe + compiler.stdout + arch),
      flags: [...baseline, "-DGGML_CUDA=ON", `-DCMAKE_CUDA_COMPILER=${nvcc}`, `-DCMAKE_CUDA_ARCHITECTURES=${arch}`],
      optional: true });
  }
}
const gpu = windows && { name: "Vulkan", output: join(bin, "whisper-gpu", "whisper-cli.exe"), flags: ["-DGGML_VULKAN=ON"], optional: !gpuRequired };
if (gpu) {
  if (process.env.VULKAN_SDK) variants.push(gpu);
  else if (gpuRequired) throw new Error("Install the Vulkan SDK to build the GPU whisper-cli (VULKAN_SDK is unset).");
  else if (verified(gpu)) console.warn("[whisper] VULKAN_SDK is unset. Keeping the GPU whisper-cli this recipe built earlier.");
  else console.warn("[whisper] VULKAN_SDK is unset, so this build has no GPU whisper-cli and transcribes on the CPU.");
}

const pending = variants.filter(variant => {
  if (!verified(variant)) return true;
  console.log(`[whisper] verified ${variant.output}`);
  return false;
});

if (windows) {
  // The installer ships this folder as a resource, so it is never empty, with or without the GPU build.
  mkdirSync(join(bin, "whisper-gpu"), { recursive: true });
  writeFileSync(join(bin, "whisper-gpu", "README.txt"), "Scarlet tries the Vulkan whisper-cli in this folder before the CPU build beside the engine.\n");
}

if (pending.length) {
  // Short names: the Vulkan shader generator builds as a nested project, deep enough to pass Windows’ 260-character path limit.
  const work = mkdtempSync(join(tmpdir(), "swb-"));
  try {
    const archive = join(work, "source.tgz");
    await downloadVerifiedFile(`https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/${revision}`, archive, sourceHash, { label: "[whisper]" });
    execFileSync(windows ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar", ["-xzf", archive, "-C", work]);
    addServeMode(join(work, `whisper.cpp-${revision}`));
    if (windows) takeUtf8Arguments(join(work, `whisper.cpp-${revision}`));
    const cmake = process.env.CMAKE_COMMAND || "cmake";
    for (const [index, variant] of pending.entries()) {
      const { name, output, flags, key = recipe } = variant;
      try {
        console.log(`[whisper] building the ${name} whisper-cli`);
        const build = join(work, String(index));
        execFileSync(cmake, ["-S", join(work, `whisper.cpp-${revision}`), "-B", build, "-DCMAKE_BUILD_TYPE=Release",
          "-DBUILD_SHARED_LIBS=OFF", "-DGGML_NATIVE=OFF", "-DGGML_OPENMP=OFF", "-DWHISPER_BUILD_TESTS=OFF",
          "-DWHISPER_BUILD_EXAMPLES=ON", "-DWHISPER_BUILD_SERVER=OFF", "-DWHISPER_CURL=OFF", ...flags, ...platformFlags], { stdio: "inherit" });
        // CUDA template compilation can take several GB per compiler process.
        const jobs = linux ? Math.max(1, Math.min(12, availableParallelism(), Math.floor(freemem() / (name === "CUDA" ? 3e9 : 1.5e9)))) : 4;
        execFileSync(cmake, ["--build", build, "--config", "Release", "--target", "whisper-cli", "--parallel", String(jobs)], { stdio: "inherit" });
        mkdirSync(dirname(output), { recursive: true });
        copyFileSync(windows ? join(build, "bin/Release/whisper-cli.exe") : join(build, "bin/whisper-cli"), output);
        if (!windows) chmodSync(output, 0o755);
        // A Linux builder may lack the extensions used by the optimized executable.
        // A Windows runner can lack the Vulkan loader needed to start the GPU program.
        if (name === "CPU" || (name === "Vulkan" && existsSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "vulkan-1.dll")))) {
          execFileSync(output, ["--help"], { stdio: "ignore" });
          // The engine keeps a whisper-cli running with --serve (whisper-serve.h): this one must know the option.
          if (spawnSync(output, ["--serve", "-m", join(work, "no-model.bin")], { input: "", encoding: "utf8" }).stderr?.includes("unknown argument")) {
            throw new Error("The whisper-cli just built has no --serve.");
          }
        }
        // takeUtf8Arguments: only a whisper-cli that opened this file can say it is no model. Both Windows builds have
        // the same source, and this one starts on every PC. Checked where the released installers are built: a
        // developer's older Windows 10 ignores the manifest and must keep building.
        if (windows && name === "CPU" && process.env.GITHUB_ACTIONS) {
          const model = join(work, "José 田中 🎬.bin");
          writeFileSync(model, "not a model");
          if (!spawnSync(output, ["--serve", "-m", model], { input: "", encoding: "utf8" }).stderr?.includes("bad magic")) {
            throw new Error("The whisper-cli just built can't open a model whose path has an accented or non-Latin letter or an emoji.");
          }
        }
        writeFileSync(output + ".sha256", `${key} ${sha(readFileSync(output))}`);
      } catch (error) {
        if (!variant.optional) throw error;
        console.warn(`[whisper] Optional ${name} build failed: ${error.message}`);
      }
    }
  } finally {
    // A compiler or a virus scanner can still hold a file. A folder left in the temp directory is no reason to stop.
    try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); }
    catch { console.warn(`[whisper] left ${work} behind`); }
  }
}

// Server updates copy the previous release's cache. Do not ship a stale build.
if (linux) for (const folder of ["whisper-cuda", "whisper-vulkan"]) {
  const output = linuxGpu(folder);
  if (variants.some(variant => variant.output === output && verified(variant))) continue;
  rmSync(output, { force: true });
  rmSync(output + ".sha256", { force: true });
}

if (gpu && !verified(gpu)) {
  // This build has no GPU program. An empty file takes its place: the engine skips an empty program, and the
  // installer writes it over the GPU program of an earlier update, which an update would otherwise leave installed.
  if (statSync(gpu.output, { throwIfNoEntry: false })?.size) console.warn("[whisper] removed a GPU whisper-cli that is not a verified build of this recipe.");
  rmSync(gpu.output + ".sha256", { force: true });
  writeFileSync(gpu.output, "");
}
