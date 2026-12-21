/**
 * Declarative slot discovery and server-side instantiation for saved HTML style-guide graphics.
 *
 * Keeps editing agents from copying or rewriting 25 KB HTML templates from scratch:
 * 1. Explicit `data-slot="name"` / `data-slot-lines="name"` / `data-slot-toggle="name"` / `data-slot-src="name"` attributes.
 * 2. Simple `{{SlotName}}` mustache placeholders outside `<style>` / `<script>`.
 * 3. Backwards-compatible fallback selectors for saved Forward Future / newsroom card HTML templates
 *    (`.ff-ticker-set`, `.ff-pub-name`, `.ff-dateline`, `.ff-kind-tag`, `.ff-kicker`, `.ff-headline`,
 *    `.ff-byline`, `.ff-excerpt`, `.ff-avatar`, `.ff-author-name`, `.ff-verified`, `.ff-handle`,
 *    `.ff-body > p`, `.ff-hl-wrap`, `.ff-link`, `.ff-foot > span`) so existing style guides work
 *    immediately without re-importing.
 * 4. Deterministic `<script>` timing constants (`DURATION`, `HL_START`, `HL_END`, `ENTRY_DUR`, `EXIT_DUR` / `exitDur`).
 */

export type GraphicSlotKind = "text" | "lines" | "boolean" | "number";

export interface GraphicTemplateSlot {
  name: string;
  kind: GraphicSlotKind;
  sample: string | string[] | boolean | number;
  optional?: boolean;
}

export type GraphicFieldInputValue = string | string[] | number | boolean;

export interface GraphicTextReplacement {
  find: string;
  replace: string;
  all?: boolean;
}

export interface InstantiateGraphicOptions {
  fields?: Record<string, GraphicFieldInputValue>;
  replacements?: GraphicTextReplacement[];
  /** Saved styles own their markup, styling and animation. Only their copy is literal text. */
  textOnlyReplacements?: boolean;
  duration?: number;
  title?: string;
}

export interface InstantiateGraphicResult {
  html: string;
  appliedFields: string[];
  unknownFields: string[];
  unmatchedReplacements: string[];
  /** The template's own `{{placeholders}}` the page still shows, braces and all. */
  unfilled: string[];
  slots: GraphicTemplateSlot[];
}

interface HtmlElementSpan {
  tag: string;
  start: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
  attrsRaw: string;
  classes: Set<string>;
  parent?: HtmlElementSpan;
  children: HtmlElementSpan[];
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const RAW_TEXT_TAGS = new Set(["script", "style"]);

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

const OPTIONAL_SLOTS = new Set([
  "kicker", "byline", "highlight", "link", "footerLeft", "footerRight",
  "verified", "highlightStart", "highlightEnd", "entryDuration", "exitDuration",
  "frame", "frame2",
  "stats", "stats2", "stats3", "replies", "reposts", "likes", "views", "impressions",
]);

export function escapeGraphicHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The character a number stands for. One that names none is the mark a page draws for it: half a character would make the whole prompt unreadable. */
const character = (code: number) => code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "\uFFFD";

/** Text as a page shows it: `escapeGraphicHtml` undone, and the numbered characters a page writes itself. */
export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => character(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => character(Number.parseInt(dec, 10)))
    .replaceAll("&nbsp;", " ")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function stripTagsToText(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function readAttr(attrsRaw: string, attrName: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const m = re.exec(attrsRaw);
  if (!m) return undefined;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

function hasAttr(attrsRaw: string, attrName: string): boolean {
  return new RegExp(`(?:^|\\s)${attrName}(?:\\s*=|\\s|$)`, "i").test(attrsRaw);
}

function parseClasses(attrsRaw: string): Set<string> {
  const val = readAttr(attrsRaw, "class");
  if (!val) return new Set();
  return new Set(val.split(/\s+/).filter(Boolean));
}

/** Find the closing `>` of an HTML tag starting at `tagStart`, ignoring `>` inside quoted attribute values. */
function findTagEnd(html: string, tagStart: number): number {
  let quote: string | null = null;
  for (let i = tagStart + 1; i < html.length; i++) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Scan DOM elements in document order, tracking exact character offsets, nesting, classes, and attributes.
 * Skips HTML comments and the contents of `<script>` / `<style>` elements (returning their ranges separately).
 */
function scanHtml(html: string): {
  elements: HtmlElementSpan[];
  scripts: Array<{ openEnd: number; closeStart: number }>;
  rawRanges: Array<{ start: number; end: number }>;
} {
  const elements: HtmlElementSpan[] = [];
  const scripts: Array<{ openEnd: number; closeStart: number }> = [];
  const rawRanges: Array<{ start: number; end: number }> = [];
  const stack: HtmlElementSpan[] = [];

  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;

    // HTML comment
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      const commentEnd = end < 0 ? n : end + 3;
      rawRanges.push({ start: lt, end: commentEnd });
      i = commentEnd;
      continue;
    }

    // Doctype / declaration / processing instruction
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = findTagEnd(html, lt);
      const declEnd = end < 0 ? n : end + 1;
      rawRanges.push({ start: lt, end: declEnd });
      i = declEnd;
      continue;
    }

    // Closing tag
    if (html[lt + 1] === "/") {
      const end = findTagEnd(html, lt);
      if (end < 0) break;
      const nameMatch = /^<\/\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, end + 1));
      if (nameMatch) {
        const tag = nameMatch[1]!.toLowerCase();
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s]!.tag === tag) {
            const el = stack[s]!;
            el.closeStart = lt;
            el.closeEnd = end + 1;
            stack.length = s;
            break;
          }
        }
      }
      i = end + 1;
      continue;
    }

    // Opening tag
    const openMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/.exec(html.slice(lt));
    if (!openMatch) {
      i = lt + 1;
      continue;
    }
    const end = findTagEnd(html, lt);
    if (end < 0) break;

    const tag = openMatch[1]!.toLowerCase();
    const rawInside = html.slice(lt + 1 + openMatch[1]!.length, end);
    const selfClosing = /\/\s*$/.test(rawInside);
    const attrsRaw = selfClosing ? rawInside.replace(/\/\s*$/, "") : rawInside;

    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
      closeRe.lastIndex = end + 1;
      const closeMatch = closeRe.exec(html);
      const closeStart = closeMatch ? closeMatch.index : n;
      const closeEnd = closeMatch ? closeMatch.index + closeMatch[0].length : n;
      if (tag === "script") scripts.push({ openEnd: end + 1, closeStart });
      rawRanges.push({ start: lt, end: closeEnd });
      i = closeEnd;
      continue;
    }

    const parent = stack.at(-1);
    const span: HtmlElementSpan = {
      tag,
      start: lt,
      openEnd: end + 1,
      closeStart: end + 1,
      closeEnd: end + 1,
      attrsRaw,
      classes: parseClasses(attrsRaw),
      parent,
      children: [],
    };
    if (parent) parent.children.push(span);
    elements.push(span);

    if (!selfClosing && !VOID_TAGS.has(tag)) {
      stack.push(span);
    }
    i = end + 1;
  }

  return { elements, scripts, rawRanges };
}

