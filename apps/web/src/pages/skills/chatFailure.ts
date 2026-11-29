import { failureReason } from "../../lib/threads";

/**
 * Why a request in a skill's or a style guide's chat failed, in words the editor can act on: a run its host stopped
 * says so plainly, a reason that reads as a sentence is given, and a command, a path or a code is never shown.
 */
export function chatFailure(error: string | undefined): string {
  const quiet = /^stalled\b.*?(\d+) minutes?/.exec(error ?? "");
  if (quiet) return `Scarlet went quiet for ${quiet[1]} ${quiet[1] === "1" ? "minute" : "minutes"}, so it was stopped.`;
  if (/^timed out/.test(error ?? "")) return "Scarlet ran out of time.";
  return failureReason(error) ?? "Scarlet couldn’t finish this.";
}
