import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareDesktopUpdates, updatePlatforms } from "./prepare-desktop-updates.mjs";

test("verifies all six signed payloads and their versions before producing the public manifest", t => {
  const directory = mkdtempSync(join(tmpdir(), "scarlet-test-update-feed-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = join(directory, "test.key");
  const pub = key + ".pub";
  const run = args => execFileSync("minisign", args, { stdio: "ignore" });
  run(["-G", "-W", "-p", pub, "-s", key]);
  const version = "0.2.0";
  const repo = "Forward-Future/scarlet";
  const sign = (file, name, signedVersion) => {
    const detached = file + ".minisig";
    run(["-S", "-s", key, "-m", file, "-x", detached, "-t", `file:${name}\tversion:${signedVersion}`]);
    writeFileSync(file + ".sig", readFileSync(detached).toString("base64"));
  };
  const prepare = () => prepareDesktopUpdates(directory, version, repo, readFileSync(pub).toString("base64"));
  for (const suffix of Object.values(updatePlatforms)) {
    const name = `Scarlet-${version}-${suffix}`;
    writeFileSync(join(directory, name), name);
    sign(join(directory, name), name, version);
  }
  const msi = `Scarlet-${version}-Windows-x64.msi`;
  const path = join(directory, msi);
  sign(path, msi, "0.1.1");
  assert.throws(prepare, /does not name/);
  sign(path, msi, version);
  writeFileSync(path, "changed after signing");
  assert.throws(prepare);
  assert.equal(existsSync(join(directory, "latest.json")), false);
  writeFileSync(path, msi);
  const manifest = prepare();
  assert.deepEqual(JSON.parse(readFileSync(join(directory, "latest.json"))), manifest);
  assert.equal(manifest.version, version);
  assert.match(manifest.notes, /# Changelog/);
  for (const [target, suffix] of Object.entries(updatePlatforms)) {
    assert.equal(manifest.platforms[target].url, `https://github.com/${repo}/releases/download/v${version}/Scarlet-${version}-${suffix}`);
    assert.ok(manifest.platforms[target].signature);
  }
  assert.ok(manifest.platforms["windows-x86_64-msi"].url.endsWith(".msi"));
  assert.ok(manifest.platforms["windows-x86_64-nsis"].url.endsWith("-Setup.exe"));
  // Linux apps update from their native package format under the target they ask for by name.
  assert.deepEqual(Object.keys(manifest.platforms).filter(target => target.startsWith("linux-")), ["linux-x86_64-deb", "linux-x86_64-rpm"]);
  assert.ok(manifest.platforms["linux-x86_64-deb"].url.endsWith("-Ubuntu-24.04-amd64.deb"));
  assert.ok(manifest.platforms["linux-x86_64-rpm"].url.endsWith("-Fedora-x86_64.rpm"));

  // Per-PR fragments in changelog/ are merged into manifest.notes alongside CHANGELOG.md.
  const repoDir = mkdtempSync(join(tmpdir(), "scarlet-test-changelog-repo-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  writeFileSync(join(repoDir, "CHANGELOG.md"), "# Changelog\n\n## December 4, 2026\n\n- Base note.\n");
  mkdirSync(join(repoDir, "changelog"));
  writeFileSync(join(repoDir, "changelog", "2026-12-05-fragment.md"), "- Fragment note.\n");
  for (const suffix of Object.values(updatePlatforms)) {
    const name = `Scarlet-${version}-${suffix}`;
    sign(join(directory, name), name, version);
  }
  const withFragments = prepareDesktopUpdates(directory, version, repo, readFileSync(pub).toString("base64"), repoDir);
  assert.match(withFragments.notes, /## December 5, 2026\n\n- Fragment note\./);
  assert.match(withFragments.notes, /## December 4, 2026\n\n- Base note\./);
});

test("Ubuntu first-install instructions check the signed bytes, filename and version before apt", t => {
  const guide = readFileSync(new URL("../../docs/development.md", import.meta.url), "utf8");
  const section = guide.split("#### Verify and install Scarlet on Ubuntu")[1];
  const recipe = section.split("```bash\n")[1].split("```")[0];
  const config = JSON.parse(readFileSync(new URL("../../apps/desktop/src-tauri/tauri.stable.conf.json", import.meta.url)));
  const pinned = Buffer.from(config.plugins.updater.pubkey, "base64").toString().trim().split("\n")[1];
  assert.ok(recipe.includes(`key='${pinned}'`));

  const cwd = mkdtempSync(join(tmpdir(), "scarlet-ubuntu-install-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = args => execFileSync("minisign", args, { cwd, stdio: "ignore" });
  run(["-G", "-W", "-p", "fixture.pub", "-s", "fixture.key"]);
  const fixture = readFileSync(join(cwd, "fixture.pub"), "utf8").trim().split("\n")[1];
  const version = "0.2.0";
  const deb = `Scarlet-${version}-Ubuntu-24.04-amd64.deb`;
  const signed = (file, release) => {
    run(["-S", "-s", "fixture.key", "-m", deb, "-x", deb + ".minisig", "-t", `timestamp:1\tfile:${file}\tversion:${release}`]);
    const signature = readFileSync(join(cwd, deb + ".minisig")).toString("base64");
    writeFileSync(join(cwd, "latest.json"), JSON.stringify({ version, platforms: { "linux-x86_64-deb": { signature } } }));
  };
  // Exercise the pasted instructions with a disposable key. The only installer is a shell stub.
  const check = (accepted, key = fixture) => {
    const stub = 'sudo() { echo called; test "$#" = 3 && test "$1 $2" = "apt install" && cat "$3"; }';
    const result = spawnSync("bash", ["-c", stub + "\n" + recipe.replace(pinned, key)], { cwd, input: version + "\n", encoding: "utf8" });
    assert.equal(result.status === 0, accepted, result.stderr);
    if (accepted) assert.match(result.stdout, /called\nverified package$/);
    else assert.doesNotMatch(result.stdout, /called/);
  };
  writeFileSync(join(cwd, deb), "verified package");
  signed(deb, version);
  check(true);
  writeFileSync(join(cwd, "Scarlet-0.1.0-Ubuntu-24.04-amd64.deb"), "older download");
  check(true);
  check(false, pinned);
  writeFileSync(join(cwd, deb), "changed");
  check(false);
  signed("other.deb", version);
  check(false);
  signed(deb, "0.1.0");
  check(false);
});

test("Fedora first-install instructions check the signed bytes, filename and version before dnf", t => {
  const guide = readFileSync(new URL("../../docs/development.md", import.meta.url), "utf8");
  const section = guide.split("#### Verify and install Scarlet on Fedora")[1];
  const recipe = section.split("```bash\n")[1].split("```")[0];
  const config = JSON.parse(readFileSync(new URL("../../apps/desktop/src-tauri/tauri.stable.conf.json", import.meta.url)));
  const pinned = Buffer.from(config.plugins.updater.pubkey, "base64").toString().trim().split("\n")[1];
  assert.ok(recipe.includes(`key='${pinned}'`));

  const cwd = mkdtempSync(join(tmpdir(), "scarlet-fedora-install-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = args => execFileSync("minisign", args, { cwd, stdio: "ignore" });
  run(["-G", "-W", "-p", "fixture.pub", "-s", "fixture.key"]);
  const fixture = readFileSync(join(cwd, "fixture.pub"), "utf8").trim().split("\n")[1];
  const version = "0.2.0";
  const rpm = `Scarlet-${version}-Fedora-x86_64.rpm`;
  const signed = (file, release) => {
    run(["-S", "-s", "fixture.key", "-m", rpm, "-x", rpm + ".minisig", "-t", `timestamp:1\tfile:${file}\tversion:${release}`]);
    const signature = readFileSync(join(cwd, rpm + ".minisig")).toString("base64");
    writeFileSync(join(cwd, "latest.json"), JSON.stringify({ version, platforms: { "linux-x86_64-rpm": { signature } } }));
  };
  const check = (accepted, key = fixture) => {
    const stub = 'sudo() { echo called; test "$#" = 3 && test "$1 $2" = "dnf install" && cat "$3"; }';
    const result = spawnSync("bash", ["-c", stub + "\n" + recipe.replace(pinned, key)], { cwd, input: version + "\n", encoding: "utf8" });
    assert.equal(result.status === 0, accepted, result.stderr);
    if (accepted) assert.match(result.stdout, /called\nverified package$/);
    else assert.doesNotMatch(result.stdout, /called/);
  };
  writeFileSync(join(cwd, rpm), "verified package");
  signed(rpm, version);
  check(true);
  check(false, pinned);
  writeFileSync(join(cwd, rpm), "changed");
  check(false);
  signed("other.rpm", version);
  check(false);
  signed(rpm, "0.1.0");
  check(false);
});
