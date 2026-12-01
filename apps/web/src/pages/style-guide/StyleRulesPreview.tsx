import { useMemo } from "react";
import type { StyleGuideRecord } from "@scarlet/shared";
import { Icon, Spinner } from "../../components/ui/primitives";

export interface StyleRulesSummary {
  title: string;
  colors: string[];
  extraColorCount: number;
  sections: string[];
  captionTags: string[];
  excerpt: string;
}

const MAX_SWATCHES = 8;
const MAX_SECTIONS = 6;
const HEX_COLOR = /(^|[^a-zA-Z0-9_])#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;

function normalizeHex(raw: string): string {
  const upper = raw.toUpperCase();
  if (upper.length === 3) {
    return `#${upper[0]}${upper[0]}${upper[1]}${upper[1]}${upper[2]}${upper[2]}`;
  }
  return `#${upper}`;
}

function cleanMarkdownLine(line: string): string {
  return line
    .replace(/^[-*+]\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractStyleRulesSummary(guide: StyleGuideRecord): StyleRulesSummary {
  const instructions = guide.instructions.trim();
  const lines = instructions ? instructions.split(/\r?\n/) : [];

  let title = "";
  const sections: string[] = [];
  const proseLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1 && !title) {
      title = cleanMarkdownLine(h1[1]!);
      continue;
    }
    const h2 = /^#{2,3}\s+(.+)$/.exec(line);
    if (h2) {
      const heading = cleanMarkdownLine(h2[1]!);
      if (heading && !sections.includes(heading)) sections.push(heading);
      continue;
    }
    if (proseLines.length < 3) {
      const cleaned = cleanMarkdownLine(line);
      if (cleaned) proseLines.push(cleaned);
    }
  }

  const allColors: string[] = [];
  const seenColors = new Set<string>();
  const collectColors = (text: string | undefined) => {
    if (!text) return;
    for (const match of text.matchAll(HEX_COLOR)) {
      const hex = normalizeHex(match[2]!);
      if (!seenColors.has(hex)) {
        seenColors.add(hex);
        allColors.push(hex);
      }
    }
  };
  if (guide.captionStyle) {
    collectColors(guide.captionStyle.color);
    collectColors(guide.captionStyle.highlightColor);
    collectColors(guide.captionStyle.backgroundColor);
    collectColors(guide.captionStyle.outlineColor);
  }
  collectColors(instructions);

  const captionTags: string[] = [];
  if (guide.captionStyle) {
    if (guide.captionStyle.fontFamily) captionTags.push(guide.captionStyle.fontFamily);
    if (guide.captionStyle.fontWeight) captionTags.push(guide.captionStyle.fontWeight);
    if (guide.captionStyle.uppercase) captionTags.push("Uppercase");
    if (guide.captionStyle.align) captionTags.push(`${guide.captionStyle.align} align`);
  }

  const joinedProse = proseLines.join(" ");
  const excerpt = joinedProse.length > 260 ? `${joinedProse.slice(0, 257).trimEnd()}…` : joinedProse;

  return {
    title: title || `@${guide.name}`,
    colors: allColors.slice(0, MAX_SWATCHES),
    extraColorCount: Math.max(0, allColors.length - MAX_SWATCHES),
    sections: sections.slice(0, MAX_SECTIONS),
    captionTags: captionTags.slice(0, 4),
    excerpt,
  };
}

/**
 * Clean 16:9 rules summary shown inside the preview frame when a style guide has imported
 * instructions or caption defaults but no rendered PNG preview yet.
 */
export function StyleRulesPreview({
  guide,
  working,
  canRender,
  renderDisabledReason,
  onRenderPreview,
  onViewRules,
}: {
  guide: StyleGuideRecord;
  working: boolean;
  canRender: boolean;
  renderDisabledReason?: string;
  onRenderPreview(): void;
  onViewRules(): void;
}) {
  const summary = useMemo(() => extractStyleRulesSummary(guide), [guide]);
  const hasInstructions = guide.instructions.trim().length > 0;

  return (
    <div className="style-guide-preview-frame is-rules">
      <div className="sg-rules-head">
        <div className="min-w-0 flex-1">
          <div className="sg-rules-kicker">Style rules</div>
          <div className="sg-rules-title truncate">{summary.title}</div>
        </div>
        <button
          type="button"
          className="btn-ghost shrink-0"
          disabled={working || !canRender}
          title={working ? "Scarlet is rendering this style guide." : !canRender ? renderDisabledReason : "Ask Scarlet to draw a 16:9 visual preview from these rules"}
          onClick={onRenderPreview}
        >
          {working ? <Spinner className="size-3" /> : <Icon name="image" size={12} />}
          {working ? "Rendering…" : "Render preview"}
        </button>
      </div>

      {summary.colors.length > 0 && (
        <div className="sg-rules-swatches" aria-label="Style palette">
          {summary.colors.map(hex => (
            <span key={hex} className="sg-rules-swatch">
              <span className="sg-rules-swatch-dot" style={{ backgroundColor: hex }} aria-hidden="true" />
              <span className="font-mono">{hex}</span>
            </span>
          ))}
          {summary.extraColorCount > 0 && (
            <span className="sg-rules-swatch-more">+{summary.extraColorCount} more</span>
          )}
        </div>
      )}

      {summary.captionTags.length > 0 && (
        <div className="sg-rules-tags">
          {summary.captionTags.map(tag => (
            <span key={tag} className="sg-meta-chip">{tag}</span>
          ))}
        </div>
      )}

      {summary.excerpt && (
        <p className="sg-rules-excerpt">{summary.excerpt}</p>
      )}

      <div className="sg-rules-foot">
        {summary.sections.length > 0 && (
          <div className="sg-rules-sections">
            {summary.sections.map(sec => (
              <span key={sec} className="sg-meta-chip">{sec}</span>
            ))}
          </div>
        )}
        {hasInstructions && (
          <button type="button" className="simple-link shrink-0" onClick={onViewRules}>
            View full rules
          </button>
        )}
      </div>
    </div>
  );
}
