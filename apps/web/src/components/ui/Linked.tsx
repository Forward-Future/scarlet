import { createContext, useContext, type MouseEvent, type ReactNode } from "react";
import { desktop } from "../../lib/desktop";
import { messageTimestamps } from "../../lib/messageTimestamps";

export interface TimestampClock {
  duration: number;
  seek(time: number): void;
}

/** The active video's clock for clickable inline timestamps in workspace prose (absent on non-project pages). */
export const TimestampClockContext = createContext<TimestampClock | undefined>(undefined);

/**
 * Plain words with in-range video timestamps turned into subtle clickable buttons that seek the player.
 * Leaves everything unchanged outside a video clock or when there are no matching clocks.
 */
export function TimestampText({ text, clock }: { text: string; clock?: TimestampClock | null }): ReactNode {
  const inherited = useContext(TimestampClockContext);
  const active = clock === undefined ? inherited : clock ?? undefined;
  if (!active || !(active.duration > 0) || !text.includes(":")) return text;
  const stamps = messageTimestamps(text, active.duration);
  if (!stamps.length) return text;
  const nodes: ReactNode[] = [];
  let from = 0;
  for (const stamp of stamps) {
    if (stamp.start > from) nodes.push(text.slice(from, stamp.start));
    nodes.push(
      <button
        key={stamp.start}
        type="button"
        className="inline-timestamp"
        aria-label={`Jump to ${stamp.text}`}
        title={`Jump to ${stamp.text}`}
        onClick={event => {
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed && selection.toString() && selection.rangeCount > 0
            && selection.getRangeAt(0).intersectsNode(event.currentTarget)) return;
          event.stopPropagation();
          // Release mouse focus so Space still plays the video, while keeping keyboard focus for Tab.
          if (event.detail) event.currentTarget.blur();
          active.seek(stamp.time);
        }}
      >{stamp.text}</button>,
    );
    from = stamp.start + stamp.text.length;
  }
  if (from < text.length) nodes.push(text.slice(from));
  return nodes;
}

/**
 * A web address in Scarlet's words, written out or as a Markdown link, which is how a model often writes one. A
 * Markdown link's address keeps a pair of brackets of its own, as in a Wikipedia title. One written out ends at a
 * backtick or an em dash. An en dash or an apostrophe inside it can be its own, as in a title too.
 */