function insideRanges(pos: number, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
  for (const r of ranges) {
    if (pos >= r.start && pos < r.end) return true;
  }
  return false;
}

interface DiscoveredBinding {
  name: string;
  kind: GraphicSlotKind;
  sample: string | string[] | boolean | number;
  optional?: boolean;
  /** How this slot maps onto the HTML document. */
  targets: Array<
    | { mode: "element"; el: HtmlElementSpan; uppercase?: boolean; paragraphs?: boolean }
    | { mode: "kind-tag"; el: HtmlElementSpan }
    | { mode: "lines"; el: HtmlElementSpan }
    | { mode: "toggle"; el: HtmlElementSpan }
    | { mode: "src"; el: HtmlElementSpan }
    | { mode: "mustache"; token: string }
    | { mode: "script-const"; constName: Exclude<keyof typeof SCRIPT_CONST_PATTERNS, "DURATION"> }
  >;
}

const LEGACY_CLASS_SLOTS: ReadonlyArray<{
  className: string;
  slot: string;
  optional?: boolean;
  paragraphs?: boolean;
}> = [
  { className: "ff-pub-name", slot: "publication" },
  { className: "ff-dateline", slot: "dateline" },
  { className: "ff-kicker", slot: "kicker", optional: true },
  { className: "ff-headline", slot: "headline" },
  { className: "ff-byline", slot: "byline", optional: true },
  { className: "ff-excerpt", slot: "excerpt", paragraphs: true },
  { className: "ff-avatar", slot: "avatar" },
  { className: "ff-author-name", slot: "authorName" },
  { className: "ff-handle", slot: "handle" },
  { className: "ff-link", slot: "link", optional: true },
];

const SCRIPT_CONST_PATTERNS = {
  DURATION: /\b((?:const|let|var)\s+DURATION\s*=\s*)(-?\d+(?:\.\d+)?)(\s*;)/g,
  HL_START: /\b((?:const|let|var)\s+HL_START\s*=\s*)(-?\d+(?:\.\d+)?)(\s*;)/g,
  HL_END: /\b((?:const|let|var)\s+HL_END\s*=\s*)(-?\d+(?:\.\d+)?)(\s*;)/g,
  ENTRY_DUR: /\b((?:const|let|var)\s+ENTRY_DUR\s*=\s*)(-?\d+(?:\.\d+)?)(\s*;)/g,
  EXIT_DUR: /\b((?:const|let|var)\s+(?:EXIT_DUR|exitDur)\s*=\s*)(-?\d+(?:\.\d+)?)(\s*;)/g,
} as const;

