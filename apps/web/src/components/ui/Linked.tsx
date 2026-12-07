import type { MouseEvent, ReactNode } from "react";
import { desktop } from "../../lib/desktop";
import { Icon } from "./primitives";

/**
 * A web address in Scarlet's words, written out or as a Markdown link, which is how a model often writes one. A
 * Markdown link's address keeps a pair of brackets of its own, as in a Wikipedia title.
 */
const link = /\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|https?:\/\/[^\s<>"”’]+/g;

export interface SourceLinkItem {
  url: string;
  label: string;
}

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
 * A short, human-readable label for a web source on an edit card (e.g. "Yahoo Finance · BTC-USD" instead of
 * "finance.yahoo.com/quote/BTC-USD/history"). The full URL stays on the link's hover title.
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
export function linkParts(text: string, compact = false): Array<string | SourceLinkItem> {
  const parts: Array<string | SourceLinkItem> = [];
  let from = 0;
  for (const match of text.matchAll(link)) {
    let url = match[2] ?? match[0];
    let end = match.index + match[0].length;
    if (!match[2]) {
      const closed = /[.,;:!?)\]]+$/.exec(url)?.[0] ?? "";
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
 * Pull standalone URL-only sentences and parenthetical URL asides out of edit card prose into a clean source list.
 * Inline links inside real prose sentences stay in the sentence (where `<Linked compact />` renders them cleanly).
 */
export function extractSourceLinks(text: string): { body: string; links: SourceLinkItem[] } {
  const parts = linkParts(text, true);
  if (parts.every(part => typeof part === "string")) return { body: text.trim(), links: [] };

  const links: SourceLinkItem[] = [];
  const seen = new Set<string>();
  const addLink = (item: SourceLinkItem) => {
    if (seen.has(item.url)) return;
    seen.add(item.url);
    links.push(item);
  };

  // Replace each link with a unique placeholder token so we can inspect sentence structure safely.
  const tokenItems: SourceLinkItem[] = [];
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

  const collectFrom = (segment: string) => {
    for (const m of segment.matchAll(TOKEN)) {
      const item = tokenItems[Number(m[1])];
      if (item) addLink(item);
    }
  };

  // 1. Strip parenthetical URL-only asides: "(https://...)", "(via https://...)", "(sources: https://... and https://...)".
  const parenRe = new RegExp(`\\s*\\(\\s*(?:(?:sources?|links?|refs?|see|via|from)\\s*:?\\s*)?${LINK_LIST}\\s*\\)`, "gi");
  let cleaned = tokenized.replace(parenRe, match => {
    collectFrom(match);
    return "";
  });

  // 2. Strip standalone sentences that consist only of optional source prefix + one or more links.
  //    e.g. "https://finance.yahoo.com/quote/BTC-USD/history and https://finance.yahoo.com/quote/NET/history."
  //    or   "Sources: https://..., https://..."
  const standaloneSentenceRe = new RegExp(
    `(?:^|(?<=[.!?\\n])\\s+)(?:(?:sources?|links?|refs?|see|via)\\s*:?\\s*)?${LINK_LIST}\\s*[.!?]?(?=$|\\s)`,
    "gi",
  );
  cleaned = cleaned.replace(standaloneSentenceRe, match => {
    collectFrom(match);
    return "";
  });

  // Restore any remaining inline links as their original Markdown/URL text for `<Linked compact />`.
  const restore = (s: string) => s.replace(TOKEN, (_m, idx) => {
    const item = tokenItems[Number(idx)];
    if (!item) return "";
    // Preserve explicit Markdown labels when restoring inline links.
    return `[${item.label}](${item.url})`;
  });

  const body = restore(cleaned)
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();

  return { body, links };
}

/**
 * Scarlet's words with the addresses in them as links that open in the browser. A press on one is the link's alone:
 * it doesn't fold or open the words it is in. Scarlet opens https pages only, so any other address stays as text.
 */
export function Linked({ text, compact = false }: { text: string; compact?: boolean }): ReactNode {
  const parts = linkParts(text, compact);
  if (parts.every(part => typeof part === "string")) return text;
  return parts.map((part, i) => {
    if (typeof part === "string") return part;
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

/** Compact row of clickable source links extracted from an edit card's text. */
export function SourceLinks({ links }: { links: readonly SourceLinkItem[] }): ReactNode {
  if (!links.length) return null;
  return <div className="edit-card-sources" aria-label="Sources">{links.map((item, i) => {
    if (!/^https:\/\//i.test(item.url)) {
      return <span key={i} className="edit-card-source" title={item.url}>
        <Icon name="link" size={11} /><span className="edit-card-source-label">{item.label}</span></span>;
    }
    const open = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      void desktop.openUrl(item.url).catch(() => undefined);
    };
    return <a key={i} className="said-link edit-card-source" href={item.url} title={item.url} onClick={open}>
      <Icon name="link" size={11} /><span className="edit-card-source-label">{item.label}</span></a>;
  })}</div>;
}
