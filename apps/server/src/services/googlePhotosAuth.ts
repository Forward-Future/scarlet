import { addAbortListener } from "node:events";
import type { Ctx } from "../context.js";
import { createGoogleAuth } from "./googleDriveAuth.js";

const photos = createGoogleAuth({
  provider: "photos",
  name: "Google Photos",
  scope: "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
  reconnect: "Reconnect Google Photos in Settings to choose photos and videos.",
});

export const googlePhotosStatus = photos.status;
export const startGooglePhotosAuth = (ctx: Ctx) => photos.start(ctx);
export const cancelGooglePhotosAuth = photos.cancel;
export const disconnectGooglePhotos = photos.disconnect;

export async function googlePhotosToken(ctx: Ctx, signal: AbortSignal, refresh = false): Promise<string> {
  signal.throwIfAborted();
  // A refresh belongs to the connector and may serve several downloads. Only stop this caller's wait.
  return new Promise<string>((resolve, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason));
    photos.token(ctx, refresh).then(resolve, reject).finally(() => listener[Symbol.dispose]());
  });
}
