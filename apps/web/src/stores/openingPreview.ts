/**
 * Which full preview an opening project has, asked for along with the project. The player needs it as soon as it is on
 * screen, but a request made then waits behind all the others an opened project makes: 153 ms at the median and 378 at
 * p90, in six days of the installed app's log to 2026-12-16.
 *
 * It is the player's own request, sent sooner. The answer is used once, for the cut and the computer it is about, and
 * only while nothing newer is known. Otherwise the player asks, as it always did.
 */
import type { WsEvent } from "@scarlet/shared";
import type { ScarletApi } from "../lib/api";

type Previews = Awaited<ReturnType<ScarletApi["renders"]>>;

/** The player is on screen well before this. An older answer is asked for again. */
const FRESH_MS = 10_000;

let asked: { client: ScarletApi; projectId: string; at: number; answer: Promise<Previews | undefined> } | undefined;

export function askForPreviews(client: ScarletApi, projectId: string): void {
  asked = { client, projectId, at: performance.now(), answer: client.renders(projectId, { kind: "full", version: "head" }).catch(() => undefined) };
}

export function forgetPreviews(): void { asked = undefined; }

/** Drop the answer when `ev` may say something newer: about a full preview, or what one is made from. */
export function noticePreviews(ev: WsEvent): void {
  if (!asked) return;
  if (ev.type !== "render.settings.updated") {
    if (!("projectId" in ev) || ev.projectId !== asked.projectId) return;
    if (ev.type === "render.updated" ? ev.render.kind !== "full" : ev.type !== "media.updated" && ev.type !== "media.removed") return;
  }
  forgetPreviews();
}

/** The answer, once, for the cut `context` names (`fullRenderContext`). Nothing when the engine has to be asked. */
export async function takePreviews(client: ScarletApi, projectId: string, context: string): Promise<Previews | undefined> {
  const early = asked;
  if (!early || early.client !== client || early.projectId !== projectId || performance.now() - early.at > FRESH_MS) return;
  const answer = await early.answer;
  // Something else on the page may show another cut and ask first. The answer stays for the one it is about.
  if (asked !== early || answer?.fullRenderKeys?.context !== context) return;
  forgetPreviews();
  return answer;
}
