import { useState } from "react";
import { SlowProgressReport } from "./SlowProgressReport";
import "./boot-splash.css";

/**
 * The window is starting until its first page can show whole: the library once the project list has its first answer,
 * the project Scarlet reopens once it is on screen. Whichever of them still waits shows the startup screen for it.
 */
export const startup = { done: false };

/** What the screen says while the window opens: the one thing Scarlet is doing. */
const OPENING = "Opening Scarlet…";

// Clip widths (in track units). The two marked `cut` get trimmed out as the playhead passes, then come back.
const CLIPS: { w: number; cut?: boolean }[] = [
  { w: 14 }, { w: 9, cut: true }, { w: 18 }, { w: 11 }, { w: 8, cut: true }, { w: 16 }, { w: 12 },
];
const BARS = 48;

// The screen is drawn again by each part of the window that waits (the window's code, its first page, the engine, the
// project list or the project being reopened). Each one picks the animation up where the last left it.
const shownAt = Date.now();
const elapsed = () => Date.now() - shownAt;

/**
 * The one screen the window shows from the moment it opens until its first page is ready: a playhead sweeps a
 * timeline and two clips are cut out, over one line that says Scarlet is opening. Given a line, it says that instead.
 */
export function BootSplash({ line = OPENING }: { line?: string }) {
  const [since] = useState(elapsed);
  // Drawn again by the next part of the window that waits, the line stays where it is, without coming in again.
  const continued = since > 250;

  let offset = 0;
  return (
    <main className={`boot-splash${continued ? " is-continued" : ""}`} aria-busy="true"
      style={{ "--since": `${(-since / 1000).toFixed(3)}s` } as React.CSSProperties}>
      {/* The window has no title bar of its own on the Mac: this strip moves it. */}
      <div className="absolute inset-x-0 top-0 z-10 h-[54px]" data-tauri-drag-region="deep" aria-hidden />
      <div className="boot-glow" aria-hidden />
      <section className="boot-stage">
        <div className="boot-wordmark" aria-hidden>Scarlet</div>

        <div className="boot-editor" aria-hidden>
          <div className="boot-track">
            {CLIPS.map((clip, i) => {
              const start = offset;
              offset += clip.w;
              return (
                <span
                  key={i}
                  className={`boot-clip${clip.cut ? " is-cut" : ""}`}
                  style={{
                    "--w": clip.w,
                    "--shade": i % 3,
                    // Light each clip up the moment the playhead crosses it.
                    "--at": `${(start / 88) * 2.8}s`,
                  } as React.CSSProperties}
                />
              );
            })}
          </div>
          <div className="boot-wave">
            {Array.from({ length: BARS }, (_, i) => (
              <span key={i} style={{ "--d": `${(-i * 0.09).toFixed(2)}s`, "--h": 0.3 + Math.abs(Math.sin(i * 1.7)) * 0.7 } as React.CSSProperties} />
            ))}
          </div>
          <div className="boot-playhead" />
          <div className="boot-sparks">
            <i /><i /><i />
          </div>
        </div>

        <p role="status" className="boot-line">
          <span key={line} className={`boot-line-text${continued ? " is-held" : ""}`}>{line}</span>
        </p>
        <SlowProgressReport progress={line} />
      </section>
    </main>
  );
}
