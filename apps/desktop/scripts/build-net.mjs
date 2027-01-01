// Build scarlet-net, the helper that links Scarlet on the editor's computers through their own Tailscale account
// (apps/desktop/net, built on Tailscale's open-source tsnet). It needs no Tailscale app on the computer.
//
// The build fetches a pinned Go toolchain into a cache the first time, so release builds, the Windows launcher and the
// Mac updater need nothing installed beyond what they already have. SCARLET_GO points at another `go` to use instead.
// A build is kept while its receipt (this script, the helper's sources and the toolchain) matches.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadVerifiedFile, hostTripleOrNone, option, unzip } from "./targets.mjs";

const GO = "go1.27.4";
const TOOLCHAINS = {
  "darwin-arm64": ["tar.gz", "91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4"],
  "darwin-amd64": ["tar.gz", "2b799377704ef12db39bd254995d5c348c9cc8d86562ca817724390e56c38f43"],
  "linux-amd64": ["tar.gz", "7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840"],
  "linux-arm64": ["tar.gz", "3392582988a273a87ab5043ee1b2c9c17a2c3c00580bf9326c47a2e0aaaeac92"],
  "windows-amd64": ["zip", "178ab98950ac69ab25069307dc6ade79f3816e414cce95b4da166a115cde1e7e"],
};
const TARGETS = {
  "aarch64-apple-darwin": ["darwin", "arm64", ""],
  "x86_64-apple-darwin": ["darwin", "amd64", ""],
  "x86_64-unknown-linux-gnu": ["linux", "amd64", ""],
  "aarch64-unknown-linux-gnu": ["linux", "arm64", ""],
  "x86_64-pc-windows-msvc": ["windows", "amd64", ".exe"],
};

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "../net");
const bin = join(here, "../src-tauri/binaries");
const sha = value => createHash("sha256").update(value).digest("hex");

function cacheRoot() {
  if (process.platform === "darwin") return join(homedir(), "Library/Caches/scarlet-build");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData/Local"), "scarlet-build");
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "scarlet-build");
}

/**
 * The pinned toolchain for this computer, downloaded and checked once. Checkouts on one computer share it and may want it
 * at the same moment, so each unpacks a copy of its own and the first one finished stays.
 */
async function toolchain(cache) {
  if (process.env.SCARLET_GO) return process.env.SCARLET_GO;
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch];
  const host = `${process.platform === "win32" ? "windows" : process.platform}-${arch}`;
  const pinned = TOOLCHAINS[host];
  if (!pinned) throw new Error(`No Go toolchain is pinned for ${host}; set SCARLET_GO to a ${GO} go binary.`);
  const root = join(cache, GO + "-" + host);
  const go = join(root, "go/bin", process.platform === "win32" ? "go.exe" : "go");
  mkdirSync(cache, { recursive: true });
  // What a build that was stopped left behind. One under way is never a day old.
  for (const name of readdirSync(cache).filter(name => /^go.*\.partial/.test(name))) {
    const left = statSync(join(cache, name), { throwIfNoEntry: false });
    if (left && Date.now() - left.mtimeMs > 86_400_000) rmSync(join(cache, name), { recursive: true, force: true });
  }
  if (existsSync(go)) return go;
  const [kind, expected] = pinned;
  const partial = mkdtempSync(root + ".partial-");
  try {
    const archive = join(partial, `${GO}.${host}.${kind}`);
    console.log(`[net] downloading ${GO} for ${host}`);
    await downloadVerifiedFile(`https://go.dev/dl/${GO}.${host}.${kind}`, archive, expected, { label: "[net]" });
    const unpacked = join(partial, "unpacked");
    mkdirSync(unpacked);
    if (kind === "zip") unzip(archive, unpacked);
    else execFileSync("tar", ["-xzf", archive, "-C", unpacked], { stdio: "inherit" });
    try {
      renameSync(unpacked, root);
    } catch (error) {
      // Another build's copy is there, whole, and may be in use. A folder without the program is no copy.
      if (!existsSync(go)) {
        if (!existsSync(root)) throw error;
        rmSync(root, { recursive: true, force: true });
        renameSync(unpacked, root);
      }
    }
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
  return go;
}

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(go|mod|sum)$/.test(entry.name) ? [file] : [];
  }).sort();
}

/** Every Go module linked into the helper, with its license text, for Settings › About's notices. */
function notices(go, env) {
  const listed = execFileSync(go, ["list", "-deps", "-f", "{{with .Module}}{{.Path}}\t{{.Version}}\t{{.Dir}}{{end}}", "."],
    { cwd: source, env, encoding: "utf8" });
  const modules = new Map();
  for (const line of listed.split("\n")) {
    const [path, version, dir] = line.split("\t");
    if (path && dir && path !== "scarlet/net") modules.set(path, { version, dir });
  }
  const texts = new Map();
  const index = [];
  for (const [path, { version, dir }] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
    const files = readdirSync(dir).filter(name => /^(licen[cs]e|copying|notice|patents)(\.|$)/i.test(name)).sort();
    if (!files.length) throw new Error(`No license file in Go module ${path}`);
    const refs = files.map(name => {
      const text = readFileSync(join(dir, name), "utf8").replaceAll("\r\n", "\n");
      if (!texts.has(text)) texts.set(text, texts.size + 1);
      return texts.get(text);
    });
    index.push(`${path} ${version}\nhttps://pkg.go.dev/${path}\nNotice ${[...new Set(refs)].join(", ")}`);
  }
  const goLicense = readFileSync(join(dirname(dirname(go)), "LICENSE"), "utf8");
  return [`scarlet-net, built with ${GO} (Go standard library: BSD-3-Clause)`, goLicense, ...index,
    ...Array.from(texts, ([text, id]) => `--- Notice ${id} ---\n\n${text}`)].join("\n\n") + "\n";
}