const link = /\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|https?:\/\/[^\s<>"”’`—]+/g;

/** The address as it reads in a sentence: no scheme, and short enough to leave the sentence its room. */
function addressLabel(url: string) {
  const plain = url.replace(/^https?:\/\/(?:www\.)?/i, "").replace(/\/$/, "");
  return plain.length > 44 ? `${plain.slice(0, 43)}…` : plain;
}

function decodeSegment(segment: string): string {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

function trimLabel(text: string, max = 30): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/**
 * A short, human-readable label for an inline link (e.g. "Yahoo Finance · BTC-USD" or "YouTube") when compact mode is
 * used. The full URL stays on the link's hover title.
 */
export function shortLinkLabel(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return addressLabel(url); }
  const host = parsed.hostname.toLowerCase().replace(/^(?:www|m)\./, "");
  const segments = parsed.pathname.split("/").filter(Boolean).map(decodeSegment);

  if (host === "finance.yahoo.com") {
    const quoteIdx = segments.indexOf("quote");
    const symbol = quoteIdx >= 0 ? segments[quoteIdx + 1] : undefined;
    return symbol ? `Yahoo Finance · ${trimLabel(symbol, 18)}` : "Yahoo Finance";
  }
  if (host === "google.com" && segments[0] === "finance") {
    const quoteIdx = segments.indexOf("quote");
    const rawSymbol = quoteIdx >= 0 ? segments[quoteIdx + 1] : undefined;
    const symbol = rawSymbol?.split(":")[0];
    return symbol ? `Google Finance · ${trimLabel(symbol, 18)}` : "Google Finance";
  }
  if (host === "x.com" || host === "twitter.com") {
    const first = segments[0];
    if (first && !/^(?:i|home|explore|search|intent|hashtag|share)$/i.test(first)) {
      return `X · @${trimLabel(first.replace(/^@/, ""), 20)}`;
    }
    return "X";
  }
  if (host === "youtube.com" || host === "youtu.be") return "YouTube";
  if (host.endsWith(".wikipedia.org") || host === "wikipedia.org") {
    const wikiIdx = segments.indexOf("wiki");
    const title = wikiIdx >= 0 ? segments[wikiIdx + 1]?.replace(/_/g, " ") : undefined;
    return title ? `Wikipedia · ${trimLabel(title, 26)}` : "Wikipedia";
  }
  if (host === "github.com") {
    if (segments.length >= 2) return `GitHub · ${trimLabel(`${segments[0]}/${segments[1]}`, 26)}`;
    return "GitHub";
  }
  if (host === "arxiv.org") {
    const id = (segments[0] === "abs" || segments[0] === "pdf") ? segments[1]?.replace(/\.pdf$/i, "") : undefined;
    return id ? `arXiv · ${trimLabel(id, 18)}` : "arXiv";
  }
  return host;
}

/** Scarlet's words cut into text and the addresses in them. Punctuation that ends the sentence isn't the address's. */
export function linkParts(text: string, compact = false): Array<string | { url: string; label: string }> {
  const parts: Array<string | { url: string; label: string }> = [];
  let from = 0;
  for (const match of text.matchAll(link)) {
    let url = match[2] ?? match[0];
    let end = match.index + match[0].length;
    if (!match[2]) {
      const closed = /[.,;:!?)\]*'…]+$/.exec(url)?.[0] ?? "";
      // A bracket that closes one inside the address is the address's own, as in a Wikipedia title.
      const kept = closed.startsWith(")") && url.slice(0, -closed.length).includes("(") ? 1 : 0;
      url = url.slice(0, url.length - closed.length + kept);
      end -= closed.length - kept;
    }
    if (match.index > from) parts.push(text.slice(from, match.index));
    parts.push({ url, label: match[1]?.trim() || (compact ? shortLinkLabel(url) : addressLabel(url)) });
    from = end;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

/** The same words with each address as its label: what a hover or a screen reader says. */
export const linkedText = (text: string, compact = false) =>
  linkParts(text, compact).map(part => typeof part === "string" ? part : part.label).join("");

/**
 * Strip standalone source-URL sentences and parenthetical URL asides (such as
 * "https://finance.yahoo.com/quote/BTC-USD/history and https://finance.yahoo.com/quote/NET/history." or
 * "(via https://...)") from edit card prose so ordinary cards stay clean without raw URL dumps.
 */
export function stripStandaloneUrls(text: string): string {
  const parts = linkParts(text, true);
  if (parts.every(part => typeof part === "string")) return text.trim();

  const tokenItems: Array<{ url: string; label: string }> = [];
  let tokenized = "";
  for (const part of parts) {
    if (typeof part === "string") tokenized += part;
    else {
      const idx = tokenItems.length;
      tokenItems.push(part);
      tokenized += `\uE000${idx}\uE001`;
    }
  }

  const TOKEN = /\uE000(\d+)\uE001/g;
  const TOKEN_ONE = "\uE000\\d+\uE001";
  const LINK_LIST = `(?:${TOKEN_ONE})(?:\\s*(?:,|;|·|/|&|\\band\\b)\\s*${TOKEN_ONE})*`;

  const parenRe = new RegExp(`\\s*\\(\\s*(?:(?:sources?|links?|refs?|see|via|from)\\s*:?\\s*)?${LINK_LIST}\\s*\\)`, "gi");
  const standaloneSentenceRe = new RegExp(
    `(?:^|(?<=[.!?\\n])\\s+)(?:(?:sources?|links?|refs?|see|via)\\s*:?\\s*)?${LINK_LIST}\\s*[.!?]?(?=$|\\s)`,
    "gi",
  );

  const cleaned = tokenized.replace(parenRe, "").replace(standaloneSentenceRe, "");
  return cleaned
    .replace(TOKEN, (_m, idx) => {
      const item = tokenItems[Number(idx)];
      return item ? `[${item.label}](${item.url})` : "";
    })
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Scarlet's words with the addresses in them as links that open in the browser. A press on one is the link's alone:
 * it doesn't fold or open the words it is in. Scarlet opens https pages only, so any other address stays as text.
 */
export function Linked({ text, compact = false }: { text: string; compact?: boolean }): ReactNode {
  const clock = useContext(TimestampClockContext);
  const parts = linkParts(text, compact);
  if (parts.every(part => typeof part === "string")) return clock ? <TimestampText text={text} clock={clock} /> : text;
  return parts.map((part, i) => {
    if (typeof part === "string") return clock ? <TimestampText key={i} text={part} clock={clock} /> : part;
    // An address Scarlet doesn't open still says itself whole on hover, since its label may be cut short.
    if (!/^https:\/\//i.test(part.url)) return <span key={i} title={part.url}>{part.label}</span>;
    const open = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      void desktop.openUrl(part.url).catch(() => undefined);
    };
    return <a key={i} className="said-link" href={part.url} title={part.url} onClick={open}>{part.label}</a>;
  });
}
