import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { download, manifests, needsUpdate, stablePackage, writeManifests } from "./winget.mjs";

const home = "https://github.com/Forward-Future/scarlet";
const version = "0.1.200";
const properties = {
  publisher: "Forward Future", allUsers: "1",
  upgradeCode: "{D96DE3A0-97FE-5BD6-9F44-0303C6DC1566}",
  productCode: "{12345678-1234-5678-ABCD-123456789ABC}",
};
function release() {
  const tag = `v${version}`;
  const assets = ["Windows-x64-Setup.exe", "Windows-x64.msi", "latest.json"].map(suffix => {
    const name = `Scarlet-${version}-${suffix}`;
    return { name, size: name.length, state: "uploaded", browser_download_url: `${home}/releases/download/${tag}/${name}`,
      digest: "sha256:" + createHash("sha256").update(name).digest("hex") };
  });
  return { tag_name: tag, draft: false, prerelease: false, html_url: `${home}/releases/tag/${tag}`, assets };
}

async function scratch(t) {
  const path = await mkdtemp(join(tmpdir(), "winget-test-"));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

test("only stable, published, version-specific downloads from Scarlet are eligible", () => {
  for (const change of [{ draft: true }, { prerelease: true }, { tag_name: "v0.1.200-early-access.1" },
    { tag_name: "0.1.200" }, { tag_name: "v01.2.3" }, { html_url: "https://example.org/" }]) {
    assert.throws(() => stablePackage({ ...release(), ...change }), /stable Scarlet release/);
  }
  for (const change of [{ size: 0 }, { state: "new" }, { digest: null }, { digest: "sha256:123" },
    { browser_download_url: "https://example.org/setup" }, { name: "Scarlet-Early-Access-0.1.200-Windows-x64.msi" }]) {
    const candidate = release();
    Object.assign(candidate.assets[1], change);
    assert.throws(() => stablePackage(candidate), /invalid stable installer/);
  }
  const duplicate = release();
  duplicate.assets.push(duplicate.assets[0]);
  assert.throws(() => stablePackage(duplicate), /invalid stable installer/);
});

test("the downloaded bytes must match the published digest and size", async t => {
  const { setup } = stablePackage(release());
  const request = async () => new Response(setup.name);
  const file = await download(setup, await scratch(t), request);
  assert.equal(await readFile(file, "utf8"), setup.name);
  await assert.rejects(download(setup, await scratch(t), async () => new Response("x".repeat(setup.size))), /Invalid download/);
  await assert.rejects(download({ ...setup, size: 10 }, await scratch(t), request), /Invalid download/);
  await assert.rejects(download(setup, await scratch(t), async () => new Response(null, { status: 404 })), /Download failed/);
});

test("one package matches per-user Setup and machine-wide MSI installs, with FFmpeg", async t => {
  const pkg = stablePackage(release());
  const root = await scratch(t);
  const dir = await writeManifests(root, pkg, properties);
  assert.equal(dir, join(root, "manifests", "f", "ForwardFuture", "Scarlet", version));
  const names = await readdir(dir);
  assert.deepEqual(names.sort(), ["ForwardFuture.Scarlet.installer.yaml", "ForwardFuture.Scarlet.locale.en-US.yaml", "ForwardFuture.Scarlet.yaml"]);
  for (const name of names) {
    const text = await readFile(join(dir, name), "utf8");
    const type = text.match(/^ManifestType: (.+)$/m)[1];
    assert.ok(text.startsWith(`# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.1.28.0.schema.json`));
    assert.match(text, /^PackageIdentifier: ForwardFuture\.Scarlet$/m);
    assert.ok(text.includes("PackageVersion: " + version + "\n"));
    assert.doesNotMatch(text, /Early Access|releases\/latest|undefined/);
  }
  const installer = await readFile(join(dir, names[0]), "utf8");
  assert.match(installer, /PackageIdentifier: Gyan\.FFmpeg\.Essentials/);
  const [setup, msi] = installer.split("- Architecture: x64").slice(1);
  assert.match(setup, /InstallerType: nullsoft\s+Scope: user/);
  assert.ok(setup.includes("Upgrade: /UPDATE") && setup.includes("SilentWithProgress: /P"));
  assert.match(setup, /ProductCode: Scarlet/);
  assert.match(msi, /InstallerType: wix\s+Scope: machine/);
  assert.ok(msi.includes(properties.upgradeCode) && msi.includes(properties.productCode));
  assert.ok(setup.includes(pkg.setup.url) && setup.includes(pkg.setup.sha256));
  assert.ok(msi.includes(pkg.msi.url) && msi.includes(pkg.msi.sha256));
  for (const change of [{ allUsers: "" }, { publisher: "Unknown" }, { productCode: "bad" }, { upgradeCode: properties.productCode }]) {
    assert.throws(() => manifests(pkg, { ...properties, ...change }), /identity or scope/);
  }
});

test("scheduled updates need an accepted package, a newer stable version and no conflicting submission", async () => {
  const check = (installed, items = [], incomplete = false) => needsUpdate(version, async path => path.startsWith("search/")
    ? { items, incomplete_results: incomplete } : installed?.map(name => ({ name, type: "dir" })));
  assert.equal(await check(null), false);
  assert.equal(await check(["0.1.19", "0.1.199"]), true);
  assert.equal(await check(["0.1.199", version]), false);
  assert.equal(await check(["0.1.1000"]), false);
  assert.equal(await check(["0.1.19"], [{ state: "open", title: "Update: ForwardFuture.Scarlet to 0.1.20" }]), false);
  assert.equal(await check(["0.1.19"], [{ state: "closed", title: "Update: ForwardFuture.Scarlet to 0.1.200" }]), false);
  await assert.rejects(check(["0.1.19"], [], true), /Incomplete/);
});
