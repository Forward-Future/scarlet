import type { ConnectorFile, ConnectorStatus } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { forbidden, notFound } from "../errors.js";
import { pastedFile, resolveGoogleDriveFile, searchGoogleDrive } from "./googleDrive.js";
import {
  cancelGoogleDriveAuth, disconnectGoogleDrive, googleDriveStatus, setGoogleDriveLinked, startGoogleDriveAuth,
} from "./googleDriveAuth.js";
import { cancelGooglePhotosAuth, disconnectGooglePhotos, googlePhotosStatus, startGooglePhotosAuth } from "./googlePhotosAuth.js";
import { approvedPhoto, finishPhotos } from "./googlePhotosPicker.js";
import type { IngestSource } from "./ingest.js";

/** A connector owns its sign-in, search and authenticated download. Projects own the resulting files. */
interface MediaConnector {
  status(ctx: Ctx): ConnectorStatus;
  connect(ctx: Ctx, link?: string): Promise<{ authUrl: string }>;
  cancel(ctx: Ctx): ConnectorStatus;
  disconnect(ctx: Ctx): ConnectorStatus;
  setLinked(ctx: Ctx, allow: boolean): ConnectorStatus;
  search(ctx: Ctx, request: { query?: string; pageToken?: string; pickedIds?: string[] }, signal: AbortSignal):
    Promise<{ files: ConnectorFile[]; nextPageToken?: string }>;
  source(ctx: Ctx, ref: Pick<ConnectorFile, "id" | "resourceKey">, importId: string, signal: AbortSignal,
    onProgress: (received: number) => void): Promise<Extract<IngestSource, { file: ConnectorFile }>>;
  partial(id: string): string;
  finished?(ctx: Ctx, sessionId: string): Promise<void>;
}

const providers = new Map<string, MediaConnector>([
  ["google-photos", {
    status: ctx => googlePhotosStatus(ctx), connect: ctx => startGooglePhotosAuth(ctx),
    cancel: ctx => cancelGooglePhotosAuth(ctx), disconnect: ctx => disconnectGooglePhotos(ctx),
    setLinked() { throw forbidden("Google Photos is available only on this computer."); },
    search() { throw forbidden("Choose files in Google Photos first."); },
    async source(ctx, ref, importId, signal, onProgress) {
      const item = await approvedPhoto(ctx, ref.resourceKey, ref.id);
      return { type: "google-photos", file: { ...item, size: 0 }, importId, signal, onProgress };
    },
    partial: id => `.photos-${id}.part`,
    finished: finishPhotos,
  }],
  ["google-drive", {
    status: ctx => googleDriveStatus(ctx), connect: (ctx, link) => startGoogleDriveAuth(ctx, link ? pastedFile(link)?.id : undefined),
    cancel: ctx => cancelGoogleDriveAuth(ctx),
    disconnect: ctx => disconnectGoogleDrive(ctx), setLinked: (ctx, allow) => setGoogleDriveLinked(ctx, allow),
    search: (ctx, request, signal) => searchGoogleDrive(ctx, request, signal),
    async source(ctx, ref, importId, signal, onProgress) {
      const file = await resolveGoogleDriveFile(ctx, ref, signal);
      return { type: "google-drive", file, importId, signal, onProgress };
    },
    partial: id => `.drive-${id}.part`,
  }],
]);

export function connector(provider: string) {
  const service = providers.get(provider);
  if (!service) throw notFound("Connector");
  return service;
}
