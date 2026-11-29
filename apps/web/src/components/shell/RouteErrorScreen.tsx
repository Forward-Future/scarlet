/**
 * What the window shows when a page breaks while drawing, in place of a blank window: what broke, Reload, and a
 * report of it that carries the error on screen.
 */
import { useEffect } from "react";
import { isRouteErrorResponse, useRouteError } from "react-router-dom";
import { appLog, errorName, withoutAddresses } from "../../lib/appLog";
import { ReportLink } from "./ReportLink";

export function describeRouteError(error: unknown): string {
  if (isRouteErrorResponse(error)) return `${error.status} ${error.statusText}`.trim();
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

export function RouteErrorScreen() {
  const error = useRouteError();
  const message = describeRouteError(error);
  useEffect(() => {
    const stack = error instanceof Error ? (error.stack ?? "").split("\n").slice(0, 6).join(" | ") : message;
    appLog("error", "page-crash", { name: errorName(error), error: withoutAddresses(stack).slice(0, 2000), path: location.pathname }, { level: "error" });
  }, [error, message]);

  return (
    <main className="relative h-full grid place-items-center p-6">
      {/* The window has no title bar of its own on the Mac: this strip moves it. */}
      <div className="absolute inset-x-0 top-0 h-[54px]" data-tauri-drag-region="deep" aria-hidden />
      <section className="max-w-lg space-y-3">
        <h1 className="text-lg font-semibold">Something went wrong</h1>
        <p className="text-muted">Scarlet hit a problem showing this page. Reloading usually fixes it, and a report helps us fix it for good.</p>
        <p className="font-mono text-[12px] text-dim whitespace-pre-wrap break-words select-text" data-log-private>{message}</p>
        <div className="flex flex-wrap gap-2">
          <ReportLink className="btn-primary" label="Report this problem" about={`Something went wrong: ${message}`} />
          <button className="btn-ghost" onClick={() => window.location.reload()}>Reload</button>
        </div>
      </section>
    </main>
  );
}
