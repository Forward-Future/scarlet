import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import type { User } from "@scarlet/shared";
import type { Ctx } from "./context.js";
import { requestAttempt, requireEvidenceRequest } from "./services/taskAttempt.js";
import { askedFrom, PEER_HEADER } from "./devices/origin.js";
import { unauthorized } from "./errors.js";
import { startupFileAccess } from "./paths.js";
import { restrictWindowsAccess } from "./privateStorage.js";

/**
 * Scarlet is single-user: there is one local user, created on first start, and
 * no login. Requests still carry a bearer token so that nothing else on the
 * machine or network can drive the server; the token is handed to the desktop
 * app through its engine startup handshake.
 */
export type AppEnv = { Variables: { user: User; editor: boolean; standalone: boolean; claimWaitMs?: number } };

// -- the local user ------------------------------------------------------------

/** The local user, created on first use. Databases from multi-user versions keep their first owner. */
export function localUser(ctx: Ctx): User {
  const existing = ctx.repos.users.primary();
  if (existing) return existing;
  return ctx.repos.users.create({ name: process.env.USERNAME ?? process.env.USER ?? "You" });
}

// -- tokens -------------------------------------------------------------------

const workspaceTokens = new WeakMap<Ctx, string>();
const desktopSessions = new WeakMap<Ctx, string>();
const editorSessions = new WeakMap<Ctx, string>();

/** Only the native editor receives this engine-lifetime credential, over the startup pipe.
 * Neither the host workspace token nor the on-disk session for standalone tools grants editor access. */
export function editorToken(ctx: Ctx): string {
  const cached = editorSessions.get(ctx);
  if (cached) return cached;
  const token = "sct_" + randomBytes(32).toString("hex");
  editorSessions.set(ctx, token);
  return token;
}

function protectToken(file: string, fd: number) {
  const stat = fstatSync(fd);
  if (!stat.isFile()) throw new Error("Workspace token must be a regular file");
  if (process.platform !== "win32") {
    if (stat.mode & 0o077) fchmodSync(fd, 0o600);
    return;
  }
  restrictWindowsAccess(file, "File");
}

/** One private capability per workspace. Old account sessions and agent tokens do not grant access. */
export function accessToken(ctx: Ctx): string {
  const cached = workspaceTokens.get(ctx);
  if (cached) return cached;
  const file = ctx.paths.accessToken;
  if (!existsSync(file)) {
    // Publish a fully written file even if two engines open this workspace together.
    const tmp = file + "." + randomUUID();
    const fd = startupFileAccess("token", () => openSync(tmp, "wx", 0o600), ctx.log);
    let published: string | undefined;
    try {
      protectToken(tmp, fd);
      const token = "sct_" + randomBytes(32).toString("hex");
      writeFileSync(fd, token + "\n");
      try {
        startupFileAccess("token", () => linkSync(tmp, file), ctx.log);
      } catch (err) {
        // Some drives, such as an exFAT one, have no hard links. The copy doesn't replace another engine's token either.
        if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
        copyFileSync(tmp, file, constants.COPYFILE_EXCL);
      }
      published = token;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      closeSync(fd);
      startupFileAccess("token", () => unlinkSync(tmp), ctx.log);
    }
    // The new hard link is the same file we already protected. A racing engine reads the winner below.
    if (published) {
      // Never the token: only that this library has a new one, so agent hosts holding an old one will be refused.
      ctx.log("[engine] created this library's access token");
      workspaceTokens.set(ctx, published);
      return published;
    }
  }
  const fd = startupFileAccess("token", () => {
    if (!lstatSync(file).isFile()) throw new Error("Invalid workspace access-token file");
    return openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  }, ctx.log);
  let token: string;
  try {
    protectToken(file, fd);
    token = readFileSync(fd, "utf8").trim();
    // Without hard links, an engine starting beside this one makes the file a moment before it holds the token.
    for (let tries = 0; !token && tries < 20; tries++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      token = readFileSync(fd, "utf8").trim();
    }
  } finally {
    closeSync(fd);
  }
  if (!/^sct_[a-f0-9]{64}$/.test(token)) throw new Error("Invalid workspace access-token file");
  workspaceTokens.set(ctx, token);
  return token;
}

/** Pair the loopback port with a fresh credential valid only in this listening desktop engine. */
export function publishDesktopSession(ctx: Ctx, port: number) {
  const token = "sct_" + randomBytes(32).toString("hex");
  const file = join(ctx.paths.root, "desktop-session.json");
  const tmp = file + "." + randomUUID();
  const fd = startupFileAccess("session", () => openSync(tmp, "wx", 0o600), ctx.log);
  try {
    try {
      protectToken(tmp, fd);
      writeFileSync(fd, JSON.stringify({ port, token }) + "\n");
    } finally { closeSync(fd); }
    startupFileAccess("session", () => renameSync(tmp, file), ctx.log);
    desktopSessions.set(ctx, token);
  } finally {
    if (existsSync(tmp)) startupFileAccess("session", () => unlinkSync(tmp), ctx.log);
  }
}

/** Classify a credential only after resolveToken has authenticated it. */
export function isEditorSession(ctx: Ctx, token: string): boolean {
  return editorSessions.get(ctx) === token;
}

export function resolveToken(ctx: Ctx, token: string): User | null {
  const candidate = Buffer.from(token);
  for (const value of [accessToken(ctx), desktopSessions.get(ctx), editorSessions.get(ctx)]) {
    if (!value) continue;
    const expected = Buffer.from(value);
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return localUser(ctx);
  }
  return null;
}

/** The token in an `Authorization: Bearer …` header, or null when the header has none. */
export function bearerToken(header: string | undefined): string | null {
  return header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : null;
}

/** Hono middleware: requires a valid bearer token (or `?token=`), sets `c.var.user`. */
export function authMiddleware(ctx: Ctx): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const bearer = bearerToken(c.req.header("authorization"));
    const token = bearer ?? c.req.query("token");
    if (!token) throw unauthorized("missing bearer token");
    const user = resolveToken(ctx, token);
    if (!user) throw unauthorized("invalid token");
    c.set("user", user);
    // A headless engine has no editor: every client gets what a standalone client of the desktop gets.
    c.set("standalone", token === desktopSessions.get(ctx) || !!ctx.options.headless);
    // A run's tools name its request, so what they ask for comes from where the request did.
    const attempt = requestAttempt(c.req.raw);
    const taskId = attempt?.taskId;
    const scope = taskId ? ctx.db.prepare(`SELECT project_id AS projectId,
      json_extract(json, '$.context.fromLinkedComputer') AS linked,
      json_extract(json, '$.context.evidenceOnly') AS evidenceOnly FROM tasks WHERE id = ?`)
      .get(taskId) as { projectId: string; linked: number | null; evidenceOnly: number | null } | undefined : undefined;
    if (taskId && scope?.evidenceOnly) requireEvidenceRequest(c.req.method, c.req.path, scope.projectId, taskId);
    const linked = c.req.header(PEER_HEADER) === "1" || !!scope?.linked;
    // A media URL, a forwarded request or an agent task is never an editor action.
    c.set("editor", !linked && !attempt && bearer !== null && isEditorSession(ctx, bearer));
    await askedFrom(linked, next);
  };
}
