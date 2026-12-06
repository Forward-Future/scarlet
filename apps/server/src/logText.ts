import { randomUUID } from "node:crypto";
import { humanDuration, throttledLog } from "@scarlet/shared";

export { clipLogLine as clip, humanDuration, throttledLog } from "@scarlet/shared";

/** Time since an ISO timestamp, for log lines. Empty when it is missing or unreadable. */
export function since(iso: string | null | undefined, now = Date.now()): string {
  const start = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(start) ? humanDuration(now - start) : "";
}

export const REQUEST_ID_HEADER = "x-scarlet-request-id";
const requestIds = new WeakMap<Request, string>();

export function requestLogId(request: Request): string {
  const claimed = request.headers.get(REQUEST_ID_HEADER);
  if (claimed && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(claimed)) return claimed;
  let id = requestIds.get(request);
  if (!id) requestIds.set(request, id = randomUUID());
  return id;
}

/** Only opaque engine-generated identifiers belong in shareable diagnostics. */
export function logId(id: string): string {
  return /^(?:(?:tsk|med|prj|rnd|chg|host)_[a-z0-9]{12}|chg_[a-f0-9]{64}_(?:applied|review))$/.test(id) ? id : "unknown";
}

/** A `throttledLog` for each engine context, made on first use: `const failures = throttledPerCtx(); failures(ctx)(key, line)`. */
export function throttledPerCtx() {
  const logs = new WeakMap<object, ReturnType<typeof throttledLog>>();
  return (ctx: { log(line: string): void }) => {
    let log = logs.get(ctx);
    if (!log) logs.set(ctx, log = throttledLog(line => ctx.log(line)));
    return log;
  };
}