async function main() {
  const triple = option(process.argv, "--target") ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTripleOrNone();
  const target = TARGETS[triple];
  if (!target) throw new Error(`Build scarlet-net for a supported desktop target (got ${triple ?? "none"}).`);
  const [goos, goarch, ext] = target;
  const out = join(bin, `scarlet-net-${triple}${ext}`);
  const receiptFile = join(bin, `.scarlet-net-${triple}.receipt`);
  const noticeFile = join(bin, "scarlet-net-notices.txt");
  const recipe = sha(JSON.stringify([triple, GO, readFileSync(fileURLToPath(import.meta.url), "utf8"),
    ...sources(source).map(file => [file.slice(source.length), sha(readFileSync(file))])]));
  const receipt = () => [recipe, sha(readFileSync(out)), sha(readFileSync(noticeFile))].join(" ");
  if (existsSync(out) && statSync(out).size > 0 && existsSync(noticeFile) && existsSync(receiptFile) &&
      readFileSync(receiptFile, "utf8").trim() === receipt()) {
    console.log(`[net] scarlet-net for ${triple} is up to date`);
    return;
  }
  const cache = cacheRoot();
  const go = await toolchain(cache);
  // Modules and build objects stay in Scarlet's own cache, not in ~/go.
  const env = { ...process.env, GOPATH: join(cache, "gopath"), GOCACHE: join(cache, "gocache"), GOTOOLCHAIN: "local",
    GOFLAGS: "-mod=readonly", CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch, ...(goos === "darwin" ? { MACOSX_DEPLOYMENT_TARGET: "13.0" } : {}) };
  mkdirSync(bin, { recursive: true });
  const partial = out + ".partial";
  console.log(`[net] building scarlet-net for ${triple}`);
  execFileSync(go, ["build", "-trimpath", "-ldflags", "-s -w -buildid=", "-o", partial, "."], { cwd: source, env, stdio: "inherit" });
  chmodSync(partial, 0o755);
  renameSync(partial, out);
  writeFileSync(noticeFile, notices(go, env));
  writeFileSync(receiptFile, receipt() + "\n");
  console.log(`[net] wrote ${out} (${(statSync(out).size / 1e6).toFixed(1)} MB)`);
}

function artifactSources() {
  const dirs = [join(source, "cmd/artifacts"), join(source, "internal/artifacts")].filter(existsSync);
  const files = dirs.flatMap(dir => sources(dir).filter(file => !file.endsWith("_test.go")));
  for (const name of ["go.mod", "go.sum"]) {
    const file = join(source, name);
    if (existsSync(file)) files.push(file);
  }
  return files.sort();
}

// Packaged builds use the signed scarlet-net beside the engine. For standalone
// MCP and source development, build just its file operations, including the Windows ACL check.
async function artifacts(test) {
  const outDir = join(here, "../../../packages/mcp/dist");
  const out = join(outDir, process.platform === "win32" ? "scarlet-artifacts.exe" : "scarlet-artifacts");
  const receiptFile = join(outDir, ".scarlet-artifacts.receipt");
  const recipe = !test ? sha(JSON.stringify([process.platform, process.arch, GO,
    readFileSync(fileURLToPath(import.meta.url), "utf8"),
    ...artifactSources().map(file => [file.slice(source.length), sha(readFileSync(file))])])) : undefined;
  const receipt = () => [recipe, sha(readFileSync(out))].join(" ");
  if (!test && existsSync(out) && statSync(out).size > 0 && existsSync(receiptFile) &&
      readFileSync(receiptFile, "utf8").trim() === receipt()) {
    console.log("[net] scarlet-artifacts is up to date");
    return;
  }
  const cache = cacheRoot();
  const go = await toolchain(cache);
  mkdirSync(outDir, { recursive: true });
  const env = { ...process.env, GOPATH: join(cache, "gopath"), GOCACHE: join(cache, "gocache"),
    GOTOOLCHAIN: "local", GOFLAGS: "-mod=readonly", CGO_ENABLED: "0" };
  if (test) {
    execFileSync(go, ["test", "./internal/artifacts"], { cwd: source, env, stdio: "inherit" });
    return;
  }
  const partial = out + ".partial";
  execFileSync(go, ["build", "-trimpath", "-ldflags", "-s -w -buildid=", "-o", partial, "./cmd/artifacts"], { cwd: source, env, stdio: "inherit" });
  if (existsSync(partial)) {
    chmodSync(partial, 0o755);
    renameSync(partial, out);
    writeFileSync(receiptFile, receipt() + "\n");
  }
}

if (process.argv.includes("--artifacts-only")) await artifacts(false);
else if (process.argv.includes("--test-artifacts")) await artifacts(true);
else await main();
