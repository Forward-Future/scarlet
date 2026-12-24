import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { googleDriveStatus, googleDriveToken, startGoogleDriveAuth } from "./googleDriveAuth.js";
import { cancelGooglePhotosAuth, disconnectGooglePhotos, googlePhotosStatus, googlePhotosToken, startGooglePhotosAuth } from "./googlePhotosAuth.js";

const scope = "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";
const browser = globalThis.fetch;
let app: ScarletApp;
let directory: string;
let post: (form: URLSearchParams) => Response | Promise<Response>;
let requests: URLSearchParams[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-photos-auth-"));
  app = createApp({
    dataDir: directory, skillsSeedDir: join(directory, "empty-seed"),
    env: { SCARLET_GOOGLE_DRIVE_CLIENT_ID: "desktop-client", SCARLET_GOOGLE_DRIVE_CLIENT_SECRET: "private-client-secret" },
  });
  requests = [];
  post = () => Response.json({ access_token: "photos-access", refresh_token: "photos-refresh", expires_in: 3600, scope });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url !== "https://oauth2.googleapis.com/token") throw new Error("Unexpected external request");
    const form = new URLSearchParams(init.body?.toString());
    requests.push(form);
    return post(form);
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await app.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

async function start() {
  const { authUrl } = await startGooglePhotosAuth(app.ctx);
  const params = new URL(authUrl).searchParams;
  const redirect = new URL(params.get("redirect_uri")!);
  const callback = async () => (await browser(`${redirect}?state=${params.get("state")}&code=private-code`)).text();
  return { params, redirect, callback };
}

it("signs in for selected media only, without Drive, email or a file selection in the callback", async () => {
  const { ctx } = app;
  const { params, redirect, callback } = await start();
  expect(redirect.hostname).toBe("127.0.0.1");
  expect(params.get("scope")).toBe(scope);
  expect(params.get("include_granted_scopes")).toBe("false");
  expect(params.get("access_type")).toBe("offline");
  expect(params.has("trigger_onepick")).toBe(false);
  expect(params.has("file_ids")).toBe(false);
  expect(params.has("client_secret")).toBe(false);
  expect(params.get("code_challenge_method")).toBe("S256");
  expect((await browser(redirect + "?state=wrong&code=private-code")).status).toBe(400);
  expect(requests).toHaveLength(0);
  expect(googlePhotosStatus(ctx).connecting).toBe(true);
  expect(googleDriveStatus(ctx).connecting).toBe(false);
  expect(await callback()).toContain("Google Photos connected");
  expect(requests).toHaveLength(1);
  const form = requests[0]!;
  expect(form.get("redirect_uri")).toBe(redirect.toString());
  expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(params.get("code_challenge"));
  expect(googlePhotosStatus(ctx)).toEqual({ configured: true, connected: true, connecting: false, allowLinked: false });
  expect(googleDriveStatus(ctx).connected).toBe(false);
  expect(await googlePhotosToken(ctx, ctx.shutdown)).toBe("photos-access");
  const raw = readFileSync(join(directory, "google-photos-auth.json"), "utf8");
  expect(JSON.parse(raw).v).toBe(2);
  expect(raw + JSON.stringify(googlePhotosStatus(ctx))).not.toMatch(/photos-access|photos-refresh|private-code|private-client-secret/);
});

it("rejects any missing or broader grant, even if Google returns a token", async () => {
  for (const grant of [undefined, scope + " email", scope + " https://www.googleapis.com/auth/drive.file"]) {
    post = () => Response.json({ access_token: "wide", refresh_token: "wide", scope: grant });
    expect(await (await start()).callback()).toContain("Couldn’t connect Google Photos");
    expect(googlePhotosStatus(app.ctx).connected).toBe(false);
    await expect(googlePhotosToken(app.ctx, app.ctx.shutdown)).rejects.toMatchObject({ code: "photos_not_connected" });
  }
});

it("keeps the Drive account, its sign-in and its token independent of Photos", async () => {
  const { ctx } = app;
  const drive = new URL((await startGoogleDriveAuth(ctx)).authUrl).searchParams;
  const photos = await start();
  expect(cancelGooglePhotosAuth(ctx).connecting).toBe(false);
  expect(googleDriveStatus(ctx).connecting).toBe(true);
  expect(await photos.callback().catch(() => "closed")).toBe("closed");
  const oauth = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url.startsWith("https://www.googleapis.com/drive/v3/about?")
    ? Response.json({ user: { emailAddress: "editor@example.org" } }) : oauth(url, init));
  post = form => Response.json(form.get("code") === "drive"
    ? { scope: "https://www.googleapis.com/auth/drive.file", access_token: "drive-access", refresh_token: "drive-refresh" }
    : { scope, access_token: "photos-access", refresh_token: "photos-refresh" });
  const url = drive.get("redirect_uri") + "?state=" + drive.get("state") + "&code=drive&picked_file_ids=file1";
  expect(await (await browser(url)).text()).toContain("Google Drive connected");
  expect(await (await start()).callback()).toContain("Google Photos connected");
  expect(await googlePhotosToken(ctx, ctx.shutdown)).toBe("photos-access");
  expect(disconnectGooglePhotos(ctx).connected).toBe(false);
  expect(googleDriveStatus(ctx)).toMatchObject({ connected: true, account: "editor@example.org", pickedIds: ["file1"] });
  expect(await googleDriveToken(ctx)).toBe("drive-access");
  expect(requests).toHaveLength(2);
});

it("shares a refresh without keeping a cancelled download waiting or cancelling other downloads", async () => {
  const { ctx } = app;
  await (await start()).callback();
  const refresh = Promise.withResolvers<Response>();
  post = () => refresh.promise;
  const controller = new AbortController();
  const first = googlePhotosToken(ctx, controller.signal, true);
  const second = googlePhotosToken(ctx, ctx.shutdown, true);
  expect(requests).toHaveLength(2);
  expect(requests[1]!.get("refresh_token")).toBe("photos-refresh");
  controller.abort();
  // This rejection must happen while the refresh is still pending.
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  refresh.resolve(Response.json({ access_token: "renewed", refresh_token: "rotated" }));
  expect(await second).toBe("renewed");
  expect(await googlePhotosToken(ctx, ctx.shutdown)).toBe("renewed");
  post = () => Response.json({ access_token: "wide", scope: scope + " email" });
  await expect(googlePhotosToken(ctx, ctx.shutdown, true)).rejects.toMatchObject({ status: 401 });
  expect(requests[2]!.get("refresh_token")).toBe("rotated");
  expect(googlePhotosStatus(ctx).connected).toBe(false);
}, 3000);

it.each(["disconnect", "new sign-in"])("doesn’t let an old refresh replace the grant after a %s", async action => {
  const { ctx } = app;
  await (await start()).callback();
  const refresh = Promise.withResolvers<Response>();
  post = form => form.has("code")
    ? Response.json({ scope, access_token: "other-access", refresh_token: "other-refresh" })
    : refresh.promise;
  const waiting = googlePhotosToken(ctx, ctx.shutdown, true);
  if (action === "disconnect") disconnectGooglePhotos(ctx);
  else await (await start()).callback();
  refresh.resolve(Response.json({ access_token: "late" }));
  await expect(waiting).rejects.toMatchObject({ status: 401 });
  if (action === "disconnect") expect(googlePhotosStatus(ctx).connected).toBe(false);
  else expect(await googlePhotosToken(ctx, ctx.shutdown)).toBe("other-access");
});
