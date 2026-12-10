import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadVerifiedFile, hostTripleOrNone, option } from "./targets.mjs";

const version = "1.17.1";
const releases = {
  "aarch64-apple-darwin": ["darwin-arm64", "41f1240017a066b424aa55702406253579f7f27a33e47f70a7a5d137a9c35cfa"],
  "x86_64-apple-darwin": ["darwin-x64", "ea0f3fba091ec4dcd777837c3e069fba1a4236384cf8b5085a958d3784979285"],
  "aarch64-unknown-linux-gnu": ["linux-arm64", "d0a5b5e0edba34a46fd587f44e2c1d5b10f1ab2e957c021ac947d7f16fa3441b"],
  "x86_64-unknown-linux-gnu": ["linux-x64", "1d30ed1911b470b8fb163759bc02b41f6332a31ef66279395ff09b9694fec94b"],
  "x86_64-pc-windows-msvc": ["win32-x64", "a997f0de7c0f7fae472a40954b26071fe99b78116a54be40549ee4ab16d7035f"],
};

async function stage(target, optional) {
  const release = releases[target];
  if (!release) throw new Error("No bundled ElevenLabs CLI for " + target);
  const [platform, digest] = release;
  const bin = fileURLToPath(new URL("../src-tauri/binaries/", import.meta.url));
  const ext = platform.startsWith("win32") ? ".exe" : "";
  const executable = join(bin, "scarlet-elevenlabs-" + target + ext);
  const licenseDir = join(bin, "elevenlabs-notices");
  const license = join(licenseDir, "elevenlabs-cli.txt");
  const receipt = join(bin, ".elevenlabs-cli-" + target);
  try {
    if (readFileSync(receipt, "utf8") === digest && statSync(executable).size > 0 && statSync(license).size > 0) return;
  } catch { /* A missing or incomplete staging directory needs a fresh copy. */ }

  mkdirSync(bin, { recursive: true });
  const temporary = mkdtempSync(join(bin, ".elevenlabs-"));
  try {
    const name = "cli-" + platform;
    const archive = join(temporary, "cli.tgz");
    const url = "https://registry.npmjs.org/@elevenlabs/" + name + "/-/" + name + "-" + version + ".tgz";
    await downloadVerifiedFile(url, archive, digest, { label: "[elevenlabs]", ...(optional && {
      attempts: 1, fetchImpl: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }),
    }) });
    const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const program = "package/elevenlabs" + ext;
    execFileSync(tar, ["-xzf", archive, "-C", temporary, program, "package/LICENSE"], { stdio: "inherit" });
    mkdirSync(licenseDir, { recursive: true });
    copyFileSync(join(temporary, "package", "LICENSE"), license);
    copyFileSync(join(temporary, program), executable);
    if (process.platform !== "win32") chmodSync(executable, 0o755);
    // Tauri's bundler signs the final macOS sidecar along with the rest of the app.
    writeFileSync(receipt, digest);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const optional = process.argv.includes("--optional");
const target = option(process.argv, "--target") ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTripleOrNone()
  ?? (process.platform === "linux" && process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : undefined);
try {
  await stage(target, optional);
} catch (error) {
  if (!optional) throw error;
  console.warn("[elevenlabs] Couldn’t stage the sign-in helper for development:", error.message);
}
