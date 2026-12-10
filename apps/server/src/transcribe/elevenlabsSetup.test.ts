import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { connectElevenLabs, elevenLabsBatchModels, elevenLabsConnectionSignal } from "./elevenlabsSetup.js";

it("reads configured versions and capabilities and preserves the previous single-version setup", () => {
  expect(elevenLabsBatchModels({
    ELEVENLABS_TRANSCRIPTION_MODELS: JSON.stringify([{ id: "recording", label: "Recording", numberFormat: true },
      { id: "general", label: "General" }]),
  })).toMatchObject({ defaultModel: "recording", models: [{ id: "recording", numberFormat: true }, { id: "general" }] });
  expect(elevenLabsBatchModels({ ELEVENLABS_TRANSCRIPTION_MODEL: "configured", ELEVENLABS_TRANSCRIPTION_MODELS: "invalid" }))
    .toMatchObject({ defaultModel: "configured", models: [{ id: "configured" }] });
});

let folder: string | undefined;
let opened: ScarletApp | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  await opened?.ctx.close();
  if (folder) rmSync(folder, { recursive: true, force: true });
});

it.runIf(process.platform !== "win32")("lets the local editor authorize with the bundled helper and a clean PATH", async () => {
  folder = mkdtempSync(join(tmpdir(), "scarlet-cloud-connection-"));
  const bin = join(folder, "bin");
  const dataDir = join(folder, "library");
  mkdirSync(bin);
  writeFileSync(join(bin, "scarlet-elevenlabs"), `#!/bin/sh
test -z "$ELEVENLABS_API_KEY" || exit 7
test "$3" = "--env-path" || exit 8
printf '%s\\n' 'ELEVENLABS_API_KEY=local-test-credential' > "$4"
`, { mode: 0o700 });
  vi.stubEnv("PATH", "");
  vi.stubEnv("ELEVENLABS_API_KEY", "parent-test-credential");
  const app = opened = createApp({ dataDir, env: { SCARLET_BIN_DIR: bin, ELEVENLABS_TRANSCRIPTION_MODEL: "recording" }, log: () => {} });
  const get = (path: string, token: string, method = "GET") =>
    app.app.request("/api/settings" + path, { method, headers: { Authorization: "Bearer " + token } });
  const editor = editorToken(app.ctx);

  expect((await get("/elevenlabs/connect", accessToken(app.ctx), "POST")).status).toBe(403);
  expect(await (await get("", editor)).json()).toMatchObject({ elevenLabsTranscription: { connection: "disconnected" } });

  const previousConnection = elevenLabsConnectionSignal(app.ctx);
  const result = await get("/elevenlabs/connect", editor, "POST");
  expect(previousConnection.aborted).toBe(true);
  const connected = elevenLabsConnectionSignal(app.ctx);
  const body = await result.text();
  expect(result.status).toBe(200);
  expect(JSON.parse(body)).toMatchObject({ connection: "browser", defaultModel: "recording", canSignIn: true });
  expect(body).not.toContain("local-test-credential");
  const credential = join(dataDir, "elevenlabs.env");
  expect(statSync(credential).mode & 0o777).toBe(0o600);
  expect(readFileSync(credential, "utf8")).toBe("ELEVENLABS_API_KEY=local-test-credential\n");

  app.ctx.repos.settings.update({ transcription: { provider: "elevenlabs" } });
  expect(await (await get("", editor)).json()).toMatchObject({
    transcriptionAvailable: true, elevenLabsTranscription: { connection: "browser" },
  });

  writeFileSync(join(bin, "scarlet-elevenlabs"), `#!/bin/sh
exit 1
`);
  expect((await get("/elevenlabs/connect", editor, "POST")).status).toBe(400);
  expect(connected.aborted).toBe(false);
  expect(readFileSync(credential, "utf8")).toBe("ELEVENLABS_API_KEY=local-test-credential\n");
  expect((await get("/elevenlabs/disconnect", accessToken(app.ctx), "POST")).status).toBe(403);
  expect((await app.app.request("/api/settings/elevenlabs/disconnect", {
    method: "POST", headers: { Authorization: "Bearer " + editor, "x-scarlet-peer": "1" },
  })).status).toBe(403);
  expect(await (await get("/elevenlabs/disconnect", editor, "POST")).json()).toMatchObject({ connection: "disconnected" });
  expect(connected.aborted).toBe(true);
  expect(existsSync(credential)).toBe(false);
  expect(await (await get("", editor)).json()).toMatchObject({ transcriptionAvailable: false });
});

it.runIf(process.platform !== "win32")("disconnects after pending sign-in and falls back to an environment credential", async () => {
  folder = mkdtempSync(join(tmpdir(), "scarlet-cloud-connection-"));
  const bin = join(folder, "bin");
  const dataDir = join(folder, "library");
  const started = join(folder, "started");
  const proceed = join(folder, "proceed");
  mkdirSync(bin);
  writeFileSync(join(bin, "elevenlabs"), `#!/bin/sh
if [ "$3" = "--help" ]; then exit 0; fi
: > "$SCARLET_TEST_STARTED"
while [ ! -f "$SCARLET_TEST_PROCEED" ]; do /bin/sleep 0.02; done
printf '%s\\n' 'ELEVENLABS_API_KEY=saved-test-credential' > "$4"
`, { mode: 0o700 });
  vi.stubEnv("PATH", bin);
  vi.stubEnv("SCARLET_TEST_STARTED", started);
  vi.stubEnv("SCARLET_TEST_PROCEED", proceed);
  const app = opened = createApp({ dataDir, env: { ELEVENLABS_API_KEY: "environment-test-credential" }, log: () => {} });
  const signingIn = connectElevenLabs(app.ctx);
  try {
    await vi.waitFor(() => expect(existsSync(started)).toBe(true));
    expect(connectElevenLabs(app.ctx)).toBe(signingIn);
    const disconnecting = app.app.request("/api/settings/elevenlabs/disconnect", {
      method: "POST", headers: { Authorization: "Bearer " + editorToken(app.ctx) },
    });
    writeFileSync(proceed, "");
    await signingIn;
    const response = await disconnecting;
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ connection: "environment" });
    expect(body).not.toContain("environment-test-credential");
    expect(existsSync(join(dataDir, "elevenlabs.env"))).toBe(false);
  } finally {
    writeFileSync(proceed, "");
    await signingIn;
  }
});
