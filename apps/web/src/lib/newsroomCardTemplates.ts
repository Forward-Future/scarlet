import type { StyleGuideGraphic } from "@scarlet/shared";

interface TickerBackdropSpec {
  /** Repeating uppercase keyword or phrase slowly scrolling across the backdrop. */
  tickerText: string;
  /** CSS region styling: right ~30% (1/3) overlapping FF Charcoal fluted rail or full-bleed FF Charcoal stage. */
  mode: "rail-right" | "full";
  /** Row count filling the 1080px height. */
  rows?: number;
}

interface EditorialCardPageOptions {
  title: string;
  duration: number;
  backdrop: TickerBackdropSpec | null;
  /** Subtle dark gradient edge wash behind a floating card so busy studio backgrounds quiet down without hiding the room. */
  scrim?: "right" | "left";
  /** Extra CSS rules positioning the card and styling its contents. */
  cardCss: string;
  /** Inner HTML of the elevated FF Light editorial card. */
  cardHtml: string;
  /** Entrance offset in px along X (positive slides from right, negative from left). */
  enterX?: number;
  /** Entrance offset in px along Y. */
  enterY?: number;
  /** Whether the card sits vertically centered via translateY(-50%). */
  centerY?: boolean;
  /** Whether the card is horizontally centered via translateX(-50%). */
  centerX?: boolean;
  /** Highlight sweep timing window in seconds (completes by 1.45s so static previews show it fully swept). */
  highlightStart?: number;
  highlightEnd?: number;
  /** Optional exit animation duration in seconds; 0 by default so the graphic survives at full presence until the cut. */
  exitDuration?: number;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildTickerMarkup(spec: TickerBackdropSpec): string {
  const rows = spec.rows ?? 11;
  const unit = escapeHtml(spec.tickerText.toUpperCase());
  const repeatCount = spec.mode === "full" ? 6 : 4;
  const segments = Array.from({ length: repeatCount }, () => `<span data-slot="ticker">${unit}</span>`).join("");
  const rowMarkup = Array.from({ length: rows }, (_, i) => {
    const tone = i % 2 === 0 ? "is-primary" : "is-secondary";
    return `<div class="ff-ticker-row ${tone}" data-row="${i}">
        <div class="ff-ticker-track">
          <div class="ff-ticker-set">${segments}</div>
          <div class="ff-ticker-set" aria-hidden="true">${segments}</div>
        </div>
      </div>`;
  }).join("\n      ");
  const fluteCols = spec.mode === "full" ? 16 : 8;
  const fluteMarkup = Array.from({ length: fluteCols }, (_, i) =>
    `<div class="ff-flute" data-flute="${i}"><div class="ff-ribbon"></div></div>`,
  ).join("");
  const seamMarkup = spec.mode === "rail-right"
    ? `<div class="ff-seam"><div class="ff-seam-prism" id="ff-seam-prism"></div></div>`
    : "";
  return `<div class="ff-backdrop is-${spec.mode}" id="ff-backdrop" aria-hidden="true">
    <div class="ff-glow ff-glow-warm" id="ff-glow-warm"></div>
    <div class="ff-glow ff-glow-violet" id="ff-glow-violet"></div>
    <div class="ff-flutes" id="ff-flutes">${fluteMarkup}</div>
    <div class="ff-ticker-grid">
      ${rowMarkup}
    </div>
    <div class="ff-steps"></div>
    ${seamMarkup}
  </div>`;
}

/**
 * Assemble a self-contained 1920x1080 Forward Future editorial card motion graphic.
 * Follows the Forward Future Brand Guide with restrained FF Orange usage:
 * - Primary surfaces: FF Charcoal (#101010 / #191918) & FF Light (#FAF8F7)
 * - Primary brand accent: FF Violet (#CCA5FF), paired with Butter (#FDF3BA) for tweet highlights
 * - Sparing brand spark: FF Orange (#FF5033) reserved strictly for tiny intentional touches (tag square & short rule tip)
 * - Sharp 0px architectural geometry, 8px grid, subtle stepped horizon motif, sentence-case bold sans + mono labels
 * - Seamless infinite slow-scrolling background ticker text driven deterministically by `window.scarletSeek(seconds)`
 * - Generic system font stacks first so headless Chrome renders cleanly on macOS, Windows, and Linux with zero missing fonts.
 */
function buildEditorialCardHtml(opts: EditorialCardPageOptions): string {
  const duration = opts.duration;
  const enterX = opts.enterX ?? 68;
  const enterY = opts.enterY ?? 0;
  const centerX = Boolean(opts.centerX);
  const centerY = Boolean(opts.centerY);
  const hlStart = opts.highlightStart ?? 0.72;
  const hlEnd = opts.highlightEnd ?? 1.42;
  const exitDuration = opts.exitDuration ?? 0;
  const opaque = opts.backdrop?.mode === "full";
  const backdropMode = opts.backdrop?.mode ?? "none";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(opts.title)}</title>
<style>
  :root {
    --ff-orange: #FF5033;
    --ff-charcoal: #101010;
    --ff-charcoal-90: #181817;
    --ff-charcoal-80: #262625;
    --ff-charcoal-60: #42423F;
    --ff-light: #FAF8F7;
    --ff-light-70: #A2A19B;
    --ff-light-40: #E0DBC7;
    --ff-violet: #CCA5FF;
    --ff-butter: #FDF3BA;
    --ff-sans: system-ui, -apple-system, "Inter", "Arial", Helvetica, sans-serif;
    --ff-mono: ui-monospace, "IBM Plex Mono", "Menlo", Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px;
    height: 1080px;
    overflow: hidden;
    background: ${opaque ? "var(--ff-charcoal)" : "transparent"};
    font-family: var(--ff-sans);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  .ff-stage {
    position: relative;
    width: 1920px;
    height: 1080px;
    overflow: hidden;
  }

  /* Forward Future architectural Charcoal backdrops with subtle moving smoked flutes and spectrum seam line */
  .ff-scrim {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 1;
    will-change: opacity;
  }
  .ff-scrim.is-right {
    background: linear-gradient(
      90deg,
      rgba(8, 8, 10, 0) 54%,
      rgba(8, 8, 10, 0.52) 69%,
      rgba(8, 8, 10, 0.80) 88%,
      rgba(8, 8, 10, 0.86) 100%
    );
  }
  .ff-scrim.is-left {
    background: linear-gradient(
      270deg,
      rgba(8, 8, 10, 0) 54%,
      rgba(8, 8, 10, 0.52) 69%,
      rgba(8, 8, 10, 0.80) 88%,
      rgba(8, 8, 10, 0.86) 100%
    );
  }
  .ff-backdrop {
    position: absolute;
    top: 0;
    bottom: 0;
    overflow: hidden;
    will-change: transform, opacity;
  }
  .ff-backdrop.is-rail-right {
    left: 1344px;
    width: 576px;
    background: var(--ff-charcoal);
    box-shadow: -24px 0 58px rgba(0, 0, 0, 0.48);
  }
  .ff-backdrop.is-full {
    left: 0;
    width: 1920px;
    background: var(--ff-charcoal);
  }
  .ff-backdrop.is-full::before {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    height: 3px;
    background: linear-gradient(90deg, rgba(204, 165, 255, 0.72) 0%, rgba(192, 216, 216, 0.68) 12%, rgba(253, 243, 186, 0.72) 22%, rgba(255, 80, 51, 0.85) 36%, rgba(255, 80, 51, 0.35) 100%);
    z-index: 3;
  }

  /* Super subtle ambient warmth & smoked vertical flutes echoing Forward Future Brand Guidelines pp. 35–38 */
  .ff-glow {
    position: absolute;
    border-radius: 50%;
    pointer-events: none;
    z-index: 0;
    will-change: transform;
  }
  .ff-glow-warm {
    left: 22%;
    top: -200px;
    width: 118%;
    height: 780px;
    background: radial-gradient(ellipse at center, rgba(255, 80, 51, 0.105) 0%, rgba(255, 80, 51, 0.032) 44%, transparent 72%);
  }
  .ff-glow-violet {
    left: -18%;
    top: 400px;
    width: 108%;
    height: 760px;
    background: radial-gradient(ellipse at center, rgba(204, 165, 255, 0.065) 0%, rgba(192, 216, 216, 0.022) 45%, transparent 72%);
  }
  .ff-flutes {
    position: absolute;
    inset: 0;
    display: flex;
    pointer-events: none;
    z-index: 0;
  }
  .ff-flute {
    position: relative;
    flex: 1 1 0;
    height: 100%;
    overflow: hidden;
    background: linear-gradient(90deg, rgba(255, 255, 255, 0.018) 0%, rgba(255, 255, 255, 0.003) 20%, rgba(0, 0, 0, 0) 64%, rgba(0, 0, 0, 0.17) 96%, rgba(255, 255, 255, 0.011) 100%);
  }
  .ff-ribbon {
    position: absolute;
    left: 0;
    top: 0;
    width: 100%;
    height: 960px;
    will-change: transform;
  }
  .ff-backdrop.is-full .ff-ribbon {
    opacity: 0.62;
  }

  /* Forward Future vertical spectrum seam line along the overlapping 1/3 rail (Brand Guidelines p. 60) */
  .ff-seam {
    position: absolute;
    left: 0;
    top: 0;
    width: 3px;
    height: 1080px;
    overflow: hidden;
    z-index: 3;
    pointer-events: none;
    background: linear-gradient(180deg, rgba(255, 80, 51, 0.34) 0%, rgba(255, 80, 51, 0.68) 46%, rgba(255, 80, 51, 0.30) 100%);
  }
  .ff-seam-prism {
    position: absolute;
    left: 0;
    top: 40px;
    width: 3px;
    height: 380px;
    background: linear-gradient(180deg, transparent 0%, rgba(204, 165, 255, 0.94) 18%, rgba(192, 216, 216, 0.92) 34%, rgba(253, 243, 186, 0.95) 52%, rgba(255, 80, 51, 0.98) 70%, transparent 100%);
    will-change: transform;
  }

  /* Signature stepped corner in understated FF Orange (sparing, clean, clear of scrolling text) */
  .ff-steps {
    position: absolute;
    right: 0;
    bottom: 0;
    pointer-events: none;
    z-index: 2;
    background: linear-gradient(315deg, rgba(255, 80, 51, 0.24) 0%, rgba(255, 80, 51, 0.09) 62%, rgba(204, 165, 255, 0.04) 100%);
    clip-path: polygon(100% 0, 100% 100%, 0 100%, 0 84%, 17% 84%, 17% 68%, 34% 68%, 34% 52%, 51% 52%, 51% 36%, 68% 36%, 68% 20%, 84% 20%, 84% 0);
  }
  .ff-backdrop.is-rail-right .ff-steps {
    width: 176px;
    height: 162px;
  }
  .ff-backdrop.is-full .ff-steps {
    width: 248px;
    height: 228px;
  }

  /* Seamlessly looping whisper-quiet mono uppercase background text, masked cleanly away from the stepped corner */
  .ff-ticker-grid {
    position: absolute;
    inset: -8px 0;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    padding: 26px 0;
    z-index: 1;
  }
  .ff-backdrop.is-rail-right .ff-ticker-grid {
    -webkit-mask-image: linear-gradient(315deg, transparent 0px, transparent 172px, #000 256px);
    mask-image: linear-gradient(315deg, transparent 0px, transparent 172px, #000 256px);
  }
  .ff-backdrop.is-full .ff-ticker-grid {
    -webkit-mask-image: linear-gradient(315deg, transparent 0px, transparent 234px, #000 340px);
    mask-image: linear-gradient(315deg, transparent 0px, transparent 234px, #000 340px);
  }
  .ff-ticker-row {
    width: 100%;
    overflow: hidden;
    white-space: nowrap;
    font-family: var(--ff-mono);
    font-size: 24px;
    font-weight: 500;
    letter-spacing: 0.16em;
    line-height: 1;
    text-transform: uppercase;
  }
  .ff-ticker-track {
    display: flex;
    width: max-content;
    will-change: transform;
  }
  .ff-ticker-set {
    display: flex;
    align-items: center;
    gap: 72px;
    padding-right: 72px;
    flex: none;
  }
  .ff-ticker-row.is-primary {
    color: rgba(250, 248, 247, 0.065);
  }
  .ff-ticker-row.is-secondary {
    color: rgba(204, 165, 255, 0.075);
  }

  /* Crisp sharp-cornered FF Light editorial card (0px radius, 8px grid, sparing FF Orange vertical accent line) */
  .ff-card {
    position: absolute;
    z-index: 4;
    background: var(--ff-light);
    border-radius: 0;
    border: 1px solid rgba(16, 16, 16, 0.16);
    border-left: 8px solid var(--ff-orange);
    color: var(--ff-charcoal);
    box-shadow: ${opaque
      ? "0 36px 88px rgba(0, 0, 0, 0.56), 0 8px 24px rgba(0, 0, 0, 0.32)"
      : "0 34px 80px rgba(0, 0, 0, 0.48), 0 10px 26px rgba(0, 0, 0, 0.28)"};
    will-change: transform, opacity;
  }

  /* Editorial masthead */
  .ff-masthead {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 20px;
    padding-bottom: 16px;
  }
  .ff-mast-left {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .ff-x-mark {
    width: 28px;
    height: 28px;
    display: block;
    color: var(--ff-charcoal);
  }
  .ff-pub-name {
    font-size: 24px;
    font-weight: 800;
    letter-spacing: -0.03em;
    color: var(--ff-charcoal);
    line-height: 1;
  }
  .ff-dateline {
    font-family: var(--ff-mono);
    font-size: 14px;
    font-weight: 500;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--ff-charcoal-60);
    font-variant-numeric: tabular-nums;
  }
  .ff-kind-tag {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 4px 10px;
    background: var(--ff-charcoal);
    color: var(--ff-light);
    font-family: var(--ff-mono);
    font-size: 13px;
    font-weight: 500;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  /* Tiny sparing FF Orange brand spark */
  .ff-kind-dot {
    width: 7px;
    height: 7px;
    background: var(--ff-orange);
    display: inline-block;
    flex: none;
  }
  .ff-rule {
    position: relative;
    height: 2px;
    width: 100%;
    background: var(--ff-charcoal);
    margin-bottom: 26px;
  }
  .ff-rule::before {
    content: "";
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 40px;
    background: var(--ff-orange);
  }

  /* Tweet / social author block */
  .ff-author {
    display: flex;
    align-items: center;
    gap: 16px;
    margin-bottom: 24px;
  }
  .ff-avatar {
    width: 64px;
    height: 64px;
    border-radius: 0;
    background: var(--ff-charcoal);
    color: var(--ff-light);
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--ff-mono);
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.02em;
    flex: none;
  }
  .ff-avatar.is-violet {
    background: var(--ff-violet);
    color: var(--ff-charcoal);
  }
  .ff-author-meta {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .ff-author-name-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .ff-author-name {
    font-size: 28px;
    font-weight: 700;
    color: var(--ff-charcoal);
    line-height: 1.1;
    letter-spacing: -0.04em;
  }
  .ff-verified {
    width: 20px;
    height: 20px;
    flex: none;
  }
  .ff-handle {
    font-family: var(--ff-mono);
    font-size: 18px;
    color: var(--ff-charcoal-60);
    line-height: 1.2;
  }

  /* Body typography & live Forward Future highlighter sweep */
  .ff-body {
    font-size: 31px;
    line-height: 1.38;
    color: var(--ff-charcoal);
    letter-spacing: -0.015em;
  }
  .ff-body p + p {
    margin-top: 20px;
  }
  .ff-link {
    display: inline-block;
    margin-top: 20px;
    font-family: var(--ff-mono);
    font-size: 20px;
    font-weight: 500;
    color: var(--ff-charcoal);
    border-bottom: 2px solid var(--ff-violet);
    padding-bottom: 2px;
  }
  .ff-hl-wrap {
    margin-top: 24px;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }
  .ff-hl-line {
    display: inline-block;
    padding: 4px 12px 5px;
    margin-left: -12px;
    background-image: linear-gradient(var(--ff-violet), var(--ff-violet));
    background-repeat: no-repeat;
    background-position: left center;
    background-size: 0% 100%;
    color: var(--ff-charcoal);
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .ff-hl-line.is-butter {
    background-image: linear-gradient(var(--ff-butter), var(--ff-butter));
    box-shadow: inset 0 -2px 0 rgba(16, 16, 16, 0.22);
  }

  /* Article typography (sentence-case bold headlines per Forward Future Brand Guide) */
  .ff-kicker {
    font-family: var(--ff-mono);
    font-size: 15px;
    font-weight: 500;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--ff-charcoal-60);
    margin-bottom: 12px;
  }
  .ff-headline {
    font-size: 38px;
    font-weight: 700;
    line-height: 1.1;
    letter-spacing: -0.045em;
    color: var(--ff-charcoal);
    margin-bottom: 16px;
  }
  .ff-byline {
    font-family: var(--ff-mono);
    font-size: 16px;
    color: var(--ff-charcoal-60);
    margin-bottom: 22px;
    padding-bottom: 16px;
    border-bottom: 1px solid var(--ff-light-40);
  }
  .ff-excerpt {
    font-size: 26px;
    line-height: 1.44;
    color: var(--ff-charcoal-80);
  }

  /* Card footer */
  .ff-foot {
    margin-top: 26px;
    padding-top: 16px;
    border-top: 1px solid var(--ff-light-40);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    font-family: var(--ff-mono);
    font-size: 15px;
    color: var(--ff-charcoal-60);
    font-variant-numeric: tabular-nums;
  }
  .ff-foot strong {
    color: var(--ff-charcoal);
    font-weight: 700;
  }

  /* Native X engagement stat counter bar (replies, reposts, likes, impressions/views) */
  .ff-x-stats {
    margin-top: 26px;
    padding-top: 18px;
    border-top: 1px solid var(--ff-light-40);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    font-family: var(--ff-sans);
    font-size: 18px;
    font-weight: 500;
    color: #536471;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.01em;
    line-height: 1;
  }
  .ff-x-stat {
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .ff-x-stat-actions {
    display: inline-flex;
    align-items: center;
    gap: 14px;
  }
  .ff-x-ico {
    width: 21px;
    height: 21px;
    display: block;
    flex: none;
  }

  ${opts.cardCss}
</style>
</head>
<body>
<div class="ff-stage">
  ${opts.scrim ? `<div class="ff-scrim is-${opts.scrim}" id="ff-scrim" aria-hidden="true"></div>` : ""}
  ${opts.backdrop ? buildTickerMarkup(opts.backdrop) : ""}
  <article class="ff-card" id="ff-card">
    ${opts.cardHtml}
  </article>
</div>
<script>
(() => {
  const DURATION = ${duration};
  const BACKDROP_MODE = ${JSON.stringify(backdropMode)};
  const ENTER_X = ${enterX};
  const ENTER_Y = ${enterY};
  const CENTER_X = ${centerX};
  const CENTER_Y = ${centerY};
  const HL_START = ${hlStart};
  const HL_END = ${hlEnd};
  const EXIT_DUR = ${exitDuration};

  const scrim = document.getElementById("ff-scrim");
  const backdrop = document.getElementById("ff-backdrop");
  const glowWarm = document.getElementById("ff-glow-warm");
  const glowViolet = document.getElementById("ff-glow-violet");
  const seamPrism = document.getElementById("ff-seam-prism");
  const card = document.getElementById("ff-card");
  const hlLines = Array.from(document.querySelectorAll(".ff-hl-line"));

  // Prepare subtle moving Forward Future smoked vertical flutes
  const fluteSpecs = [
    ["rgba(255,80,51,.10)", "rgba(255,162,115,.032)", 0.48, 0.2, 220, 40],
    ["rgba(204,165,255,.072)", "rgba(255,80,51,.026)", 0.39, 1.5, 200, 120],
    ["rgba(255,80,51,.078)", "rgba(253,243,186,.026)", 0.54, 2.7, 240, -40],
    ["rgba(192,216,216,.052)", "rgba(204,165,255,.042)", 0.35, 3.9, 185, 150],
    ["rgba(255,80,51,.108)", "rgba(204,165,255,.034)", 0.46, 5.0, 230, 20],
    ["rgba(255,162,115,.064)", "rgba(255,80,51,.034)", 0.42, 0.8, 210, 160],
    ["rgba(204,165,255,.080)", "rgba(192,216,216,.028)", 0.52, 2.1, 225, -20],
    ["rgba(255,80,51,.090)", "rgba(253,243,186,.028)", 0.40, 3.4, 205, 100],
  ];
  const fluteRibbons = [];
  if (backdrop) {
    const ribbonEls = Array.from(backdrop.querySelectorAll(".ff-ribbon"));
    for (let i = 0; i < ribbonEls.length; i++) {
      const sp = fluteSpecs[i % fluteSpecs.length];
      ribbonEls[i].style.top = sp[5] + "px";
      ribbonEls[i].style.background =
        "linear-gradient(180deg,transparent 0%,transparent 12%," + sp[1] + " 32%," + sp[0] + " 50%," + sp[1] + " 68%,transparent 88%,transparent 100%)";
      fluteRibbons.push([ribbonEls[i], sp[2], sp[3], sp[4]]);
    }
  }

  // Prepare seamlessly looping slow-scrolling ticker tracks (even if edited to a short phrase)
  const rowMeta = [];
  if (backdrop) {
    const minSetWidth = Math.max(backdrop.clientWidth || 640, 640) + 160;
    const rowEls = Array.from(backdrop.querySelectorAll(".ff-ticker-row"));
    for (let i = 0; i < rowEls.length; i++) {
      const track = rowEls[i].querySelector(".ff-ticker-track");
      const sets = rowEls[i].querySelectorAll(".ff-ticker-set");
      if (!track || sets.length < 2) continue;
      const firstSet = sets[0];
      const secondSet = sets[1];
      let guard = 0;
      while (firstSet.getBoundingClientRect().width < minSetWidth && guard < 10) {
        const cloneHtml = firstSet.innerHTML;
        firstSet.insertAdjacentHTML("beforeend", cloneHtml);
        secondSet.insertAdjacentHTML("beforeend", cloneHtml);
        guard++;
      }
      const cycle = Math.max(240, firstSet.getBoundingClientRect().width || 1200);
      rowMeta.push({
        track,
        cycle,
        dir: i % 2 === 0 ? -1 : 1,
        baseOffset: (i * 173) % cycle,
        // Super subtle slow horizontal drift (22–34 px/s at 1080p)
        speed: 22 + (i % 3) * 6,
      });
    }
  }

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const easeOutCubic = (v) => 1 - Math.pow(1 - clamp01(v), 3);
  const easeInCubic = (v) => Math.pow(clamp01(v), 3);

  window.scarletSeek = function(seconds) {
    const t = Math.max(0, Number(seconds) || 0);
    const exitStart = Math.max(0.9, DURATION - EXIT_DUR);
    const exitP = EXIT_DUR > 0 && t > exitStart ? easeInCubic((t - exitStart) / EXIT_DUR) : 0;

    // 0. Soft edge scrim wash behind floating cards (fades in smoothly with the card and holds to the cut)
    if (scrim) {
      const scrimIn = easeOutCubic(t / 0.34);
      scrim.style.opacity = String(clamp01(scrimIn * 1.25) * (1 - exitP));
    }

    // 1. Backdrop entrance + super subtle deterministic fluted drift & slow ticker (holds to the cut unless EXIT_DUR > 0)
    if (backdrop) {
      if (BACKDROP_MODE === "rail-right") {
        const bgIn = easeOutCubic(t / 0.34);
        const shift = (1 - bgIn) * 580 + exitP * 580;
        backdrop.style.transform = "translate3d(" + shift.toFixed(2) + "px, 0, 0)";
        backdrop.style.opacity = String(clamp01(bgIn * 1.4) * (1 - exitP));
      } else {
        const bgIn = easeOutCubic(t / 0.28);
        backdrop.style.opacity = String(bgIn * (1 - exitP * 0.85));
      }
      if (glowWarm) {
        glowWarm.style.transform = "translate3d(" + (Math.sin(t * 0.42) * 38).toFixed(2) + "px," + (Math.cos(t * 0.32) * 58).toFixed(2) + "px,0)";
      }
      if (glowViolet) {
        glowViolet.style.transform = "translate3d(" + (Math.cos(t * 0.35) * 32).toFixed(2) + "px," + (Math.sin(t * 0.28) * 50).toFixed(2) + "px,0)";
      }
      for (let i = 0; i < fluteRibbons.length; i++) {
        const item = fluteRibbons[i];
        const y = Math.sin(t * item[1] + item[2]) * item[3] + Math.cos(t * item[1] * 0.53 + item[2] * 1.7) * (item[3] * 0.32);
        item[0].style.transform = "translate3d(0," + y.toFixed(2) + "px,0)";
      }
      if (seamPrism) {
        seamPrism.style.transform = "translate3d(0," + (Math.sin(t * 0.48) * 140 + 60).toFixed(2) + "px,0)";
      }
      for (let i = 0; i < rowMeta.length; i++) {
        const m = rowMeta[i];
        const raw = m.baseOffset + m.dir * t * m.speed;
        const wrapped = (((raw % m.cycle) + m.cycle) % m.cycle) - m.cycle;
        m.track.style.transform = "translate3d(" + wrapped.toFixed(2) + "px, 0, 0)";
      }
    }

    // 2. Crisp Forward Future card entrance and subtle continuous life (holds to the cut unless EXIT_DUR > 0)
    const cardDelay = BACKDROP_MODE === "none" ? 0 : 0.08;
    const cardIn = easeOutCubic((t - cardDelay) / 0.34);
    const settleFrac = clamp01((t - 0.45) / Math.max(1, DURATION - 0.8));
    const scale = 0.98 + 0.02 * cardIn + 0.012 * settleFrac - 0.012 * exitP;
    const dx = (1 - cardIn) * ENTER_X + exitP * ENTER_X * 0.85;
    const dy = (1 - cardIn) * ENTER_Y + exitP * (ENTER_Y || 12);
    const tx = CENTER_X ? "calc(-50% + " + dx.toFixed(2) + "px)" : dx.toFixed(2) + "px";
    const ty = CENTER_Y ? "calc(-50% + " + dy.toFixed(2) + "px)" : dy.toFixed(2) + "px";
    card.style.transform = "translate3d(" + tx + ", " + ty + ", 0) scale(" + scale.toFixed(4) + ")";
    card.style.opacity = String(clamp01(cardIn * 1.4) * (1 - exitP));

    // 3. Staggered line-by-line animated highlighter sweep
    if (hlLines.length > 0) {
      const span = Math.max(0.15, HL_END - HL_START);
      const perLine = span / hlLines.length;
      for (let i = 0; i < hlLines.length; i++) {
        const lineStart = HL_START + i * perLine * 0.86;
        const lineDur = perLine * 1.14;
        const p = easeOutCubic((t - lineStart) / lineDur);
        hlLines[i].style.backgroundSize = (p * 100).toFixed(2) + "% 100%";
      }
    }
  };

  window.scarletSeek(1.5);
})();
</script>
</body>
</html>`;
}

const X_ICON_SVG = `<svg class="ff-x-mark" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>`;

const VERIFIED_BADGE_SVG = `<svg class="ff-verified" data-slot-toggle="verified" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="2" y="2" width="20" height="20" fill="#CCA5FF"/><path d="M7.5 12.4l3 3 6-6.2" stroke="#101010" stroke-width="2.6" stroke-linecap="square" stroke-linejoin="miter"/></svg>`;

const X_REPLY_SVG = `<svg class="ff-x-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.13 0 2.96-1.607 5.68-4.196 7.11l-8.054 4.46v-3.69h-.067c-4.49.1-8.183-3.51-8.183-8.01zm8.005-6c-3.317 0-6.005 2.69-6.005 6 0 3.37 2.77 6.08 6.138 6.01l.351-.01h1.761v2.3l5.087-2.81c1.951-1.08 3.163-3.13 3.163-5.36 0-3.39-2.744-6.13-6.129-6.13H9.756z"/></svg>`;
const X_REPOST_SVG = `<svg class="ff-x-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4.5 3.88l4.432 4.14-1.364 1.46L5.5 7.55V16c0 1.1.896 2 2 2H13v2H7.5c-2.209 0-4-1.79-4-4V7.55L1.432 9.48.068 8.02 4.5 3.88zM16.5 6H11V4h5.5c2.209 0 4 1.79 4 4v8.45l2.068-1.93 1.364 1.46-4.432 4.14-4.432-4.14 1.364-1.46 2.068 1.93V8c0-1.1-.896-2-2-2z"/></svg>`;
const X_LIKE_SVG = `<svg class="ff-x-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z"/></svg>`;
const X_VIEWS_SVG = `<svg class="ff-x-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z"/></svg>`;
const X_BOOKMARK_SVG = `<svg class="ff-x-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4 4.5C4 3.12 5.119 2 6.5 2h11C18.881 2 20 3.12 20 4.5v18.44l-8-5.71-8 5.71V4.5zM6.5 4c-.276 0-.5.22-.5.5v14.56l6-4.29 6 4.29V4.5c0-.28-.224-.5-.5-.5h-11z"/></svg>`;
const X_SHARE_SVG = `<svg class="ff-x-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.59l5.7 5.7-1.41 1.42L13 6.41V16h-2V6.41l-3.3 3.3-1.41-1.42L12 2.59zM21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z"/></svg>`;

function buildXStatsMarkup(sample: { replies: string; reposts: string; likes: string; views: string }): string {
  return `<footer class="ff-x-stats">
          <span class="ff-x-stat">${X_REPLY_SVG}<span data-slot="replies" data-slot-optional>${escapeHtml(sample.replies)}</span></span>
          <span class="ff-x-stat">${X_REPOST_SVG}<span data-slot="reposts" data-slot-optional>${escapeHtml(sample.reposts)}</span></span>
          <span class="ff-x-stat">${X_LIKE_SVG}<span data-slot="likes" data-slot-optional>${escapeHtml(sample.likes)}</span></span>
          <span class="ff-x-stat">${X_VIEWS_SVG}<span data-slot="views" data-slot-optional>${escapeHtml(sample.views)}</span></span>
          <span class="ff-x-stat-actions">${X_BOOKMARK_SVG}${X_SHARE_SVG}</span>
        </footer>`;
}

const SAMPLE_PORTRAIT_SVG_URI =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="984" height="1168" viewBox="0 0 984 1168" fill="none">` +
      `<defs>` +
      `<linearGradient id="bg" x1="0" y1="0" x2="984" y2="1168" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0%" stop-color="#34353A"/>` +
      `<stop offset="52%" stop-color="#222327"/>` +
      `<stop offset="100%" stop-color="#141417"/>` +
      `</linearGradient>` +
      `<radialGradient id="key" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(560 320) rotate(120) scale(640 520)">` +
      `<stop offset="0%" stop-color="#FAF8F7" stop-opacity="0.16"/>` +
      `<stop offset="100%" stop-color="#FAF8F7" stop-opacity="0"/>` +
      `</radialGradient>` +
      `</defs>` +
      `<rect width="984" height="1168" fill="url(#bg)"/>` +
      `<rect width="984" height="1168" fill="url(#key)"/>` +
      `<circle cx="492" cy="404" r="168" fill="#52535A"/>` +
      `<path d="M188 1060C208 824 336 694 492 694C648 694 776 824 796 1060V1168H188V1060Z" fill="#3E3F46"/>` +
      `</svg>`,
  );

function buildFloatingPhotoCardHtml(opts: {
  title: string;
  duration: number;
  name: string;
  subtitle: string;
  exitDuration?: number;
}): string {
  const duration = opts.duration;
  const exitDuration = opts.exitDuration ?? 0;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(opts.title)}</title>
<style>
  :root {
    --ff-orange: #FF5033;
    --ff-charcoal: #101010;
    --ff-charcoal-90: #181817;
    --ff-light: #FAF8F7;
    --ff-violet: #CCA5FF;
    --ff-butter: #FDF3BA;
    --ff-sans: system-ui, -apple-system, "Inter", "Arial", Helvetica, sans-serif;
    --ff-mono: ui-monospace, "IBM Plex Mono", "Menlo", Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px;
    height: 1080px;
    overflow: hidden;
    background: transparent;
    font-family: var(--ff-sans);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  .ff-stage {
    position: relative;
    width: 1920px;
    height: 1080px;
    overflow: hidden;
  }
  /* Soft dark edge wash behind the floating photo to quiet busy studio shelves while keeping the speaker clear */
  .ff-scrim {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 1;
    background: linear-gradient(
      90deg,
      rgba(8, 8, 10, 0) 54%,
      rgba(8, 8, 10, 0.52) 69%,
      rgba(8, 8, 10, 0.80) 88%,
      rgba(8, 8, 10, 0.86) 100%
    );
    will-change: opacity;
  }
  .ff-photo-card {
    position: absolute;
    right: 64px;
    top: 118px;
    width: 492px;
    height: 584px;
    z-index: 4;
    border-radius: 12px;
    overflow: hidden;
    background: var(--ff-charcoal);
    box-shadow:
      0 28px 68px rgba(0, 0, 0, 0.88),
      0 8px 22px rgba(0, 0, 0, 0.65),
      0 0 0 1px rgba(255, 255, 255, 0.24);
    will-change: transform, opacity;
  }
  .ff-photo-card::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: 12px;
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.28),
      inset 0 -1px 0 rgba(255, 255, 255, 0.14);
    pointer-events: none;
    z-index: 4;
  }
  .ff-photo-img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center 20%;
    display: block;
  }
  .ff-photo-caption {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 2;
    padding: 110px 30px 26px;
    background: linear-gradient(
      180deg,
      rgba(16, 16, 16, 0) 0%,
      rgba(16, 16, 16, 0.72) 48%,
      rgba(16, 16, 16, 0.96) 100%
    );
  }
  .ff-photo-name {
    font-size: 38px;
    font-weight: 700;
    letter-spacing: -0.025em;
    line-height: 1.12;
    color: var(--ff-light);
    text-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  }
  .ff-photo-sub {
    margin-top: 6px;
    font-size: 20px;
    font-weight: 500;
    line-height: 1.28;
    color: rgba(250, 248, 247, 0.74);
  }
  .ff-photo-accent {
    margin-top: 14px;
    width: 112px;
    height: 4px;
    border-radius: 2px;
    background: linear-gradient(90deg, #CCA5FF 0%, #C0D8D8 16%, #FDF3BA 32%, #FF5033 58%, #FF5033 100%);
  }
</style>
</head>
<body>
<div class="ff-stage">
  <div class="ff-scrim is-right" id="ff-scrim" aria-hidden="true"></div>
  <figure class="ff-photo-card" id="ff-card">
    <img class="ff-photo-img" data-slot-src="photo" src="${SAMPLE_PORTRAIT_SVG_URI}" alt="" />
    <figcaption class="ff-photo-caption">
      <div class="ff-photo-name" data-slot="name">${escapeHtml(opts.name)}</div>
      <div class="ff-photo-sub" data-slot="subtitle" data-slot-optional>${escapeHtml(opts.subtitle)}</div>
      <div class="ff-photo-accent" aria-hidden="true"></div>
    </figcaption>
  </figure>
</div>
<script>
(() => {
  const DURATION = ${duration};
  const EXIT_DUR = ${exitDuration};

  const scrim = document.getElementById("ff-scrim");
  const card = document.getElementById("ff-card");

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const easeOutCubic = (v) => 1 - Math.pow(1 - clamp01(v), 3);
  const easeInCubic = (v) => Math.pow(clamp01(v), 3);

  window.scarletSeek = function(seconds) {
    const t = Math.max(0, Number(seconds) || 0);
    const exitStart = Math.max(0.9, DURATION - EXIT_DUR);
    const exitP = EXIT_DUR > 0 && t > exitStart ? easeInCubic((t - exitStart) / EXIT_DUR) : 0;

    const pIn = easeOutCubic(t / 0.34);
    scrim.style.opacity = String(clamp01(pIn * 1.25) * (1 - exitP));

    const settleFrac = clamp01((t - 0.45) / Math.max(1, DURATION - 0.8));
    const scale = 0.97 + 0.03 * pIn + 0.012 * settleFrac - 0.014 * exitP;
    const dx = (1 - pIn) * 40 + exitP * 34;
    const dy = (1 - pIn) * 14 + exitP * 12;
    card.style.transform = "translate3d(" + dx.toFixed(2) + "px, " + dy.toFixed(2) + "px, 0) scale(" + scale.toFixed(4) + ")";
    card.style.opacity = String(clamp01(pIn * 1.4) * (1 - exitP));
  };

  window.scarletSeek(1.5);
})();
</script>
</body>
</html>`;
}

/**
 * Ready-to-use, editable Forward Future HTML motion graphic templates for tweets, social posts, and articles.
 * Anchored in FF Charcoal & FF Light with a light sprinkling of Forward Future brand design: dark smoked vertical
 * flutes with super subtle ambient movement, vertical Forward Future spectrum seam line, understated stepped corner,
 * and whisper-quiet scrolling mono ticker text.
 * Covers three dynamic framing options:
 * - Overlapping 1/3 side-rail cards (speaker left, right 1/3 FF Charcoal moving fluted rail + spectrum seam, card bridging the seam so it reads larger)
 * - Background-free over-the-shoulder floating card directly over live camera (no background panel)
 * - Full-screen editorial stages (for longer readings or dense passages that genuinely need the whole frame)
 */
export const NEWSROOM_CARD_GRAPHICS: StyleGuideGraphic[] = [
  {
    id: "gfx_ff_rail_tweet",
    name: "Side-rail tweet",
    kind: "graphic",
    editableText: true,
    duration: 6,
    width: 1920,
    height: 1080,
    hasAlpha: true,
    placement: "right 1/3 rail (overlapping)",
    usageRule: "Overlap a large FF Light tweet card across the subtle moving Forward Future 1/3 fluted right rail while the speaker stays on the left",
    html: buildEditorialCardHtml({
      title: "Forward Future side-rail tweet",
      duration: 6,
      backdrop: { tickerText: "FORWARD FUTURE // OPEN BENCHMARKS", mode: "rail-right", rows: 11 },
      centerY: true,
      enterX: 80,
      cardCss: `
        .ff-card {
          left: 1112px;
          top: 50%;
          width: 752px;
          padding: 36px 40px 36px;
        }
      `,
      cardHtml: `
        <header class="ff-masthead">
          <div class="ff-mast-left">
            ${X_ICON_SVG}
            <div class="ff-dateline" data-slot="dateline">DEC. 2, 2026 // 09:14 ET</div>
          </div>
          <span class="ff-kind-tag"><span class="ff-kind-dot"></span><span data-slot="tag">POST</span></span>
        </header>
        <div class="ff-rule"></div>
        <div class="ff-author">
          <div class="ff-avatar" data-slot="avatar">AR</div>
          <div class="ff-author-meta">
            <div class="ff-author-name-row">
              <span class="ff-author-name" data-slot="authorName">Alex Rivera</span>
              ${VERIFIED_BADGE_SVG}
            </div>
            <span class="ff-handle" data-slot="handle">@arivera</span>
          </div>
        </div>
        <div class="ff-body">
          <p data-slot="body">Open Compute Review — independent benchmark notes are now live.</p>
          <div class="ff-hl-wrap" data-slot-lines="highlight" data-slot-optional>
            <span class="ff-hl-line is-butter">Every test ran locally on a single desktop.</span>
          </div>
          <span class="ff-link" data-slot="link" data-slot-optional>opencompute.org/report</span>
        </div>
        ${buildXStatsMarkup({ replies: "1.4K", reposts: "4.2K", likes: "38.6K", views: "2.4M" })}
      `,
    }),
  },
  {
    id: "gfx_ff_full_tweet",
    name: "Full-screen tweet",
    kind: "graphic",
    editableText: true,
    duration: 7,
    width: 1920,
    height: 1080,
    hasAlpha: false,
    placement: "full screen",
    usageRule: "Full-bleed FF Charcoal stage with slowly scrolling mono text, clean FF Orange stepped corner triangle, centered FF Light tweet card, and animated highlight sweep",
    html: buildEditorialCardHtml({
      title: "Forward Future full-screen tweet",
      duration: 7,
      backdrop: { tickerText: "FORWARD FUTURE // REAL WORLD RESULTS", mode: "full", rows: 12 },
      centerX: true,
      centerY: true,
      enterX: 0,
      enterY: 36,
      cardCss: `
        .ff-card {
          left: 50%;
          top: 50%;
          width: 1024px;
          padding: 48px 56px 48px;
        }
        .ff-x-mark { width: 32px; height: 32px; }
        .ff-avatar { width: 72px; height: 72px; font-size: 26px; }
        .ff-author-name { font-size: 34px; }
        .ff-handle { font-size: 22px; }
        .ff-body { font-size: 36px; line-height: 1.42; }
        .ff-hl-wrap { margin-top: 32px; gap: 10px; }
        .ff-x-stats { margin-top: 34px; padding-top: 22px; font-size: 21px; }
        .ff-x-ico { width: 25px; height: 25px; }
      `,
      cardHtml: `
        <header class="ff-masthead">
          <div class="ff-mast-left">
            ${X_ICON_SVG}
            <div class="ff-dateline" data-slot="dateline">DEC. 2, 2026 // 18:01 ET</div>
          </div>
          <span class="ff-kind-tag"><span class="ff-kind-dot"></span><span data-slot="tag">POST</span></span>
        </header>
        <div class="ff-rule"></div>
        <div class="ff-author">
          <div class="ff-avatar is-violet" data-slot="avatar">SL</div>
          <div class="ff-author-meta">
            <div class="ff-author-name-row">
              <span class="ff-author-name" data-slot="authorName">Signal Labs</span>
              ${VERIFIED_BADGE_SVG}
            </div>
            <span class="ff-handle" data-slot="handle">@SignalLabsAI</span>
          </div>
        </div>
        <div class="ff-body">
          <p data-slot="body">Today, we published open evaluations measuring local video-editing latency, frame accuracy, and memory efficiency across everyday studio hardware.</p>
          <div class="ff-hl-wrap" data-slot-lines="highlight" data-slot-optional>
            <span class="ff-hl-line is-butter">The results hold up on standard laptops</span>
            <span class="ff-hl-line is-butter">without sending raw footage to the cloud.</span>
          </div>
        </div>
        ${buildXStatsMarkup({ replies: "2.1K", reposts: "6.8K", likes: "54.2K", views: "3.8M" })}
      `,
    }),
  },
  {
    id: "gfx_ff_rail_article",
    name: "Side-rail article",
    kind: "graphic",
    editableText: true,
    duration: 7,
    width: 1920,
    height: 1080,
    hasAlpha: true,
    placement: "right 1/3 rail (overlapping)",
    usageRule: "Overlap a large FF Light article clipping across the subtle moving Forward Future 1/3 fluted right rail beside the left-framed speaker",
    html: buildEditorialCardHtml({
      title: "Forward Future side-rail article",
      duration: 7,
      backdrop: { tickerText: "FORWARD FUTURE // HARDWARE SHIFT", mode: "rail-right", rows: 11 },
      centerY: true,
      enterX: 80,
      cardCss: `
        .ff-card {
          left: 1112px;
          top: 50%;
          width: 752px;
          padding: 36px 40px 32px;
        }
        .ff-hl-wrap { margin-top: 20px; }
        .ff-hl-line { font-size: 25px; line-height: 1.4; }
      `,
      cardHtml: `
        <header class="ff-masthead">
          <div class="ff-mast-left">
            <div class="ff-pub-name" data-slot="publication">The Signal</div>
            <div class="ff-dateline" data-slot="dateline">DEC. 2, 2026 // TECHNOLOGY</div>
          </div>
          <span class="ff-kind-tag"><span class="ff-kind-dot"></span><span data-slot="tag">ARTICLE</span></span>
        </header>
        <div class="ff-rule"></div>
        <div class="ff-kicker" data-slot="kicker" data-slot-optional>ANALYSIS</div>
        <h1 class="ff-headline" data-slot="headline">Local models close the gap on everyday workstations</h1>
        <div class="ff-byline" data-slot="byline" data-slot-optional>By Jordan Ellis</div>
        <p class="ff-excerpt" data-slot="excerpt">Independent testing across twelve desktop rigs shows quantized weights now hold studio accuracy while running fully offline.</p>
        <div class="ff-hl-wrap" data-slot-lines="highlight" data-slot-optional>
          <span class="ff-hl-line">Inference latency fell 62% with zero cloud calls.</span>
        </div>
        <footer class="ff-foot">
          <span data-slot="footerLeft" data-slot-optional>THESIGNAL.PRESS/LOCAL-MODELS</span>
          <span data-slot="footerRight" data-slot-optional>4 MIN READ</span>
        </footer>
      `,
    }),
  },
  {
    id: "gfx_ff_full_article",
    name: "Full-screen article",
    kind: "graphic",
    editableText: true,
    duration: 8,
    width: 1920,
    height: 1080,
    hasAlpha: false,
    placement: "full screen",
    usageRule: "Full-bleed FF Charcoal stage with slowly scrolling mono text, centered FF Light article excerpt, and animated FF Violet highlight sweep",
    html: buildEditorialCardHtml({
      title: "Forward Future full-screen article",
      duration: 8,
      backdrop: { tickerText: "FORWARD FUTURE // SPECIAL REPORT", mode: "full", rows: 12 },
      centerX: true,
      centerY: true,
      enterX: 0,
      enterY: 36,
      cardCss: `
        .ff-card {
          left: 50%;
          top: 50%;
          width: 1080px;
          padding: 48px 56px 44px;
        }
        .ff-pub-name { font-size: 28px; }
        .ff-headline { font-size: 48px; line-height: 1.08; margin-bottom: 16px; }
        .ff-byline { font-size: 18px; margin-bottom: 24px; padding-bottom: 18px; }
        .ff-excerpt { font-size: 32px; line-height: 1.44; }
        .ff-hl-wrap { margin-top: 26px; gap: 10px; }
        .ff-hl-line { font-size: 31px; line-height: 1.38; }
      `,
      cardHtml: `
        <header class="ff-masthead">
          <div class="ff-mast-left">
            <div class="ff-pub-name" data-slot="publication">The Signal</div>
            <div class="ff-dateline" data-slot="dateline">DEC. 2, 2026 // SPECIAL REPORT</div>
          </div>
          <span class="ff-kind-tag"><span class="ff-kind-dot"></span><span data-slot="tag">ARTICLE</span></span>
        </header>
        <div class="ff-rule"></div>
        <div class="ff-kicker" data-slot="kicker" data-slot-optional>COMPUTE &amp; HARDWARE</div>
        <h1 class="ff-headline" data-slot="headline">Open-weight models now match cloud benchmarks on one desktop</h1>
        <div class="ff-byline" data-slot="byline" data-slot-optional>By Jordan Ellis // San Francisco</div>
        <p class="ff-excerpt" data-slot="excerpt">For three years, flagship reasoning required data-center clusters. New distillation passes and unified memory bandwidth are redrawing that line for creators.</p>
        <div class="ff-hl-wrap" data-slot-lines="highlight" data-slot-optional>
          <span class="ff-hl-line">Teams cut latency by 62 percent while keeping</span>
          <span class="ff-hl-line">every project file local on the editing machine.</span>
        </div>
        <footer class="ff-foot">
          <span data-slot="footerLeft" data-slot-optional>THESIGNAL.PRESS/WORKSTATION-BENCHMARKS</span>
          <span data-slot="footerRight" data-slot-optional>DEC 2026</span>
        </footer>
      `,
    }),
  },
  {
    id: "gfx_ff_pip_card",
    name: "PiP floating card",
    kind: "graphic",
    editableText: true,
    duration: 5,
    width: 1920,
    height: 1080,
    hasAlpha: true,
    placement: "over speaker shoulder (soft edge fade)",
    usageRule: "Float an FF Light post, quote, or headline card over the speaker's shoulder with a soft dark edge wash behind the card, crisp rim, and deep drop shadow so busy backgrounds stay calm",
    html: buildEditorialCardHtml({
      title: "Forward Future PiP floating card",
      duration: 5,
      backdrop: null,
      scrim: "right",
      enterX: 44,
      enterY: 16,
      cardCss: `
        .ff-card {
          right: 64px;
          top: 108px;
          width: 688px;
          padding: 32px 38px 32px;
          box-shadow:
            0 36px 86px rgba(0, 0, 0, 0.74),
            0 10px 26px rgba(0, 0, 0, 0.50),
            0 0 0 1px rgba(255, 255, 255, 0.16);
        }
        .ff-body { font-size: 29px; line-height: 1.38; }
        .ff-hl-wrap { margin-top: 20px; }
        .ff-hl-line { font-size: 27px; }
      `,
      cardHtml: `
        <header class="ff-masthead">
          <div class="ff-mast-left">
            ${X_ICON_SVG}
            <div class="ff-dateline" data-slot="dateline">DEC. 2, 2026 // 11:05 ET</div>
          </div>
          <span class="ff-kind-tag"><span class="ff-kind-dot"></span><span data-slot="tag">POST</span></span>
        </header>
        <div class="ff-rule"></div>
        <div class="ff-author">
          <div class="ff-avatar" data-slot="avatar">ML</div>
          <div class="ff-author-meta">
            <div class="ff-author-name-row">
              <span class="ff-author-name" data-slot="authorName">Maya Lin</span>
              ${VERIFIED_BADGE_SVG}
            </div>
            <span class="ff-handle" data-slot="handle">@mayalin</span>
          </div>
        </div>
        <div class="ff-body">
          <p data-slot="body">Quick update: v2.4 ships with native hardware decode enabled by default.</p>
          <div class="ff-hl-wrap" data-slot-lines="highlight" data-slot-optional>
            <span class="ff-hl-line is-butter">Zero setup required on Apple Silicon.</span>
          </div>
        </div>
        ${buildXStatsMarkup({ replies: "486", reposts: "1.3K", likes: "14.8K", views: "418K" })}
      `,
    }),
  },
  {
    id: "gfx_ff_floating_photo",
    name: "Floating photo card",
    kind: "graphic",
    editableText: true,
    duration: 5,
    width: 1920,
    height: 1080,
    hasAlpha: true,
    placement: "over speaker shoulder (soft edge fade)",
    usageRule: "Float a portrait or photo card over the speaker's shoulder with a soft dark edge fade behind the card, crisp 1px rim, deep shadow, and solid anchored nameplate so it never melts into a dark or busy background",
    html: buildFloatingPhotoCardHtml({
      title: "Forward Future floating photo card",
      duration: 5,
      name: "Alex Rivera",
      subtitle: "AI Researcher",
    }),
  },
];
