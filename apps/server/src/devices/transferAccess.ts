import { randomUUID } from "node:crypto";
import type { BigIntStats, Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { Ctx } from "../context.js";
import { badRequest, forbidden } from "../errors.js";
import type { MediaAccess } from "../routes/mediaImportAccess.js";
import { fileIdentity, fileImportId, fileVersion, localPath } from "../services/requestedMedia.js";
import type { DeviceLinks } from "./links.js";

/** Persist with the job. A pause, retry or engine restart must never turn a path into fresh authority. */
export interface TransferApproval { pairing: string; version: string; grant?: string }

// Match Node's `Stats` millisecond formula (`sec * 1000 + nsec / 1e6`) for comparisons and pre-bigint approvals.
export function statMs(ns: bigint) {
  const rem = ns % 1_000_000_000n;
  const nsec = rem < 0n ? rem + 1_000_000_000n : rem;
  return Number((ns - nsec) / 1_000_000_000n) * 1000 + Number(nsec) / 1e6;
}

// The drive's number isn't part of it: the system gives that out anew when the computer starts or a drive is connected.
// Keep 64-bit values as strings (NTFS file IDs exceed `Number.MAX_SAFE_INTEGER`), and keep the change time since a file
// can be rewritten and get its size and modification time back.
function approvedVersion(path: string, { ino, size, mtimeNs, ctimeNs }: BigIntStats) {
  return fileImportId(JSON.stringify([path, String(ino), String(size), String(mtimeNs), String(ctimeNs)]));
}

// Approvals saved by earlier Scarlet builds hashed JS numbers (and the oldest ones included the drive's number).
function legacyVersions(path: string, { dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) {
  const legacy = { dev: Number(dev), ino: Number(ino), size: Number(size), mtimeMs: statMs(mtimeNs), ctimeMs: statMs(ctimeNs) } as Stats;
  return [
    fileImportId(JSON.stringify([path, legacy.ino, legacy.size, legacy.mtimeMs, legacy.ctimeMs])),
    fileVersion(path, legacy),
  ];
}

export function transferCheck(ctx: Ctx, peer: string, projectId: string, path: string, approval: TransferApproval) {
  const allowed = ctx.db.prepare(`SELECT 1 FROM device_peers WHERE id=? AND removed=0 AND transfer_key=?
    AND (? IS NULL OR EXISTS (SELECT 1 FROM transfer_grants WHERE id=? AND pairing=transfer_key AND project_id=? AND folder=?))`);
  const folder = dirname(path);
  const grant = approval.grant ?? null;
  return (info?: BigIntStats) => {
    if (!allowed.get(peer, approval.pairing, grant, grant, projectId, folder)) throw forbidden("Transfer access revoked.");
    if (info && (!info.isFile() || info.nlink !== 1n || ![approvedVersion(path, info), ...legacyVersions(path, info)].includes(approval.version))) {
      throw forbidden("The approved file changed. Ask the editor to approve the transfer again.");
    }
  };
}

/** Ask for the real names, never aliases supplied by the caller. Do not probe the disk until approved. */
export async function approveTransfers(links: DeviceLinks, access: MediaAccess, peer: string, projectId: string,
  sources: string[], request: AbortSignal) {
  const { ctx } = links;
  const signal = AbortSignal.any([request, ctx.shutdown]);
  const groups = new Map<string, Set<string>>();
  for (const input of sources) {
    const path = localPath(input);
    const folder = dirname(path);
    if (!groups.has(folder)) groups.set(folder, new Set());
    groups.get(folder)!.add(path);
  }
  const { pairing, destination, projectName } = await links.transferDestination(peer, projectId);
  const approvals = new Map<string, TransferApproval>();
  for (const [folder, paths] of groups) {
    const grant = () => (ctx.db.prepare("SELECT id FROM transfer_grants WHERE pairing=? AND project_id=? AND folder=?")
      .get(pairing, projectId, folder) as { id: string } | undefined)?.id;
    let permission = grant();
    const files = [...paths].map(path => basename(path));
    const decision = permission ? "folder" : await access.ask({ destination, projectName, projectId, folder, files }, signal);
    if (decision === "deny" || signal.aborted) throw forbidden("Transfer not approved.");
    for (const path of paths) {
      signal.throwIfAborted();
      const { path: canonical } = await fileIdentity(path);
      const info = await lstat(canonical, { bigint: true }).catch(() => undefined);
      if (!info?.isFile()) throw badRequest("invalid_media", "Choose a regular media file.");
      const approval = { pairing, version: approvedVersion(path, info), grant: permission };
      transferCheck(ctx, peer, projectId, path, approval)(info);
      approvals.set(path, approval);
    }
    if (decision === "folder" && !permission) {
      signal.throwIfAborted();
      ctx.db.prepare(`INSERT OR IGNORE INTO transfer_grants(id, pairing, destination, project_id, project_name, folder)
        VALUES (?, ?, ?, ?, ?, ?)`).run(randomUUID(), pairing, destination, projectId, projectName, folder);
      permission = grant();
      if (!permission) throw forbidden("Transfer access revoked.");
      for (const path of paths) approvals.get(path)!.grant = permission;
      access.changed();
    }
  }
  return approvals;
}
