import type { Task } from "./tasks.js";

/** The engine and chat use the same provider messages to decide when a request needs the editor. */
export const MODEL_RATE_LIMIT = new RegExp([
  /rate[ _-]?limit|usage limit|limit reached|hit your (?:usage )?limit|(?:5|five)-hour limit|weekly limit/,
  /quota|resource[ _-]?exhausted|\b429\b|too many requests|out of (?:credits|usage)|requires? (?:usage |extra )?credits|credit balance|exceeded your/,
  // The limit by name: one model's, or what the account may spend. Claude Code's and Codex's messages open with it.
  // Further in, the words can be a title's or a request's.
  /^\s*you(?:['’]ve)? hit your (?:[^\s·]+ ){1,4}(?:limit|cap|budget)\b/,
].map(re => re.source).join("|"), "i");

const SIGN_IN_REQUIRED = new RegExp([
  /not logged in|not signed in|signed out|please (?:run \/login|log ?in|sign in)|run (?:\w+ |opencode auth )?login\b|\/login\b|log ?in again|sign in again/,
  /invalid (?:api[ _-]?key|x-api-key|bearer|authentication)|authentication(?:_error| required| failed| error)/,
  /unauthenticated|not authenticated|unauthori[sz]ed|\b401\b/,
  /token (?:has )?(?:expired|been revoked|is invalid)|credentials? (?:are |is )?(?:missing|invalid|expired)/,
].map(re => re.source).join("|"), "i");

/** Claude Code's words when its servers are too busy to answer. They name the usage limit only to say it isn't that. */
const PROVIDER_BUSY = /temporarily limiting requests \(not your usage limit\)/i;

export type ModelAccessFailure = "agent_not_signed_in" | "rate_limited";

export function modelAccessFailure(error?: string): ModelAccessFailure | undefined {
  if (!error) return;
  if (SIGN_IN_REQUIRED.test(error)) return "agent_not_signed_in";
  if (MODEL_RATE_LIMIT.test(error) && !PROVIDER_BUSY.test(error)) return "rate_limited";
}

/**
 * Whether what ran out is the failed run's own model alone, so this other model of its provider still works. Claude Code
 * names the model then ("You've hit your Opus limit"), without its version, so another Opus isn't spared. The account's
 * own limits name none.
 */
export function limitSparesModel(failed: Pick<Task, "model" | "error">, model?: string): boolean {
  const named = /^\s*you(?:['’]ve)? hit your (\S+) limit\b/i.exec(failed.error ?? "")?.[1]?.toLowerCase();
  const names = (id = "") => !!named && id.toLowerCase().split(/[^a-z0-9]+/).includes(named);
  return !!model && names(failed.model) && !names(model);
}
