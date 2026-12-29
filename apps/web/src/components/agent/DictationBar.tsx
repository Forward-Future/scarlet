import { useLayoutEffect, useRef, useState } from "react";
import { Icon, Spinner } from "../ui/primitives";

const HINT = "scarlet.dictation.hint-dismissed";

function Waveform({ read, active }: { read: () => number; active: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const view = canvas.current;
    const ctx = view?.getContext("2d");
    if (!view || !ctx || !active) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const history: number[] = [];
    const interval = 1000 / 12;
    let last = performance.now(), peak = 0, frame = 0;
    const draw = (now: number) => {
      const width = view.clientWidth, height = view.clientHeight, scale = window.devicePixelRatio || 1;
      const pixels = Math.round(width * scale), rows = Math.round(height * scale);
      if (view.width !== pixels || view.height !== rows) {
        view.width = pixels;
        view.height = rows;
      }
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.strokeStyle = getComputedStyle(view).color;
      ctx.lineWidth = 2;
      ctx.lineCap = "round";
      peak = Math.max(peak, read() ** 2);
      if (now - last >= interval) {
        history.unshift(peak);
        if (history.length > Math.ceil(width / 5)) history.pop();
        peak = 0;
        last = now - (now - last) % interval;
      }
      ctx.beginPath();
      const shift = motion.matches ? 0 : 5 * (now - last) / interval;
      for (let x = width - shift, i = 0; x >= 0; x -= 5, i++) {
        const half = motion.matches ? 1 : Math.max(0.1, (history[i] ?? 0) * (height * .44 - 1));
        ctx.moveTo(x, height / 2 - half);
        ctx.lineTo(x, height / 2 + half);
      }
      ctx.stroke();
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [read, active]);
  return <canvas ref={canvas} aria-hidden="true" />;
}

interface Props {
  opening: boolean;
  transcribing: boolean;
  sending?: boolean;
  readLevel(): number;
  showPreview(visible: boolean): void;
  live: boolean;
  preview: string;
  interrupted: boolean;
  cancel(): void;
  stop(): void;
  send?(): void;
  shortcut: string;
}

export function DictationBar({ opening, transcribing, sending, readLevel, showPreview, live, preview, interrupted, cancel, stop, send, shortcut }: Props) {
  const [shown, setShown] = useState(false);
  const [hint, setHint] = useState(() => {
    try { return !localStorage.getItem(HINT); } catch { return true; }
  });
  const row = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body) row.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (words.current) words.current.scrollTop = words.current.scrollHeight;
  }, [shown, preview]);
  const dismiss = () => {
    setHint(false);
    try { localStorage.setItem(HINT, "1"); } catch { /* Session only. */ }
    row.current?.focus({ preventScroll: true });
  };
  const toggle = () => { dismiss(); showPreview(!shown); setShown(!shown); };
  const toggleLabel = shown ? "Hide live transcription" : "Show live transcription";
  const cancelLabel = transcribing ? "Cancel transcription" : "Cancel dictation";
  const pending = transcribing || sending;
  const sendLabel = sending ? "Transcribing and sending…" : transcribing ? "Finish dictation and send" : "Transcribe and send";
  return (
    <div className="mic-root is-bar flex-col">
      {shown && <div ref={words} className="mic-live-preview" aria-label="Live transcription">
        {interrupted ? "Live preview interrupted. Keep speaking." : preview || "Transcribing…"}
      </div>}
      <div className="mic-bar mic-prompt" ref={row} tabIndex={-1}>
        <button type="button" className="mic-circle" aria-label={cancelLabel} title={cancelLabel} onClick={cancel}>
          <Icon name="x" size={17} />
        </button>
        {opening ? <span className="mic-bar-label" role="status">Starting dictation…</span> : <>
          <div className="mic-wave">
            <button type="button" aria-label={live ? toggleLabel : "Recording"} title={live ? toggleLabel : undefined}
              aria-pressed={shown} disabled={!live || pending} onClick={toggle}>
              <Waveform read={readLevel} active={!pending} />
            </button>
            {live && hint && !pending && <div className="mic-hint">
              <button type="button" onClick={toggle}>Click to see live transcription</button>
              <button type="button" aria-label="Dismiss hint" title="Dismiss hint" onClick={dismiss}><Icon name="x" size={12} /></button>
            </div>}
          </div>
          <button type="button" className="mic-circle mic-stop" disabled={!!pending}
            aria-label={transcribing && !sending ? "Transcribing…" : "Stop dictation"} title="Stop dictation (Esc)" onClick={stop}>
            {transcribing && !sending ? <Spinner className="size-4" /> : <Icon name="stop" size={18} />}
          </button>
          {(send || sending) && <button type="button" className="btn-primary composer-send" disabled={sending}
            aria-label={sendLabel} title={sending ? sendLabel : `${sendLabel} (${shortcut})`} onClick={send}>
            {sending ? <Spinner className="size-4" /> : <Icon name="arrow" size={19} />}
          </button>}
          {pending && <span className="sr-only" role="status">{sending ? sendLabel : "Transcribing…"}</span>}
        </>}
      </div>
    </div>
  );
}
