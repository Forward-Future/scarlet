import { resolvePublicHost } from "@scarlet/render";
import { badRequest } from "../errors.js";

/** The address as Chrome or yt-dlp should open it: http or https, on a host that resolves only to public addresses. */
export async function publicWebAddress(raw: string): Promise<string> {
  let url: URL;
  try { url = new URL(raw); } catch { throw badRequest("bad_url", "Give the page's full web address, starting with https://."); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw badRequest("bad_url", "Only pages on the web (http or https) can be captured.");
  try {
    await resolvePublicHost(url.hostname);
  } catch (error) {
    throw badRequest("bad_url", error instanceof Error ? error.message : "Only public pages on the web can be captured.");
  }
  return url.href;
}
