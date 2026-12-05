import type { BuiltinStyleGuide } from "../../lib/builtinStyleGuides";

function CleanSpecimen() {
  return (
    <div className="style-specimen-canvas sg-spec-clean">
      <div className="sg-clean-top">
        <span className="sg-clean-pill">
          <span className="sg-clean-pill-num">01</span>
          <span>Opening</span>
        </span>
        <span className="sg-clean-pill sg-clean-stat">
          <span className="sg-clean-dot" />
          <span>3× faster cut</span>
        </span>
      </div>

      <div className="sg-clean-lower">
        <span className="sg-clean-name">Alex Rivera</span>
        <span className="sg-clean-rule" />
        <span className="sg-clean-role">Creative Director</span>
      </div>

      <div className="sg-clean-caption-wrap">
        <div className="sg-clean-caption">
          <span>Make every </span>
          <strong>frame</strong>
          <span> feel effortless</span>
        </div>
      </div>
    </div>
  );
}

function EditorialSpecimen() {
  return (
    <div className="style-specimen-canvas sg-spec-editorial">
      <div className="sg-ed-frame">
        <div className="sg-ed-masthead">
          <span>PART I — PROLOGUE</span>
          <span className="sg-ed-issue">
            <span className="sg-ed-mark" />
            ISSUE 04
          </span>
        </div>

        <div className="sg-ed-spread">
          <div className="sg-ed-headline">
            <span>The Quiet </span>
            <em>Craft</em>
          </div>
          <div className="sg-ed-pull">
            <span className="sg-ed-pull-kicker">NOTE</span>
            <span className="sg-ed-pull-val">“3× faster cut”</span>
          </div>
        </div>

        <div className="sg-ed-foot">
          <div className="sg-ed-plaque">
            <span className="sg-ed-plaque-kicker">INTERVIEW</span>
            <span className="sg-ed-plaque-name">Alex Rivera</span>
            <span className="sg-ed-plaque-role">CREATIVE DIRECTOR</span>
          </div>
          <div className="sg-ed-caption">
            <span>Make every </span>
            <span className="sg-ed-caption-hi">frame</span>
            <span> count</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function TechSpecimen() {
  return (
    <div className="style-specimen-canvas sg-spec-tech">
      <div className="sg-tech-hud">
        <span className="sg-tech-hud-left">
          <span className="sg-tech-led" />
          <span>[01] SYSTEM.SPEC</span>
        </span>
        <span className="sg-tech-hud-right">60FPS · 00:04:12</span>
      </div>

      <div className="sg-tech-mid">
        <div className="sg-tech-pointer">
          <span className="sg-tech-reticle" />
          <span className="sg-tech-leader" />
        </div>
        <div className="sg-tech-callout">
          <span className="sg-tech-corner is-tl" />
          <span className="sg-tech-corner is-tr" />
          <span className="sg-tech-corner is-bl" />
          <span className="sg-tech-corner is-br" />
          <div className="sg-tech-callout-head">
            <span>▸ RENDER_DELTA</span>
            <span className="sg-tech-delta">+82%</span>
          </div>
          <div className="sg-tech-metric">3.2×</div>
          <div className="sg-tech-bars">
            <span className="is-on" />
            <span className="is-on" />
            <span className="is-on" />
            <span className="is-on" />
            <span className="is-on" />
            <span className="is-on" />
            <span />
            <span />
          </div>
        </div>
      </div>

      <div className="sg-tech-bottom">
        <div className="sg-tech-badge">
          <span className="sg-tech-badge-dot" />
          <span className="sg-tech-badge-name">ALEX_RIVERA</span>
          <span className="sg-tech-badge-sep">//</span>
          <span className="sg-tech-badge-role">ENG_LEAD</span>
        </div>
        <div className="sg-tech-caption">
          <span className="sg-tech-prompt">&gt;</span>
          <span> Make every </span>
          <span className="sg-tech-caption-hi">[frame]</span>
          <span> count</span>
        </div>
      </div>
    </div>
  );
}

function BoldSpecimen() {
  return (
    <div className="style-specimen-canvas sg-spec-bold">
      <div className="sg-bold-top">
        <div className="sg-bold-title-block">
          <span className="sg-bold-ep">EP. 01</span>
          <span className="sg-bold-headline">LEVEL UP</span>
        </div>
        <div className="sg-bold-sticker">
          <span className="sg-bold-sticker-val">3× FASTER</span>
          <span className="sg-bold-sticker-sub">CUT SPEED</span>
        </div>
      </div>

      <div className="sg-bold-bottom">
        <div className="sg-bold-tape">
          <span className="sg-bold-tape-name">ALEX RIVERA</span>
          <span className="sg-bold-tape-role">CREATOR</span>
        </div>
        <div className="sg-bold-caption">
          <span>MAKE EVERY </span>
          <span className="sg-bold-caption-hi">FRAME</span>
          <span> COUNT</span>
        </div>
      </div>
    </div>
  );
}

function NewsroomSpecimen() {
  const tickerRows = [
    "FORWARD FUTURE // BENCHMARKS // FORWARD FUTURE",
    "BENCHMARKS // FORWARD FUTURE // BENCHMARKS",
    "FORWARD FUTURE // BENCHMARKS // FORWARD FUTURE",
    "BENCHMARKS // FORWARD FUTURE // BENCHMARKS",
    "FORWARD FUTURE // BENCHMARKS // FORWARD FUTURE",
    "BENCHMARKS // FORWARD FUTURE // BENCHMARKS",
    "FORWARD FUTURE // BENCHMARKS // FORWARD FUTURE",
    "BENCHMARKS // FORWARD FUTURE // BENCHMARKS",
  ];
  return (
    <div className="style-specimen-canvas sg-spec-newsroom">
      <div className="sg-nr-studio">
        <div className="sg-nr-head" />
        <div className="sg-nr-shoulders" />
        <div className="sg-nr-desk" />
      </div>

      <div className="sg-nr-rail">
        <div className="sg-nr-ticker">
          {tickerRows.map((line, i) => (
            <div key={i} className={`sg-nr-ticker-row ${i % 2 === 0 ? "is-light is-scroll-l" : "is-violet is-scroll-r"}`}>
              <span className="sg-nr-ticker-track">
                <span>{line}</span>
                <span>{line}</span>
              </span>
            </div>
          ))}
        </div>
        <div className="sg-nr-steps" />
      </div>

      <div className="sg-nr-card">
        <div className="sg-nr-masthead">
          <div className="sg-nr-mast-left">
            <svg className="sg-nr-x" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
            </svg>
            <span className="sg-nr-date">DEC. 2, 2026 // 09:14 ET</span>
          </div>
          <span className="sg-nr-tag">
            <span className="sg-nr-dot" />
            <span>POST</span>
          </span>
        </div>

        <div className="sg-nr-rule" />

        <div className="sg-nr-author">
          <span className="sg-nr-avatar">AR</span>
          <div className="sg-nr-author-lines">
            <span className="sg-nr-name">Alex Rivera</span>
            <span className="sg-nr-handle">@arivera</span>
          </div>
        </div>

        <div className="sg-nr-body">
          <span>Open Compute Review is now live. </span>
          <span className="sg-nr-hl">Every test ran locally on one desktop.</span>
        </div>

        <div className="sg-nr-foot">
          <span className="sg-nr-stats">
            <span className="sg-nr-stat">
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z" />
              </svg>
              38.6K
            </span>
            <span className="sg-nr-stat">
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8.75 21V3h2v18h-2zM18 21V8.5h2V21h-2zM4 21l.004-10h2L6 21H4zm9.248 0v-7h2v7h-2z" />
              </svg>
              2.4M
            </span>
          </span>
          <span className="sg-nr-link">opencompute.org</span>
        </div>
      </div>
    </div>
  );
}

/** Miniature 16:9 visual specimen rendered with each built-in style's own layout and typography. */
export function StyleSpecimen({ preset }: { preset: BuiltinStyleGuide }) {
  return (
    <div className="style-specimen" data-style-variant={preset.variant} aria-hidden="true">
      {preset.variant === "clean" && <CleanSpecimen />}
      {preset.variant === "editorial" && <EditorialSpecimen />}
      {preset.variant === "tech" && <TechSpecimen />}
      {preset.variant === "bold" && <BoldSpecimen />}
      {preset.variant === "newsroom" && <NewsroomSpecimen />}
    </div>
  );
}
