import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isRetryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function retryDelayMs(attempt, baseDelayMs, retryAfterHeader) {
  const seconds = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.round(seconds * 1000), 30_000);
  return Math.min(baseDelayMs * 2 ** (attempt - 1), 30_000);
}

function releaseNotes(repository, sha, signing, version) {
  const notes = ["Download the DMG for your Mac’s chip (Apple Silicon or Intel), the Setup EXE or MSI for Windows x64, the DEB for Ubuntu 24.04 x86-64, or the RPM for Fedora x86-64."];
  if (signing === "macos-signed") {
    notes.push("The macOS apps are signed with Developer ID and notarized by Apple. Both Windows installers are unsigned. Windows may display a publisher warning when you open either installer.");
  } else if (signing !== "true") {
    throw new Error("Expected RELEASE_SIGNING to be macos-signed or true");
  }
  notes.push(
    "If you’re using stable Scarlet 0.1.20 or earlier, quit Scarlet and install the download for your computer over your existing copy once. Your stable project library stays in place.",
    "After that, Scarlet downloads and verifies new stable releases in the background. Choose **Restart to update** when it’s ready.",
    "If you’re using Scarlet Ubuntu Preview, install this DEB over it once. Your project library stays in place, and later releases update the same way. On Ubuntu and Fedora, Scarlet asks for your password to install an update.",
  );
  const downloads = `https://github.com/${repository}/releases/download/v${version}`;
  const deb = `Scarlet-${version}-Ubuntu-24.04-amd64.deb`;
  const rpm = `Scarlet-${version}-Fedora-x86_64.rpm`;
  const ubuntuGuide = `https://github.com/${repository}/blob/${sha}/docs/development.md#verify-and-install-scarlet-on-ubuntu`;
  const fedoraGuide = `https://github.com/${repository}/blob/${sha}/docs/development.md#verify-and-install-scarlet-on-fedora`;
  const helper = "apps/desktop/scripts/Install-Scarlet-FFmpeg-macOS.sh";
  const helperLink = `[View the helper source](https://github.com/${repository}/blob/${sha}/${helper})`;
  notes.push(
    "Scarlet uses FFmpeg and FFprobe to import and export footage. If you already installed them for Early Access, you can use the same tools.",
    "**macOS.** Drag Scarlet into Applications. To install the media tools, run `bash /Applications/Scarlet.app/Contents/Resources/Install-Scarlet-FFmpeg-macOS.sh` in Terminal, then open Scarlet. " + helperLink,
    "**Windows.** Run `winget install --id Gyan.FFmpeg.Essentials --exact` in PowerShell, then run Scarlet Setup and open Scarlet from your regular Windows account.",
    `**Ubuntu.** Download [${deb}](${downloads}/${deb}) and [latest.json](${downloads}/latest.json) into the same empty folder. [Verify the signature and install Scarlet](${ubuntuGuide}) using version ${version}. This installs FFmpeg too.`,
    `**Fedora.** Enable RPM Fusion for full FFmpeg and H.264/AAC codecs, then download [${rpm}](${downloads}/${rpm}) and [latest.json](${downloads}/latest.json) into the same empty folder. [Verify the signature and install Scarlet](${fedoraGuide}) using version ${version}.`,
    "Early Access and stable Scarlet use separate project libraries. Continue opening existing Early Access projects in Scarlet Early Access.",
  );
  return notes.join("\n\n");
}

export const releaseAssetSuffixes = [
  "macOS-Apple-Silicon.dmg",
  "macOS-Intel.dmg",
  "Windows-x64-Setup.exe",
  "Windows-x64.msi",
  "Ubuntu-24.04-amd64.deb",
  "Fedora-x86_64.rpm",
  "macOS-Apple-Silicon.app.tar.gz",
  "macOS-Intel.app.tar.gz",
];

export function releaseAssetNames(version) {
  return [...releaseAssetSuffixes.map(suffix => `Scarlet-${version}-${suffix}`), "latest.json"];
}

