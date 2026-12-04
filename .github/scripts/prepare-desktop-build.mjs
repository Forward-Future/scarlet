// Only the disposable installer checkout is changed. Its workspace build already
// built the renderer with this channel, and separate steps built the native tools.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = "apps/desktop/src-tauri";
const file = join(dir, "tauri.conf.json");
const config = JSON.parse(readFileSync(file, "utf8"));
const channel = process.env.SCARLET_RELEASE_CHANNEL;
if (channel === "stable") {
  const stable = JSON.parse(readFileSync(join(dir, "tauri.stable.conf.json"), "utf8"));
  config.plugins = { ...config.plugins, ...stable.plugins };
} else if (channel !== "early-access") {
  throw new Error(`Unknown installer channel: ${channel}`);
}

const index = resolve(dir, config.build.frontendDist, "index.html");
if (!statSync(index, { throwIfNoEntry: false })?.size) throw new Error(`Missing built renderer: ${index}`);
delete config.build.beforeBuildCommand;
writeFileSync(file, JSON.stringify(config));
