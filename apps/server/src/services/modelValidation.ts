import {
  blockingSelectedModelIssues,
  inspectSelectedModels,
  PRIMARY_PROVIDERS,
  type AgentHost,
  type AgentId,
  type SelectedModelIssue,
  type SelectedModelRole,
  type Task,
  type TaskKind,
} from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { linkedDevices } from "../devices/links.js";
import { conflict } from "../errors.js";
import { appendTaskEvent } from "./tasks.js";

/** How long since a host's last heartbeat it still counts as online (`ONLINE_WINDOW_MS` in routes/hosts.ts). */
export const HOST_ONLINE_MS = 90_000;

/** Hosts annotated with current `online` status, matching `GET /api/hosts`. */
export function hostsWithOnline(ctx: Ctx): AgentHost[] {
  const nowMs = Date.now();
  return ctx.repos.hosts.select().map((h) => ({
    ...h,
    online: Boolean(h.lastSeenAt && nowMs - Date.parse(h.lastSeenAt) < HOST_ONLINE_MS),
  })).concat(linkedDevices(ctx)?.models.hosts() ?? []);
}

/** Name this computer in error messages when linked computers are in use or the request arrived over a link. */
export function computerNameForModelStatus(ctx: Ctx, fromLinkedComputer = false): string | undefined {
  const links = linkedDevices(ctx);
  if (!links) return undefined;
  if (fromLinkedComputer) return links.name;
  // Also name this computer whenever it is actively linked with at least one peer, so remote editors always see where.
  const hasPeer = ctx.db.prepare("SELECT 1 FROM device_peers WHERE removed = 0 LIMIT 1").get();
  return hasPeer ? links.name : undefined;
}

const HELPER_CHECK_KINDS = new Set<TaskKind>(["edit", "note", "revise", "learn_from_video"]);
const MAIN_CHECK_KINDS = new Set<TaskKind>(["edit", "note", "revise", "learn_from_video", "skill_edit", "style_guide_edit", "skill_from_change"]);

/**
 * Prevent a request from silently queueing or silently running without an explicitly selected model.
 * Only enforces once at least one online host has published its scanned providers, so hostless tests and
 * pre-scan startup remain unaffected.
 */
export function assertSelectedModelsAvailable(
  ctx: Ctx,
  input: {
    agent: AgentId;
    model?: string;
    kind: TaskKind;
    allowUnavailableHelpers?: boolean;
    fromLinkedComputer?: boolean;
    sample?: boolean;
  },
): void {
  if (input.agent === "api" || input.sample || !MAIN_CHECK_KINDS.has(input.kind)) return;
  const hosts = hostsWithOnline(ctx);
  const computerName = computerNameForModelStatus(ctx, input.fromLinkedComputer);
  const report = inspectSelectedModels({
    hosts,
    main: { agent: input.agent, ...(input.model && { model: input.model }) },
    settings: ctx.settings(),
    computerName,
  });
  if (!report.hasScannedOnlineHost) return;

  // Real desktop hosts always scan and publish every primary provider (claude, codex, gemini).
  // If only a partial single-agent worker host is online and has not reported status for an unrelated
  // provider at all, allow queuing for another host that may serve it instead of spuriously rejecting.
  const reportedIds = new Set(report.providers.map((p) => p.id));
  const hasFullPrimaryScan = PRIMARY_PROVIDERS.every((id) => reportedIds.has(id));
  const isKnownUnavailable = (issue: SelectedModelIssue): boolean =>
    Boolean(issue.agent && (reportedIds.has(issue.agent) || hasFullPrimaryScan));

  if (report.mainIssue && isKnownUnavailable(report.mainIssue)) {
    throw conflict("selected_model_unavailable", report.mainIssue.message, {
      issues: [report.mainIssue],
      computerName,
    });
  }

  if (input.allowUnavailableHelpers || !HELPER_CHECK_KINDS.has(input.kind)) return;

  const blocking = blockingSelectedModelIssues(report).filter(isKnownUnavailable);
  if (blocking.length > 0) {
    throw conflict("selected_model_unavailable", blocking.map((i) => i.message).join(" "), {
      issues: blocking,
      computerName,
    });
  }
}

/**
 * Record a visible warning event on the parent request when a helper model (Vision, Hearing, or Editing task)
 * could not run mid-task, so the editor sees why instead of a silent fallback. Deduplicated per task and message.
 */
export function recordHelperUnavailable(
  ctx: Ctx,
  asker: Task,
  role: Exclude<SelectedModelRole, "main">,
  reason: string,
): void {
  const clean = reason.trim();
  if (!clean) return;
  const existing = ctx.repos.taskEvents.list(asker.id, "conversation");
  if (existing.some((ev) => ev.type === "log" && ev.data?.warning === "model_unavailable" && ev.text.trim() === clean)) {
    return;
  }
  appendTaskEvent(ctx, asker, {
    type: "log",
    text: clean,
    data: { kind: "editor_progress", warning: "model_unavailable", role },
  });
}