function discoverBindings(html: string): {
  bindings: Map<string, DiscoveredBinding>;
  elements: HtmlElementSpan[];
  scripts: Array<{ openEnd: number; closeStart: number }>;
  rawRanges: Array<{ start: number; end: number }>;
} {
  const { elements, scripts, rawRanges } = scanHtml(html);
  const bindings = new Map<string, DiscoveredBinding>();

  const ensure = (
    name: string,
    kind: GraphicSlotKind,
    sample: string | string[] | boolean | number,
    optional?: boolean,
  ): DiscoveredBinding => {
    let b = bindings.get(name);
    if (!b) {
      b = { name, kind, sample, ...(optional || OPTIONAL_SLOTS.has(name) ? { optional: true } : {}), targets: [] };
      bindings.set(name, b);
    }
    return b;
  };

  // 1. Explicit declarative attributes: data-slot, data-slot-lines, data-slot-toggle, data-slot-src
  for (const el of elements) {
    const slotLines = readAttr(el.attrsRaw, "data-slot-lines")?.trim();
    if (slotLines) {
      const lines = el.children.length
        ? el.children.map(c => stripTagsToText(html.slice(c.openEnd, c.closeStart))).filter(Boolean)
        : stripTagsToText(html.slice(el.openEnd, el.closeStart)).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const b = ensure(slotLines, "lines", lines, hasAttr(el.attrsRaw, "data-slot-optional"));
      b.targets.push({ mode: "lines", el });
      continue;
    }

    const slotToggle = readAttr(el.attrsRaw, "data-slot-toggle")?.trim();
    if (slotToggle) {
      const hidden = /display\s*:\s*none/i.test(readAttr(el.attrsRaw, "style") ?? "");
      const b = ensure(slotToggle, "boolean", !hidden, true);
      b.targets.push({ mode: "toggle", el });
      continue;
    }

    const slotSrc = readAttr(el.attrsRaw, "data-slot-src")?.trim();
    if (slotSrc) {
      const sample = readAttr(el.attrsRaw, "src") ?? "";
      const cleanSample = sample.startsWith("data:") ? "(sample image)" : sample;
      const b = ensure(slotSrc, "text", cleanSample, hasAttr(el.attrsRaw, "data-slot-optional"));
      b.targets.push({ mode: "src", el });
      continue;
    }

    const slotName = readAttr(el.attrsRaw, "data-slot")?.trim();
    if (slotName) {
      const sample = stripTagsToText(html.slice(el.openEnd, el.closeStart));
      const uppercase = hasAttr(el.attrsRaw, "data-slot-uppercase") || el.parent?.classes.has("ff-ticker-set");
      const paragraphs = el.tag === "p";
      const b = ensure(slotName, "text", sample, hasAttr(el.attrsRaw, "data-slot-optional"));
      b.targets.push({ mode: "element", el, uppercase, paragraphs });
    }
  }

  // 2. Mustache {{SlotName}} placeholders outside <style>, <script>, and comments
  for (const m of html.matchAll(PLACEHOLDER)) {
    const pos = m.index ?? 0;
    if (insideRanges(pos, rawRanges)) continue;
    const name = m[1]!;
    if (bindings.has(name) && !bindings.get(name)!.targets.some(t => t.mode === "mustache")) continue;
    const b = ensure(name, "text", m[0]);
    if (!b.targets.some(t => t.mode === "mustache" && t.token === name)) {
      b.targets.push({ mode: "mustache", token: name });
    }
  }

  // 3. Backwards-compatible selectors for already-saved Forward Future / newsroom card HTML graphics
  //    (only attach slots not already explicitly declared via data-slot*)
  const explicitNames = new Set(bindings.keys());

  if (!explicitNames.has("ticker")) {
    for (const el of elements) {
      if (el.tag === "span" && el.parent?.classes.has("ff-ticker-set")) {
        const sample = stripTagsToText(html.slice(el.openEnd, el.closeStart));
        const b = ensure("ticker", "text", sample);
        b.targets.push({ mode: "element", el, uppercase: true });
      }
    }
  }

  for (const spec of LEGACY_CLASS_SLOTS) {
    if (explicitNames.has(spec.slot)) continue;
    for (const el of elements) {
      if (!el.classes.has(spec.className)) continue;
      const sample = stripTagsToText(html.slice(el.openEnd, el.closeStart));
      const b = ensure(spec.slot, "text", sample, spec.optional);
      b.targets.push({ mode: "element", el, paragraphs: spec.paragraphs });
    }
  }

  if (!explicitNames.has("tag")) {
    for (const el of elements) {
      if (!el.classes.has("ff-kind-tag")) continue;
      const lastChild = el.children.at(-1);
      const textStart = lastChild ? lastChild.closeEnd : el.openEnd;
      const sample = stripTagsToText(html.slice(textStart, el.closeStart));
      const b = ensure("tag", "text", sample);
      b.targets.push({ mode: "kind-tag", el });
    }
  }

  if (!explicitNames.has("verified")) {
    for (const el of elements) {
      if (!el.classes.has("ff-verified")) continue;
      const hidden = /display\s*:\s*none/i.test(readAttr(el.attrsRaw, "style") ?? "");
      const b = ensure("verified", "boolean", !hidden, true);
      b.targets.push({ mode: "toggle", el });
    }
  }

  if (!explicitNames.has("body")) {
    for (const el of elements) {
      if (el.tag === "p" && el.parent?.classes.has("ff-body")) {
        const sample = stripTagsToText(html.slice(el.openEnd, el.closeStart));
        const b = ensure("body", "text", sample);
        b.targets.push({ mode: "element", el, paragraphs: true });
        break;
      }
    }
  }

  if (!explicitNames.has("highlight")) {
    for (const el of elements) {
      if (!el.classes.has("ff-hl-wrap")) continue;
      const lines = el.children.map(c => stripTagsToText(html.slice(c.openEnd, c.closeStart))).filter(Boolean);
      const b = ensure("highlight", "lines", lines, true);
      b.targets.push({ mode: "lines", el });
    }
  }

  if (!explicitNames.has("footerLeft") || !explicitNames.has("footerRight")) {
    for (const el of elements) {
      if (!el.classes.has("ff-foot")) continue;
      const spans = el.children.filter(c => c.tag === "span");
      if (spans[0] && !explicitNames.has("footerLeft")) {
        const b = ensure("footerLeft", "text", stripTagsToText(html.slice(spans[0].openEnd, spans[0].closeStart)), true);
        b.targets.push({ mode: "element", el: spans[0] });
      }
      if (spans[1] && !explicitNames.has("footerRight")) {
        const b = ensure("footerRight", "text", stripTagsToText(html.slice(spans[1].openEnd, spans[1].closeStart)), true);
        b.targets.push({ mode: "element", el: spans[1] });
      }
    }
  }

  // 4. Deterministic highlight and motion timing constants in <script>
  for (const script of scripts) {
    const body = html.slice(script.openEnd, script.closeStart);
    for (const [slotName, constName] of [
      ["highlightStart", "HL_START"],
      ["highlightEnd", "HL_END"],
      ["entryDuration", "ENTRY_DUR"],
      ["exitDuration", "EXIT_DUR"],
    ] as const) {
      if (bindings.has(slotName)) continue;
      const re = new RegExp(SCRIPT_CONST_PATTERNS[constName].source);
      const m = re.exec(body);
      if (m) {
        const num = Number(m[2]);
        const b = ensure(slotName, "number", Number.isFinite(num) ? num : 0, true);
        b.targets.push({ mode: "script-const", constName });
      }
    }
  }

  return { bindings, elements, scripts, rawRanges };
}