async function localInstallers(version, directory) {
  const names = releaseAssetNames(version);
  const entries = await readdir(directory, { withFileTypes: true });
  if (entries.length !== names.length || entries.some(entry => !entry.isFile() || !names.includes(entry.name))) {
    throw new Error(`Expected exactly these release files in ${directory}: ${names.join(", ")}`);
  }
  const files = new Map();
  for (const name of names) {
    const path = join(directory, name);
    const blob = await openAsBlob(path, { type: "application/octet-stream" });
    if (!blob.size) throw new Error(`Empty installer: ${name}`);
    const hash = createHash("sha256");
    for await (const chunk of blob.stream()) hash.update(chunk);
    files.set(name, { blob, digest: `sha256:${hash.digest("hex")}` });
  }
  return files;
}

function github(repository, token, fetchImpl) {
  return async function request(path, { method = "GET", body, optional = false } = {}) {
    const upload = body instanceof Blob;
    const host = upload ? "uploads.github.com" : "api.github.com";
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
    if (body !== undefined) headers["Content-Type"] = upload ? "application/octet-stream" : "application/json";
    let response;
    try {
      response = await fetchImpl(`https://${host}/repos/${repository}${path}`, {
        method, headers, body: upload ? body : JSON.stringify(body), redirect: "error",
      });
    } catch (cause) {
      const error = new Error(`GitHub ${method} ${path} failed: ${cause?.message ?? cause}`, { cause });
      error.retryable = true;
      throw error;
    }
    if (optional && response.status === 404) return null;
    if (!response.ok) {
      const error = new Error(`GitHub ${method} ${path} returned ${response.status}: ${await response.text()}`);
      error.retryable = isRetryableStatus(response.status);
      error.retryAfter = response.headers?.get?.("retry-after") ?? null;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  };
}

async function taggedCommit(request, tag) {
  const ref = await request(`/git/ref/tags/${tag}`, { optional: true });
  if (!ref) return null;
  let object = ref.object;
  while (object.type === "tag") object = (await request(`/git/tags/${object.sha}`)).object;
  if (object.type !== "commit") throw new Error(`Tag ${tag} points to a ${object.type}, not a commit`);
  return object.sha;
}

function newerStableTag(candidate, tag) {
  if (!candidate.startsWith("v") || !stableVersion.test(candidate.slice(1))) return false;
  const current = tag.slice(1).split(".").map(BigInt);
  for (const [index, part] of candidate.slice(1).split(".").map(BigInt).entries()) {
    if (part !== current[index]) return part > current[index];
  }
  return false;
}

async function releaseState(request, tag) {
  // Listing authenticated releases also finds unpublished drafts, including those without a public tag URL.
  let match;
  let newerPublished = false;
  for (let page = 1; ; page++) {
    const releases = await request(`/releases?per_page=100&page=${page}`);
    for (const release of releases) {
      if (!release.draft && !release.prerelease && newerStableTag(release.tag_name, tag)) newerPublished = true;
      if (release.tag_name !== tag) continue;
      if (match) throw new Error(`Multiple releases claim ${tag}`);
      match = release;
    }
    if (releases.length < 100) return { match, newerPublished };
  }
}

async function inspectRelease(request, release, files) {
  const assets = await request(`/releases/${release.id}/assets?per_page=100`);
  const found = new Set();
  const interrupted = [];
  for (const asset of assets) {
    const file = files.get(asset.name);
    if (!file || found.has(asset.name)) throw new Error(`Unexpected or duplicate release asset: ${asset.name}`);
    found.add(asset.name);
    // GitHub can leave an empty "starter" asset after an interrupted upload. Only remove that placeholder in a draft.
    if (release.draft && asset.state === "starter" && asset.size === 0) interrupted.push(asset);
    else if (asset.state !== "uploaded" || asset.size !== file.blob.size || asset.digest !== file.digest) {
      throw new Error(`Release asset does not match this build: ${asset.name}`);
    }
  }
  const missing = [...files.keys()].filter(name => !found.has(name));
  return { missing, interrupted };
}

async function publishOnce({ files, request, tag, name, notes, sha }) {
  const original = await taggedCommit(request, tag);
  if (original && original !== sha) throw new Error(`Tag ${tag} points to ${original}, expected ${sha}`);
  const { match, newerPublished } = await releaseState(request, tag);
  let release = match;
  if (release && (release.prerelease || (release.draft ? release.target_commitish !== sha : original !== sha))) {
    throw new Error(`Existing release ${tag} does not belong to this stable build of ${sha}`);
  }
  if (!release) {
    release = await request("/releases", { method: "POST", body: {
      tag_name: tag, target_commitish: sha, name,
      body: notes,
      draft: true, prerelease: false,
    } });
  }
  const { missing, interrupted } = await inspectRelease(request, release, files);
  if (release.draft) {
    // Create the draft before the tag so an interrupted run can identify its own work.
    const target = await taggedCommit(request, tag);
    if (target && target !== sha) throw new Error(`Tag ${tag} points to ${target}, expected ${sha}`);
    if (!target) await request("/git/refs", { method: "POST", body: { ref: `refs/tags/${tag}`, sha } });
    for (const asset of interrupted) {
      await request(`/releases/assets/${asset.id}`, { method: "DELETE" });
      missing.push(asset.name);
    }
    for (const assetName of missing) {
      await request(`/releases/${release.id}/assets?name=${encodeURIComponent(assetName)}`, { method: "POST", body: files.get(assetName).blob });
    }
    const checked = await inspectRelease(request, release, files);
    if (checked.missing.length || checked.interrupted.length) throw new Error(`Incomplete uploads for ${tag}`);
    if (await taggedCommit(request, tag) !== sha) throw new Error(`Tag ${tag} changed during upload`);
    // The shared publish lock covers the listing above through this write. A slower
    // build or a retry may publish its own downloads but must never roll back the feed.
    release = await request(`/releases/${release.id}`, { method: "PATCH", body: { draft: false, make_latest: newerPublished ? "false" : "true" } });
  } else if (missing.length) {
    throw new Error(`Published release ${tag} is missing ${missing.join(", ")}`);
  }
  if (release.draft || release.prerelease || release.tag_name !== tag) throw new Error(`Failed to publish stable release ${tag}`);
  return release.html_url;
}

export async function publishDesktopRelease({
  version,
  directory,
  repository,
  sha,
  token,
  signing,
  fetchImpl = fetch,
  maxAttempts = 4,
  retryDelayMs: baseDelayMs = 1500,
  sleep = defaultSleep,
  log = console.warn,
}) {
  if (!stableVersion.test(version) || !directory || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
      !/^[a-f0-9]{40}$/.test(sha) || !token) {
    throw new Error("Expected a stable major.minor.patch, installer directory, GITHUB_REPOSITORY, full GITHUB_SHA and GH_TOKEN");
  }
  const files = await localInstallers(version, directory);
  const request = github(repository, token, fetchImpl);
  const tag = `v${version}`;
  const notes = releaseNotes(repository, sha, signing, version);
  const name = `Scarlet ${version}`;
  // Re-running the full idempotent state check recovers cleanly from transient GitHub 5xx/429/network errors,
  // including deleting empty "starter" placeholders left behind by an interrupted upload.
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await publishOnce({ files, request, tag, name, notes, sha });
    } catch (error) {
      if (!error?.retryable || attempt === maxAttempts) throw error;
      const delay = retryDelayMs(attempt, baseDelayMs, error.retryAfter);
      log(`[publish] attempt ${attempt}/${maxAttempts} failed (${error.message.split("\n")[0]}); retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [version, directory] = process.argv.slice(2);
  try {
    if (process.argv.length !== 4) throw new Error("Usage: publish-desktop-release.mjs <version> <installer-directory>");
    console.log(await publishDesktopRelease({ version, directory, repository: process.env.GITHUB_REPOSITORY,
      sha: process.env.GITHUB_SHA, token: process.env.GH_TOKEN,
      signing: process.env.RELEASE_SIGNING }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
