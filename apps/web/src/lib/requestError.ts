// The startup recovery screen needs error messages before the editor or its API client loads.
import { isMissingRouteError, ScarletApiError } from "@scarlet/shared/clientTransport";

/**
 * What the editor reads when the window can't reach the engine, as while it restarts or Scarlet quits. The webview's
 * own words for that ("Load failed", "Failed to fetch") name no cause, and an engine shutting down answers with none.
 */
export const ENGINE_UNREACHABLE = "Scarlet isn’t responding right now.";

/** Workspace reads can also return a 404 for a missing version or linked computer. */
export function projectNotFound(err: unknown, id: string) {
  return isMissingRouteError(err, message => message.toLowerCase() === "project not found" || message === `project ${id} not found`);
}

/** A request that never got an answer, in the words each webview (and Node) uses for it. */
export const unanswered = (err: unknown) => err instanceof TypeError &&
  /^(Load failed|Failed to fetch|NetworkError when attempting to fetch resource\.?|The network connection was lost\.|Could not connect to the server\.|fetch failed)$/.test(err.message);

/** The desktop connection was lost, or the engine stopped accepting requests during shutdown. */
export function engineUnavailable(error: unknown): boolean {
  return error instanceof TypeError && (error.message === ENGINE_UNREACHABLE || unanswered(error))
    || error instanceof ScarletApiError && error.status === 503 && error.code === "http_error";
}

/** The files a refusal is about: those it says can't be read, so the others can go without them, or all of them when it names none. */
export function refusedFiles(error: unknown, sources: string[]) {
  const { unreadable } = (error instanceof ScarletApiError && error.details || {}) as { unreadable?: unknown };
  const named = new Set(Array.isArray(unreadable) ? unreadable : []);
  const refused = sources.filter(source => named.has(source));
  return new Set(refused.length ? refused : sources);
}

/**
 * What the editor reads when a request failed and the engine gave no reason of its own: a status line ("Internal
 * Server Error"), a page that isn't the engine's, or nothing. The request, its status and its code are in the app log.
 */
export const UNEXPLAINED = "That didn’t work. Try again.";

/** Normalise any thrown value into a user-facing message. */
export function errorMessage(err: unknown): string {
  // A 503 with nothing in it is the engine turning requests away as it shuts down. Its own refusals carry a reason.
  if (err instanceof ScarletApiError) return err.code === "http_error" ? err.status === 503 ? ENGINE_UNREACHABLE : UNEXPLAINED : err.message || UNEXPLAINED;
  if (unanswered(err)) return ENGINE_UNREACHABLE;
  if (err instanceof Error) return err.message;
  return String(err);
}
