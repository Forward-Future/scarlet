// Fetch the checksum-pinned Chrome for Testing headless shell that renders motion graphics.
// Every desktop package ships it as the chrome-headless-shell resource folder, so graphics render the same everywhere.
// The engine finds it through SCARLET_CHROME, which the desktop shell sets.
//
// Usage: node scripts/fetch-chrome.mjs [--target <rust triple>] [--force | --verify-only]
//        (default target: TAURI_ENV_TARGET_TRIPLE, else this machine)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadVerifiedFile, hostTriple, option, unzip } from "./targets.mjs";

// Stable 158.0.8127.107 from Chrome for Testing's last-known-good-versions-with-downloads.json.
// The sums are of the archives as downloaded from that listing on 2026-12-03.
export const CHROME_VERSION = "158.0.8127.107";
const CFT = `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}`;
export const BUILDS = {
  "aarch64-apple-darwin": { platform: "mac-arm64", sha256: "9ab7c86e4bee7ad5d0d6ae4eb7f23ebf82392cb404ed1e92664095bd152265e7" },
  "x86_64-apple-darwin": { platform: "mac-x64", sha256: "342b6f94805bc36cfd19118e34991d8416956d79189cf027c6c1fd74d75b91b7" },
  "x86_64-pc-windows-msvc": { platform: "win64", sha256: "8d16d67cab7cd6a45a90af8cb56446c02afad7e5d6f2e3741f026054607b7de8" },
  "x86_64-unknown-linux-gnu": { platform: "linux64", sha256: "a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af" },
};
/** Chrome for Testing has no build for these targets. Their packages use the system's Chrome or Chromium instead. */
export const SYSTEM_CHROME_TARGETS = ["aarch64-unknown-linux-gnu"];
export const chromeExecutable = target => target.includes("windows") ? "chrome-headless-shell.exe" : "chrome-headless-shell";

const here = dirname(fileURLToPath(import.meta.url));
const binDir = resolve(here, "../src-tauri/binaries");
// tauri.conf.json bundles this folder as the chrome-headless-shell resource on every platform.
const dest = join(binDir, "chrome-headless-shell");
const receiptFile = join(binDir, ".pinned-chrome.json");

/** The folder holds the pinned archive for this target. Signing the executables afterwards doesn't count as a change. */
export function installedChrome(target, folder = dest, receipt = receiptFile) {
  try {
    const pinned = JSON.parse(readFileSync(receipt, "utf8"));
    if (pinned.target !== target || pinned.version !== CHROME_VERSION || pinned.archive !== BUILDS[target].sha256) return false;
    const exe = statSync(join(folder, chromeExecutable(target)));
    // build.rs leaves only a README in a folder that was never fetched.
    return exe.isFile() && exe.size > 1024 * 1024 && statSync(join(folder, "LICENSE.headless_shell")).size > 0;
  } catch {
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const target = option(args, "--target") ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTriple();
  const build = BUILDS[target];
  if (!build && SYSTEM_CHROME_TARGETS.includes(target)) {
    console.log(`[chrome] Chrome for Testing has no ${target} build; Scarlet will use the installed Chrome or Chromium`);
    return;
  }
  if (!build) throw new Error(`[chrome] unsupported target ${target}`);
  if (args.includes("--verify-only")) {
    if (!installedChrome(target)) throw new Error(`Run pnpm desktop:chrome for ${target} before packaging`);
    return;
  }
  if (!args.includes("--force") && installedChrome(target)) {
    console.log(`[chrome] verified headless shell ${CHROME_VERSION} for ${target}`);
    return;
  }

  // Unpack beside the destination so the finished folder replaces the old one with a rename.
  const work = join(binDir, `.chrome-${process.pid}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    const url = `${CFT}/${build.platform}/chrome-headless-shell-${build.platform}.zip`;
    const zip = join(work, "chrome.zip");
    console.log(`[chrome] downloading ${url}`);
    await downloadVerifiedFile(url, zip, build.sha256, { label: "[chrome]" });
    const unpacked = join(work, "x");
    unzip(zip, unpacked);
    const folder = join(unpacked, `chrome-headless-shell-${build.platform}`);
    const exe = join(folder, chromeExecutable(target));
    if (!existsSync(exe) || !statSync(exe).size) throw new Error(`${chromeExecutable(target)} not found in ${url}`);
    if (!target.includes("windows") && !(statSync(exe).mode & 0o111)) throw new Error(`${exe} lost its executable bit while unpacking`);
    if (process.platform === "darwin") {
      // A download can carry a quarantine flag; the release workflow signs the folder before bundling.
      try { execFileSync("xattr", ["-cr", folder]); } catch { /* not quarantined */ }
    }
    rmSync(receiptFile, { force: true });
    rmSync(dest, { recursive: true, force: true });
    renameSync(folder, dest);
    const pending = `${receiptFile}.${process.pid}.tmp`;
    writeFileSync(pending, JSON.stringify({ target, version: CHROME_VERSION, archive: build.sha256 }));
    renameSync(pending, receiptFile);
    console.log(`[chrome] ${join(dest, chromeExecutable(target))} (${(folderSize(dest) / 1024 / 1024).toFixed(0)} MB)`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function folderSize(dir) {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    total += e.isDirectory() ? folderSize(p) : statSync(p).size;
  }
  return total;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