/** Discover the editable slots declared by or recognized in an HTML graphic template. */
export function extractGraphicSlots(html: string): GraphicTemplateSlot[] {
  if (!html.trim()) return [];
  const { bindings } = discoverBindings(html);
  return [...bindings.values()].map(({ name, kind, sample, optional }) => ({
    name,
    kind,
    sample,
    ...(optional ? { optional: true } : {}),
  }));
}

/**
 * The `{{placeholders}}` among the words a page shows. One in an attribute or a hidden element is there for the page's
 * script, and a page whose script looks for the braces leaves out what nothing filled itself.
 */
function shownPlaceholders(html: string): string[] {
  const { elements, scripts, rawRanges } = scanHtml(html);
  if (scripts.some(s => /\{\\?\{/.test(html.slice(s.openEnd, s.closeStart)))) return [];
  const unseen = [...rawRanges];
  for (const el of elements) {
    const hidden = /^(?:title|template|noscript)$/.test(el.tag) || hasAttr(el.attrsRaw, "hidden") || /display\s*:\s*none/i.test(readAttr(el.attrsRaw, "style") ?? "");
    unseen.push({ start: el.start, end: hidden ? el.closeStart : el.openEnd });
  }
  return [...new Set([...html.matchAll(PLACEHOLDER)].filter(m => !insideRanges(m.index, unseen)).map(m => m[1]!))];
}

function addDisplayNoneToOpenTag(openTag: string): string {
  const styleRe = /(\bstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/i;
  const m = styleRe.exec(openTag);
  if (m) {
    const existing = (m[2] ?? m[3] ?? "").trim();
    if (/display\s*:\s*none/i.test(existing)) return openTag;
    const quote = m[2] !== undefined ? '"' : "'";
    const sep = existing && !existing.endsWith(";") ? ";" : "";
    const updated = `${m[1]}${quote}${existing}${sep}display:none !important${quote}`;
    return openTag.slice(0, m.index) + updated + openTag.slice(m.index + m[0].length);
  }
  const selfClose = /\/\s*>$/.exec(openTag);
  const insertAt = selfClose ? selfClose.index : openTag.length - 1;
  return openTag.slice(0, insertAt) + ' style="display:none !important"' + openTag.slice(insertAt);
}

function removeDisplayNoneFromOpenTag(openTag: string): string {
  const styleRe = /\s*\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
  const m = styleRe.exec(openTag);
  if (!m) return openTag;
  const existing = m[1] ?? m[2] ?? "";
  if (!/display\s*:\s*none/i.test(existing)) return openTag;
  const cleaned = existing
    .split(";")
    .map(part => part.trim())
    .filter(part => part && !/^display\s*:\s*none(?:\s*!important)?$/i.test(part))
    .join(";");
  const quote = m[1] !== undefined ? '"' : "'";
  const replacement = cleaned ? ` style=${quote}${cleaned}${quote}` : "";
  return openTag.slice(0, m.index) + replacement + openTag.slice(m.index + m[0].length);
}

function setSrcOnOpenTag(openTag: string, escapedSrc: string): string {
  const srcRe = /(\s)(src\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i;
  const m = srcRe.exec(openTag);
  if (m) {
    return openTag.slice(0, m.index) + `${m[1]}${m[2]}"${escapedSrc}"` + openTag.slice(m.index + m[0].length);
  }
  const selfClose = /\s*\/\s*>$/.exec(openTag);
  const insertAt = selfClose ? selfClose.index : openTag.length - 1;
  return openTag.slice(0, insertAt) + ` src="${escapedSrc}"` + openTag.slice(insertAt);
}

function isEmptyFieldValue(value: GraphicFieldInputValue): boolean {
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.every(v => v.trim().length === 0);
  if (typeof value === "boolean") return !value;
  return false;
}

function parseBoolField(value: GraphicFieldInputValue): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (Array.isArray(value)) return value.some(v => v.trim().length > 0);
  const v = value.trim().toLowerCase();
  return !(v === "" || v === "false" || v === "0" || v === "no" || v === "off");
}

function formatParagraphText(text: string): string {
  return text.split(/\r?\n/).map(line => escapeGraphicHtml(line)).join("<br>");
}

function applyNonOverlappingEdits(source: string, edits: TextEdit[]): string {
  if (!edits.length) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  let lastStart = Number.POSITIVE_INFINITY;
  for (const e of sorted) {
    if (e.end > lastStart) continue;
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    lastStart = e.start;
  }
  return out;
}

function replaceLiteral(source: string, find: string, replace: string, all: boolean, textOnly = false): { out: string; count: number } {
  if (!find) return { out: source, count: 0 };
  let idx = source.indexOf(find);
  if (idx < 0) return { out: source, count: 0 };
  const protectedRanges: Array<{ start: number; end: number }> = [];
  if (textOnly) {
    const { elements, rawRanges } = scanHtml(source);
    protectedRanges.push(...rawRanges);
    for (const el of elements) {
      protectedRanges.push({ start: el.start, end: el.openEnd });
      if (el.closeEnd > el.closeStart) protectedRanges.push({ start: el.closeStart, end: el.closeEnd });
    }
    protectedRanges.sort((a, b) => a.start - b.start);
    replace = escapeGraphicHtml(replace);
  }
  const parts: string[] = [];
  let cursor = 0;
  let count = 0;
  let range = 0;
  while (idx >= 0) {
    while (range < protectedRanges.length && protectedRanges[range]!.end <= idx) range++;
    const next = protectedRanges[range];
    if (next && next.start < idx + find.length) {
      idx = source.indexOf(find, next.end);
      continue;
    }
    parts.push(source.slice(cursor, idx), replace);
    cursor = idx + find.length;
    count++;
    if (!all) break;
    idx = source.indexOf(find, cursor);
  }
  parts.push(source.slice(cursor));
  return { out: parts.join(""), count };
}

/**
 * Instantiate a saved HTML graphic template with structured `fields`, optional literal `replacements`,
 * and synchronized `duration` / `<title>`, preserving the template's exact CSS, geometry, and motion script.
 */
export function instantiateGraphicTemplate(
  templateHtml: string,
  opts: InstantiateGraphicOptions = {},
): InstantiateGraphicResult {
  const { bindings, elements, scripts, rawRanges } = discoverBindings(templateHtml);
  const slots: GraphicTemplateSlot[] = [...bindings.values()].map(({ name, kind, sample, optional }) => ({
    name,
    kind,
    sample,
    ...(optional ? { optional: true } : {}),
  }));

  const fields = opts.fields ?? {};
  const appliedFields: string[] = [];
  const unknownFields: string[] = [];
  const edits: TextEdit[] = [];
  const mustacheReplacements = new Map<string, string>();
  const scriptConstUpdates = new Map<keyof typeof SCRIPT_CONST_PATTERNS, number>();

  if (opts.duration !== undefined && Number.isFinite(opts.duration) && opts.duration > 0) {
    scriptConstUpdates.set("DURATION", opts.duration);
  }

  for (const [key, rawValue] of Object.entries(fields)) {
    const binding = bindings.get(key);
    if (!binding) {
      if (!isEmptyFieldValue(rawValue)) unknownFields.push(key);
      continue;
    }

    appliedFields.push(key);

    for (const target of binding.targets) {
      if (target.mode === "script-const") {
        const num = typeof rawValue === "number" ? rawValue : Number(rawValue);
        if (Number.isFinite(num) && num >= 0) {
          scriptConstUpdates.set(target.constName, num);
        }
        continue;
      }

      if (target.mode === "mustache") {
        const str = Array.isArray(rawValue) ? rawValue.join("\n") : String(rawValue);
        mustacheReplacements.set(target.token, escapeGraphicHtml(str));
        continue;
      }

      if (target.mode === "toggle") {
        const openTag = templateHtml.slice(target.el.start, target.el.openEnd);
        const updated = parseBoolField(rawValue)
          ? removeDisplayNoneFromOpenTag(openTag)
          : addDisplayNoneToOpenTag(openTag);
        if (updated !== openTag) {
          edits.push({ start: target.el.start, end: target.el.openEnd, replacement: updated });
        }
        continue;
      }

      if (target.mode === "src") {
        const str = (Array.isArray(rawValue) ? rawValue.join(" ") : String(rawValue)).trim();
        const openTag = templateHtml.slice(target.el.start, target.el.openEnd);
        if (!str) {
          edits.push({ start: target.el.start, end: target.el.openEnd, replacement: addDisplayNoneToOpenTag(openTag) });
        } else {
          const shown = removeDisplayNoneFromOpenTag(openTag);
          const updated = setSrcOnOpenTag(shown, escapeGraphicHtml(str));
          if (updated !== openTag) {
            edits.push({ start: target.el.start, end: target.el.openEnd, replacement: updated });
          }
        }
        continue;
      }

      if (target.mode === "kind-tag") {
        const str = (Array.isArray(rawValue) ? rawValue.join(" ") : String(rawValue)).trim();
        const lastChild = target.el.children.at(-1);
        const textStart = lastChild ? lastChild.closeEnd : target.el.openEnd;
        const openTag = templateHtml.slice(target.el.start, target.el.openEnd);
        if (!str) {
          edits.push({ start: target.el.start, end: target.el.openEnd, replacement: addDisplayNoneToOpenTag(openTag) });
          edits.push({ start: textStart, end: target.el.closeStart, replacement: "" });
        } else {
          const shown = removeDisplayNoneFromOpenTag(openTag);
          if (shown !== openTag) edits.push({ start: target.el.start, end: target.el.openEnd, replacement: shown });
          edits.push({ start: textStart, end: target.el.closeStart, replacement: escapeGraphicHtml(str) });
        }
        continue;
      }

      if (target.mode === "lines") {
        const lines = (Array.isArray(rawValue) ? rawValue : String(rawValue).split(/\r?\n/))
          .map(line => line.trim())
          .filter(Boolean);
        const openTag = templateHtml.slice(target.el.start, target.el.openEnd);
        if (!lines.length) {
          edits.push({ start: target.el.start, end: target.el.openEnd, replacement: addDisplayNoneToOpenTag(openTag) });
          edits.push({ start: target.el.openEnd, end: target.el.closeStart, replacement: "" });
        } else {
          const shown = removeDisplayNoneFromOpenTag(openTag);
          if (shown !== openTag) edits.push({ start: target.el.start, end: target.el.openEnd, replacement: shown });
          const sampleChild = target.el.children[0];
          const childOpen = sampleChild
            ? templateHtml.slice(sampleChild.start, sampleChild.openEnd)
            : '<span class="ff-hl-line">';
          const childClose = sampleChild
            ? templateHtml.slice(sampleChild.closeStart, sampleChild.closeEnd)
            : "</span>";
          const rendered = lines.map(line => `${childOpen}${escapeGraphicHtml(line)}${childClose}`).join("\n");
          edits.push({ start: target.el.openEnd, end: target.el.closeStart, replacement: `\n${rendered}\n` });
        }
        continue;
      }

      // target.mode === "element"
      const el = target.el;
      if (target.paragraphs) {
        const rawParagraphs = Array.isArray(rawValue)
          ? rawValue
          : String(rawValue).split(/\r?\n\s*\r?\n/);
        const paragraphs = rawParagraphs.map(p => p.trim()).filter(Boolean);
        const openTag = templateHtml.slice(el.start, el.openEnd);
        if (!paragraphs.length) {
          edits.push({ start: el.start, end: el.openEnd, replacement: addDisplayNoneToOpenTag(openTag) });
          edits.push({ start: el.openEnd, end: el.closeStart, replacement: "" });
        } else if (paragraphs.length === 1) {
          const shown = removeDisplayNoneFromOpenTag(openTag);
          if (shown !== openTag) edits.push({ start: el.start, end: el.openEnd, replacement: shown });
          edits.push({ start: el.openEnd, end: el.closeStart, replacement: formatParagraphText(paragraphs[0]!) });
        } else {
          const shown = removeDisplayNoneFromOpenTag(openTag);
          const closeTag = templateHtml.slice(el.closeStart, el.closeEnd);
          const joined = paragraphs.map(p => `${shown}${formatParagraphText(p)}${closeTag}`).join("\n");
          edits.push({ start: el.start, end: el.closeEnd, replacement: joined });
        }
        continue;
      }

      const str = (Array.isArray(rawValue) ? rawValue.join(" ") : String(rawValue)).trim();
      const hideEl = key === "tag" && el.parent?.classes.has("ff-kind-tag") ? el.parent : el;
      const hideOpenTag = templateHtml.slice(hideEl.start, hideEl.openEnd);
      if (!str) {
        edits.push({ start: hideEl.start, end: hideEl.openEnd, replacement: addDisplayNoneToOpenTag(hideOpenTag) });
        edits.push({ start: el.openEnd, end: el.closeStart, replacement: "" });
      } else {
        const shown = removeDisplayNoneFromOpenTag(hideOpenTag);
        if (shown !== hideOpenTag) edits.push({ start: hideEl.start, end: hideEl.openEnd, replacement: shown });
        const finalText = target.uppercase ? str.toUpperCase() : str;
        edits.push({ start: el.openEnd, end: el.closeStart, replacement: escapeGraphicHtml(finalText) });
      }
    }
  }

  // Collapse or restore a card footer when footerLeft / footerRight change.
  const hasFooterLeft = Object.hasOwn(fields, "footerLeft");
  const hasFooterRight = Object.hasOwn(fields, "footerRight");
  if (hasFooterLeft && hasFooterRight && isEmptyFieldValue(fields.footerLeft!) && isEmptyFieldValue(fields.footerRight!)) {
    for (const el of elements) {
      if (el.classes.has("ff-foot")) {
        const openTag = templateHtml.slice(el.start, el.openEnd);
        edits.push({ start: el.start, end: el.openEnd, replacement: addDisplayNoneToOpenTag(openTag) });
      }
    }
  } else if ((hasFooterLeft && !isEmptyFieldValue(fields.footerLeft!)) || (hasFooterRight && !isEmptyFieldValue(fields.footerRight!))) {
    for (const el of elements) {
      if (el.classes.has("ff-foot")) {
        const openTag = templateHtml.slice(el.start, el.openEnd);
        const shown = removeDisplayNoneFromOpenTag(openTag);
        if (shown !== openTag) edits.push({ start: el.start, end: el.openEnd, replacement: shown });
      }
    }
  }

  // Collapse or restore an X engagement stat bar when all declared stat slots are cleared or any is restored.
  const X_STAT_SLOTS = ["replies", "reposts", "likes", "views", "impressions"] as const;
  const presentStatSlots = X_STAT_SLOTS.filter(name => bindings.has(name));
  if (presentStatSlots.length && presentStatSlots.some(name => Object.hasOwn(fields, name))) {
    const anyVisible = presentStatSlots.some(name => {
      if (Object.hasOwn(fields, name)) return !isEmptyFieldValue(fields[name]!);
      const sample = bindings.get(name)?.sample;
      return typeof sample === "string" && sample.trim().length > 0;
    });
    for (const el of elements) {
      if (!el.classes.has("ff-x-stats")) continue;
      const openTag = templateHtml.slice(el.start, el.openEnd);
      const updated = anyVisible ? removeDisplayNoneFromOpenTag(openTag) : addDisplayNoneToOpenTag(openTag);
      if (updated !== openTag) edits.push({ start: el.start, end: el.openEnd, replacement: updated });
    }
  }

  // Update <title> when a custom name is provided.
  if (opts.title?.trim()) {
    const titleEl = elements.find(el => el.tag === "title");
    if (titleEl && titleEl.closeStart >= titleEl.openEnd) {
      edits.push({ start: titleEl.openEnd, end: titleEl.closeStart, replacement: escapeGraphicHtml(opts.title.trim()) });
    }
  }

  // Apply script constant updates inside <script> blocks only.
  if (scriptConstUpdates.size) {
    for (const script of scripts) {
      const body = templateHtml.slice(script.openEnd, script.closeStart);
      for (const [constName, value] of scriptConstUpdates) {
        const re = new RegExp(SCRIPT_CONST_PATTERNS[constName].source, "g");
        for (const m of body.matchAll(re)) {
          const idx = script.openEnd + (m.index ?? 0);
          const numText = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
          edits.push({
            start: idx,
            end: idx + m[0].length,
            replacement: `${m[1]}${numText}${m[3]}`,
          });
        }
      }
    }
  }

  // Apply mustache placeholder replacements outside raw ranges.
  if (mustacheReplacements.size) {
    for (const m of templateHtml.matchAll(PLACEHOLDER)) {
      const pos = m.index ?? 0;
      if (insideRanges(pos, rawRanges)) continue;
      const rep = mustacheReplacements.get(m[1]!);
      if (rep !== undefined) {
        edits.push({ start: pos, end: pos + m[0].length, replacement: rep });
      }
    }
  }

  let out = applyNonOverlappingEdits(templateHtml, edits);

  // Apply explicit literal replacements (for arbitrary custom HTML templates without data-slot).
  const unmatchedReplacements: string[] = [];
  for (const rep of opts.replacements ?? []) {
    const applied = replaceLiteral(out, rep.find, rep.replace, rep.all !== false, opts.textOnlyReplacements);
    if (applied.count === 0) unmatchedReplacements.push(rep.find);
    else out = applied.out;
  }

  // The words a field was given can hold braces too, so only the template's own count.
  const shown = shownPlaceholders(out);
  const unfilled = shown.length ? shownPlaceholders(templateHtml).filter(name => shown.includes(name)) : [];

  return { html: out, appliedFields, unknownFields, unmatchedReplacements, unfilled, slots };
}

export interface RestoredGraphicTemplate {
  /** The page with the design's blanks back in it. */
  html: string;
  /** What each blank held on the page. */
  values: Record<string, string>;
  /** Blanks of the design the page no longer has in a place that can be told. */
  lost: string[];
  /** The page differs from the design in more than its words, pictures and length: someone changed how it looks. */
  changed: boolean;
}

/** Whether a page takes its length from a `DURATION` constant, which filling it in sets. */
export function readsItsLength(html: string): boolean {
  return new RegExp(SCRIPT_CONST_PATTERNS.DURATION.source).test(html);
}

const unescapeGraphicHtml = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/**
 * Put a saved design's blanks back into a page that was filled from it and then changed by hand, so what was changed is
 * kept and new words and pictures can go in. Each `{{blank}}` is found by the page around it in the design.
 */
export function restoreGraphicTemplate(template: string, page: string): RestoredGraphicTemplate {
  const blanks = [...template.matchAll(/\{\{\s*([A-Za-z][\w-]*)\s*\}\}/g)].map(m => ({ name: m[1]!, token: m[0], start: m.index, end: m.index + m[0].length }));
  const values: Record<string, string> = {}, lost = new Set<string>();
  const found: Array<{ start: number; end: number; name: string; token: string }> = [];
  let from = 0;
  blanks.forEach((blank, i) => {
    const before = template.slice(blanks[i - 1]?.end ?? 0, blank.start), after = template.slice(blank.end, blanks[i + 1]?.start ?? template.length);
    // The longest run of the design just before the blank that the page still has, once, from here on.
    let start = -1;
    for (const length of [120, 60, 32, 16]) {
      const anchor = before.slice(-length), at = page.indexOf(anchor, from);
      if (at < 0 || !anchor || page.indexOf(anchor, at + 1) >= 0 && anchor.length < before.length && length > 16) continue;
      if (page.indexOf(anchor, at + 1) >= 0 && anchor.length < 16) continue;
      start = at + anchor.length;
      break;
    }
    let end = -1;
    if (start >= 0) for (const length of [60, 24, 8, 2]) {
      const anchor = after.slice(0, length);
      if (!anchor) { end = page.length; break; }
      const at = page.indexOf(anchor, start);
      if (at < 0) continue;
      end = at;
      break;
    }
    const value = start >= 0 && end >= start ? page.slice(start, end) : undefined;
    // A blank runs over one value: a stretch with a tag in it means the page around it moved.
    if (value === undefined || /<[a-z/!]/i.test(value) || (values[blank.name] ?? unescapeGraphicHtml(value)) !== unescapeGraphicHtml(value)) { lost.add(blank.name); return; }
    values[blank.name] = unescapeGraphicHtml(value);
    found.push({ start, end, name: blank.name, token: blank.token });
    from = end;
  });
  let html = page;
  for (const f of found.reverse()) html = html.slice(0, f.start) + (lost.has(f.name) ? html.slice(f.start, f.end) : f.token) + html.slice(f.end);
  for (const name of lost) delete values[name];
  const plain = (text: string) => instantiateGraphicTemplate(text, { duration: 1, title: "design" }).html;
  return { html, values, lost: [...lost], changed: plain(html) !== plain(template) };
}
