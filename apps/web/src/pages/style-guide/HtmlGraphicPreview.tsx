import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { StyleGuideAsset, StyleGuideGraphic, StyleGuideRecord } from "@scarlet/shared";
import { computerApi } from "../../lib/computerApi";

const DEFAULT_WIDTH = 1920;
const DEFAULT_HEIGHT = 1080;
/** Cap per-asset data URL inlining so huge files never stall the preview frame. */
const MAX_INLINE_ASSET_BYTES = 10 * 1024 * 1024;
/** Match `src=`, `href=`, or CSS `url(...)` values, matching the server's `adoptLinkedFiles`. */
const LINK_RE = /(\b(?:src|href)\s*=\s*|url\(\s*)(?:"([^"]*)"|'([^']*)'|([^"')\s>]+))/gi;

const PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data: blob:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const PREVIEW_BASE_STYLE =
  `<style data-scarlet-preview>:where(html,body){margin:0;padding:0;background:transparent;overflow:hidden}:where(html){color-scheme:light}</style>`;

/**
 * Installed in `<head>` before any graphic script so autonomous `requestAnimationFrame` / `setInterval`
 * loops can be paused if the graphic exposes `window.scarletSeek(seconds)`, matching `packages/render/src/graphic.ts`.
 */
const CLOCK_GUARD_SCRIPT = String.raw`(() => {
  const origRaf = window.requestAnimationFrame.bind(window);
  const origCaf = window.cancelAnimationFrame.bind(window);
  const origSetTimeout = window.setTimeout.bind(window);
  const origClearTimeout = window.clearTimeout.bind(window);
  const origSetInterval = window.setInterval.bind(window);
  const origClearInterval = window.clearInterval.bind(window);
  const origNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const rafCancels = new Map();
  const intervals = new Set();
  let nextSyntheticId = 1_000_000_000;
  let frozen = false;
  let inSeek = false;
  let seekMs = 0;

  window.requestAnimationFrame = (cb) => {
    if (frozen) {
      if (!inSeek) return 0;
      const id = nextSyntheticId++;
      const timer = origSetTimeout(() => {
        rafCancels.delete(id);
        if (!inSeek) return;
        cb(seekMs);
      }, 0);
      rafCancels.set(id, () => origClearTimeout(timer));
      return id;
    }
    let id = 0;
    id = origRaf((ts) => {
      rafCancels.delete(id);
      if (frozen && !inSeek) return;
      cb(ts);
    });
    rafCancels.set(id, () => origCaf(id));
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    const cancel = rafCancels.get(id);
    if (cancel) {
      rafCancels.delete(id);
      cancel();
    } else {
      origCaf(id);
    }
  };
  window.setInterval = (...args) => {
    if (frozen) return 0;
    const id = origSetInterval(...args);
    intervals.add(id);
    return id;
  };
  window.clearInterval = (id) => {
    intervals.delete(id);
    origClearInterval(id);
  };
  const cancelRafs = () => {
    for (const cancel of rafCancels.values()) cancel();
    rafCancels.clear();
  };
  window.__scarletPreviewClock = {
    origRaf,
    origCaf,
    origSetTimeout,
    origNow,
    freeze() {
      frozen = true;
      cancelRafs();
      for (const id of intervals) origClearInterval(id);
      intervals.clear();
    },
    beginSeek(ms) {
      seekMs = ms;
      inSeek = true;
    },
    endSeek() {
      inSeek = false;
      cancelRafs();
    },
  };
})();`;

function buildDriverScript(opts: {
  mode: "loop" | "external";
  duration: number;
  initialTime: number;
  reducedMotion: boolean;
  token: string;
}): string {
  const cfg = JSON.stringify({
    mode: opts.mode,
    duration: Number.isFinite(opts.duration) && opts.duration > 0 ? opts.duration : 0,
    initialTime: Number.isFinite(opts.initialTime) && opts.initialTime >= 0 ? opts.initialTime : 0,
    reducedMotion: Boolean(opts.reducedMotion),
    token: opts.token,
  });

  return String.raw`(() => {
  const CFG = ${cfg};
  const clock = window.__scarletPreviewClock || {
    origRaf: window.requestAnimationFrame.bind(window),
    origCaf: window.cancelAnimationFrame.bind(window),
    origSetTimeout: window.setTimeout.bind(window),
    origNow: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
    freeze() {},
    beginSeek() {},
    endSeek() {},
  };

  const post = (payload) => {
    try { window.parent.postMessage({ type: "scarlet-preview", token: CFG.token, ...payload }, "*"); } catch {}
  };

  const isCssTransition = (a) => typeof CSSTransition !== "undefined" && a instanceof CSSTransition;
  const disableTransitions = () => {
    if (document.getElementById("__scarlet_preview_no_transitions")) return;
    const style = document.createElement("style");
    style.id = "__scarlet_preview_no_transitions";
    style.textContent = "*, *::before, *::after { transition: none !important; transition-duration: 0s !important; transition-delay: 0s !important; }";
    (document.head || document.documentElement)?.appendChild(style);
  };

  const freezeIfSeek = () => {
    if (typeof window.scarletSeek !== "function") return false;
    disableTransitions();
    clock.freeze();
    return true;
  };

  const getAnimationsSafe = () => {
    try { return typeof document.getAnimations === "function" ? document.getAnimations() : []; }
    catch { return []; }
  };

  const detectState = () => {
    const hasSeek = typeof window.scarletSeek === "function";
    const anims = getAnimationsSafe().filter(a => !(hasSeek && isCssTransition(a)));
    const hasSvg = Boolean(document.querySelector("animate, animateTransform, animateMotion, set"));
    const hasAutonomous = Boolean(!hasSeek && document.querySelector("canvas, video, marquee"));
    const hasMotion = hasSeek || anims.length > 0 || hasSvg || hasAutonomous;
    let cycleDuration = CFG.duration;
    if (!(cycleDuration > 0) && anims.length > 0) {
      let maxFiniteMs = 0;
      let hasInfinite = false;
      for (const a of anims) {
        try {
          const timing = a.effect && typeof a.effect.getComputedTiming === "function" ? a.effect.getComputedTiming() : null;
          const end = timing ? timing.endTime : 0;
          if (end === Infinity) hasInfinite = true;
          else if (typeof end === "number" && Number.isFinite(end) && end > maxFiniteMs) maxFiniteMs = end;
        } catch {}
      }
      if (!hasInfinite && maxFiniteMs > 0) {
        cycleDuration = Math.min(30, Math.max(0.5, maxFiniteMs / 1000));
      }
    }
    return { hasSeek, hasMotion, cycleDuration };
  };

  let cycleDuration = CFG.duration;
  let initialFailed = false;

  const applyFrame = async (sec, forcePause) => {
    const safeSec = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const ms = safeSec * 1000;
    const hasSeek = freezeIfSeek();
    if (hasSeek) {
      clock.beginSeek(ms);
      try { await window.scarletSeek(safeSec); }
      catch (err) {
        if (!initialFailed) {
          initialFailed = true;
          post({ kind: "error", message: String(err && err.message || err || "scarletSeek failed") });
        }
      }
      finally { clock.endSeek(); }
    }
    const scrubTimeline = forcePause || hasSeek || CFG.mode === "external" || CFG.reducedMotion || cycleDuration > 0;
    if (scrubTimeline) {
      for (const a of getAnimationsSafe()) {
        try {
          if (hasSeek && isCssTransition(a)) a.finish();
          else {
            a.pause();
            a.currentTime = ms;
          }
        } catch {}
      }
      for (const svg of document.querySelectorAll("svg")) {
        try {
          if (typeof svg.pauseAnimations === "function") svg.pauseAnimations();
          if (typeof svg.setCurrentTime === "function") svg.setCurrentTime(safeSec);
        } catch {}
      }
    }
  };

  const stillTime = CFG.duration > 0 ? Math.min(CFG.duration * 0.5, 1.5) : 0.5;
  const firstTime = CFG.mode === "external" ? CFG.initialTime : (CFG.reducedMotion ? stillTime : 0);
  let pendingExternalTime = CFG.initialTime;
  let seekInFlight = false;
  let queuedTime = null;

  const requestSeek = (sec) => {
    if (seekInFlight) {
      queuedTime = sec;
      return;
    }
    seekInFlight = true;
    Promise.resolve(applyFrame(sec, CFG.mode === "external" || CFG.reducedMotion)).finally(() => {
      seekInFlight = false;
      if (queuedTime !== null) {
        const next = queuedTime;
        queuedTime = null;
        requestSeek(next);
      }
    });
  };

  // Pose the graphic before the first paint so it never flashes an arbitrary static default frame.
  requestSeek(firstTime);

  const waitAssets = async () => {
    const fonts = document.fonts && document.fonts.ready ? document.fonts.ready.catch(() => undefined) : Promise.resolve();
    const imgs = Promise.all(Array.from(document.images || []).map(img => (
      typeof img.decode === "function" ? img.decode().catch(() => undefined) : Promise.resolve()
    )));
    await Promise.race([
      Promise.all([fonts, imgs]),
      new Promise(resolve => clock.origSetTimeout(resolve, 2000)),
    ]);
  };

  let rafId = null;
  let elapsedOffset = 0;
  let playAnchor = null;
  let lastProgressSent = -1;
  let lastProgressAt = 0;
  /** Paused by the editor: the graphic holds its frame. */
  let paused = false;
  /** How the graphic moves once started: Scarlet's own loop, or its own endless animations. */
  let motion = "none";

  const stopLoop = () => {
    if (rafId !== null) {
      clock.origCaf(rafId);
      rafId = null;
    }
    if (playAnchor !== null) {
      elapsedOffset += Math.max(0, (clock.origNow() - playAnchor) / 1000);
      playAnchor = null;
    }
  };

  const startLoop = () => {
    if (rafId !== null || document.hidden) return;
    playAnchor = clock.origNow();
    const loopGap = cycleDuration > 0 ? Math.min(0.25, cycleDuration * 0.4) : 0;
    const totalCycle = cycleDuration > 0 ? cycleDuration + loopGap : 0;

    const tick = () => {
      rafId = null;
      if (document.hidden || playAnchor === null) return;
      const now = clock.origNow();
      const elapsed = elapsedOffset + Math.max(0, (now - playAnchor) / 1000);
      let t = elapsed;
      let progress = null;
      if (cycleDuration > 0) {
        const inCycle = elapsed % totalCycle;
        t = Math.min(inCycle, cycleDuration);
        progress = Math.min(1, Math.max(0, t / cycleDuration));
      }
      requestSeek(t);
      if (progress !== null && (Math.abs(progress - lastProgressSent) >= 0.006 || now - lastProgressAt >= 45)) {
        lastProgressSent = progress;
        lastProgressAt = now;
        post({ kind: "progress", progress });
      }
      rafId = clock.origRaf(tick);
    };
    rafId = clock.origRaf(tick);
  };

  const setNativePaused = (pause) => {
    for (const a of getAnimationsSafe()) {
      try { if (pause) a.pause(); else a.play(); } catch {}
    }
    for (const svg of document.querySelectorAll("svg")) {
      try {
        if (pause && typeof svg.pauseAnimations === "function") svg.pauseAnimations();
        if (!pause && typeof svg.unpauseAnimations === "function") svg.unpauseAnimations();
      } catch {}
    }
    for (const media of document.querySelectorAll("video, audio")) {
      try { if (pause) media.pause(); else { const p = media.play(); if (p && p.catch) p.catch(() => {}); } } catch {}
    }
  };

  if (CFG.mode === "loop") {
    window.addEventListener("message", (event) => {
      const data = event && event.data;
      if (!data || data.type !== "scarlet-preview-pause" || data.token !== CFG.token) return;
      const next = Boolean(data.paused);
      if (next === paused) return;
      paused = next;
      if (motion === "loop") {
        if (paused) stopLoop();
        else startLoop();
      } else if (motion === "native") {
        setNativePaused(paused);
      }
    });
  }

  if (CFG.mode === "external") {
    window.addEventListener("message", (event) => {
      const data = event && event.data;
      if (!data || data.type !== "scarlet-preview-seek" || data.token !== CFG.token) return;
      if (typeof data.time !== "number" || !Number.isFinite(data.time)) return;
      pendingExternalTime = Math.max(0, data.time);
      requestSeek(pendingExternalTime);
    });
  }

  const start = async () => {
    await waitAssets();
    const state = detectState();
    cycleDuration = state.cycleDuration;
    post({ kind: "ready", hasMotion: state.hasMotion, hasDuration: cycleDuration > 0 });

    if (CFG.mode === "external") {
      requestSeek(pendingExternalTime);
      return;
    }
    if (CFG.reducedMotion || !state.hasMotion) {
      requestSeek(CFG.reducedMotion ? stillTime : 0);
      return;
    }
    if (!state.hasSeek && !(cycleDuration > 0)) {
      // Infinite CSS/SVG or autonomous canvas animations with no fixed cycle duration run natively.
      motion = "native";
      if (paused) setNativePaused(true);
      return;
    }
    motion = "loop";
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stopLoop();
      else if (!paused) startLoop();
    });
    if (!paused) startLoop();
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { void start(); }, { once: true });
  } else {
    void start();
  }
})();`;
}

export interface ReferencedStyleAsset {
  rawLink: string;
  asset: StyleGuideAsset;
}

/**
 * Find local file paths or `file://` links inside `html` that point to one of the style guide's
 * attached assets (such as a custom font or brand logo) so the parent can inline them as `data:` URIs
 * without ever passing an authenticated URL or bearer token into the sandboxed iframe.
 */
export function findReferencedStyleAssets(html: string, assets: readonly StyleGuideAsset[]): ReferencedStyleAsset[] {
  if (!assets.length || !html) return [];
  const matches: ReferencedStyleAsset[] = [];
  const seen = new Set<string>();
  const byId = new Map<string, StyleGuideAsset>();
  for (const asset of assets) {
    if (asset.size <= MAX_INLINE_ASSET_BYTES) byId.set(asset.id, asset);
  }
  if (!byId.size) return [];

  LINK_RE.lastIndex = 0;
  for (const match of html.matchAll(LINK_RE)) {
    const rawLink = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!rawLink || seen.has(rawLink)) continue;
    if (/^(?:data:|blob:|https?:|#)/i.test(rawLink)) continue;
    let normalized = rawLink.replace(/\\/g, "/");
    try { normalized = decodeURIComponent(normalized); } catch { /* Keep raw link when `%` is literal. */ }
    for (const [id, asset] of byId) {
      if (normalized.includes(`/assets/${id}/`) || normalized.endsWith(`/${id}/${asset.name}`) || normalized === `${id}/${asset.name}`) {
        seen.add(rawLink);
        matches.push({ rawLink, asset });
        break;
      }
    }
  }
  return matches;
}

/** Replace matched asset links in `html` with safe inlined `data:` URIs. */
export function replaceHtmlLinks(html: string, replacements: ReadonlyMap<string, string>): string {
  if (!replacements.size) return html;
  LINK_RE.lastIndex = 0;
  return html.replace(LINK_RE, (all, lead: string, dbl?: string, sgl?: string, bare?: string) => {
    const raw = (dbl ?? sgl ?? bare ?? "").trim();
    const next = replacements.get(raw);
    if (!next) return all;
    return lead + (dbl !== undefined ? `"${next}"` : sgl !== undefined ? `'${next}'` : next);
  });
}

export interface PreviewDocumentOptions {
  html: string;
  duration?: number;
  mode: "loop" | "external";
  initialTime?: number;
  reducedMotion: boolean;
  token: string;
}

const RAW_TEXT_TAGS = new Set(["script", "style", "title", "textarea", "noscript"]);

/** Find the closing `>` of an HTML opening tag starting at `start` (`<`), respecting quoted attributes. */
function findTagEnd(html: string, start: number): number {
  let quote = "";
  for (let i = start + 1; i < html.length; i++) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

/**
 * Walk top-level HTML tokens while skipping comments (`<!-- ... -->`), declarations (`<!...>`),
 * quoted attribute values, and raw-text element bodies (`<script>`, `<style>`, `<title>`, etc.):
 * whether it is a whole page (`hasShell`), and where its body and page close.
 */
function scanHtmlTags(html: string): { hasShell: boolean; lastClose: Partial<Record<"body" | "html", number>> } {
  let hasShell = false;
  const lastClose: Partial<Record<"body" | "html", number>> = {};
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (lower.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const end = html.indexOf(">", lt + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    const closeMatch = /^<\/([a-z][a-z0-9-]*)\b[^>]*>/i.exec(html.slice(lt));
    if (closeMatch) {
      const name = closeMatch[1]!.toLowerCase();
      if (name === "body" || name === "html") lastClose[name] = lt;
      i = lt + closeMatch[0].length;
      continue;
    }
    const openMatch = /^<([a-z][a-z0-9-]*)(?=[\s/>])/i.exec(html.slice(lt));
    if (!openMatch) {
      i = lt + 1;
      continue;
    }
    const tagEnd = findTagEnd(html, lt);
    if (tagEnd < 0) break;
    const name = openMatch[1]!.toLowerCase();
    if (name === "html" || name === "head" || name === "body") hasShell = true;
    if (RAW_TEXT_TAGS.has(name) && !html.slice(lt, tagEnd).endsWith("/>")) {
      const closeRe = new RegExp(`</${name}\\b[^>]*>`, "gi");
      closeRe.lastIndex = tagEnd;
      const rawEnd = closeRe.exec(html);
      i = rawEnd ? rawEnd.index + rawEnd[0].length : html.length;
    } else {
      i = tagEnd;
    }
  }
  return { hasShell, lastClose };
}

/**
 * Wrap or augment a style guide graphic's HTML document with:
 * - a strict Content-Security-Policy blocking network access inside the sandboxed iframe,
 * - a transparent `color-scheme: light` root reset so alpha overlays never paint an opaque canvas,
 * - Scarlet's clock guard (before graphic scripts) and playback/seek driver (after graphic scripts).
 */
export function buildGraphicPreviewDocument(opts: PreviewDocumentOptions): string {
  const headInject = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">${PREVIEW_BASE_STYLE}<script>${CLOCK_GUARD_SCRIPT}</script>`;
  const bodyInject = `<script>${buildDriverScript({
    mode: opts.mode,
    duration: opts.duration ?? 0,
    initialTime: opts.initialTime ?? 0,
    reducedMotion: opts.reducedMotion,
    token: opts.token,
  })}</script>`;

  if (!scanHtmlTags(opts.html).hasShell) {
    return `<!doctype html><html><head><meta charset="utf-8">${headInject}</head><body>${opts.html}${bodyInject}</body></html>`;
  }

  // A policy holds only for what comes after it, and only from the head, so it goes before everything in the page. The
  // browser opens the head for it and reads the page's own <html>, <head> and <body> on into the same document.
  let out = `${/<!doctype/i.test(opts.html) ? "<!doctype html>" : ""}${headInject}${opts.html}`;
  const { lastClose } = scanHtmlTags(out);
  const insertAt = lastClose.body ?? lastClose.html;
  if (insertAt !== undefined) {
    out = `${out.slice(0, insertAt)}${bodyInject}${out.slice(insertAt)}`;
  } else {
    out = `${out}${bodyInject}`;
  }
  return out;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function blobToDataUrl(blob: Blob, fallbackMime?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const effective = blob.type || !fallbackMime ? blob : new Blob([blob], { type: fallbackMime });
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read asset blob"));
    reader.readAsDataURL(effective);
  });
}

let nextTokenId = 1;

/**
 * Renders an HTML-backed style graphic live inside a sandboxed transparent `<iframe>`,
 * scaled from its native design canvas (default 1920×1080) to fit the stage and driven
 * through Scarlet's exact time contract (`window.scarletSeek`, CSS/Web Animations, SVG SMIL).
 */
export function HtmlGraphicPreview({
  guide,
  graphic,
  mode = "loop",
  externalTime = 0,
  poster,
  paused = false,
  onReady,
  onProgress,
  onError,
}: {
  guide: StyleGuideRecord;
  graphic: StyleGuideGraphic;
  mode?: "loop" | "external";
  externalTime?: number;
  poster?: string;
  /** In loop mode, holds the graphic on its current frame. */
  paused?: boolean;
  /** Says once the graphic has loaded whether it moves on its own in loop mode. */
  onReady?: (moves: boolean) => void;
  onProgress?: (progress: number | null) => void;
  onError?: () => void;
}) {
  const html = graphic.html ?? "";
  const designW = graphic.width ?? DEFAULT_WIDTH;
  const designH = graphic.height ?? DEFAULT_HEIGHT;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  const [stageSize, setStageSize] = useState<{ w: number; h: number } | null>(null);
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [inlinedAssets, setInlinedAssets] = useState<{ html: string; map: Map<string, string> } | null>(null);
  const [readyToken, setReadyToken] = useState<string>();

  const referencedAssets = useMemo(
    () => findReferencedStyleAssets(html, guide.assets),
    [html, guide.assets],
  );

  // Resolve any referenced style-guide assets (custom fonts, logos) into data URLs from the trusted parent.
  useEffect(() => {
    if (!referencedAssets.length) {
      setInlinedAssets(null);
      return;
    }
    const controller = new AbortController();
    let stale = false;
    void (async () => {
      const map = new Map<string, string>();
      await Promise.all(referencedAssets.map(async ({ rawLink, asset }) => {
        try {
          const res = await fetch(computerApi().styleGuideAssetUrl(guide.id, asset.id), { signal: controller.signal });
          if (!res.ok) return;
          const blob = await res.blob();
          if (blob.size > MAX_INLINE_ASSET_BYTES) return;
          const dataUrl = await blobToDataUrl(blob, asset.mime);
          if (!stale) map.set(rawLink, dataUrl);
        } catch {
          // Leave missing assets unresolved so the rest of the graphic still previews cleanly.
        }
      }));
      if (!stale) setInlinedAssets({ html, map });
    })();
    return () => {
      stale = true;
      controller.abort();
    };
  }, [guide.id, html, referencedAssets]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setStageSize(prev => (
          prev && Math.abs(prev.w - r.width) < 0.5 && Math.abs(prev.h - r.height) < 0.5
            ? prev
            : { w: r.width, h: r.height }
        ));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const assetsResolved = referencedAssets.length === 0 || inlinedAssets?.html === html;
  const resolvedHtml = useMemo(() => {
    if (!assetsResolved) return null;
    return inlinedAssets && inlinedAssets.html === html && inlinedAssets.map.size > 0
      ? replaceHtmlLinks(html, inlinedAssets.map)
      : html;
  }, [assetsResolved, html, inlinedAssets]);

  const initialTimeRef = useRef(externalTime);
  initialTimeRef.current = externalTime;

  const { token, srcDoc } = useMemo(() => {
    const nextToken = `sp_${nextTokenId++}_${Math.random().toString(36).slice(2, 10)}`;
    if (resolvedHtml === null) return { token: nextToken, srcDoc: null as string | null };
    return {
      token: nextToken,
      srcDoc: buildGraphicPreviewDocument({
        html: resolvedHtml,
        duration: graphic.duration,
        mode,
        initialTime: mode === "external" ? initialTimeRef.current : 0,
        reducedMotion,
        token: nextToken,
      }),
    };
  }, [resolvedHtml, graphic.duration, mode, reducedMotion]);

  const iframeReady = readyToken === token;
  useEffect(() => {
    onProgressRef.current?.(null);
  }, [token]);

  // A cached graphic can report ready before passive effects run.
  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const data = event.data as { type?: string; token?: string; kind?: string; hasMotion?: boolean; hasDuration?: boolean; progress?: number } | null;
      if (!data || data.type !== "scarlet-preview" || data.token !== token) return;
      if (data.kind === "ready") {
        setReadyToken(token);
        onReadyRef.current?.(mode === "loop" && Boolean(data.hasMotion) && !reducedMotion);
        if (mode === "loop" && data.hasMotion && data.hasDuration && !reducedMotion) {
          onProgressRef.current?.(0);
        } else {
          onProgressRef.current?.(null);
        }
      } else if (data.kind === "progress" && typeof data.progress === "number" && Number.isFinite(data.progress)) {
        onProgressRef.current?.(Math.min(1, Math.max(0, data.progress)));
      } else if (data.kind === "error") {
        onErrorRef.current?.();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [token, mode, reducedMotion]);

  useEffect(() => {
    if (mode !== "external" || !iframeReady) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage({ type: "scarlet-preview-seek", token, time: Math.max(0, externalTime) }, "*");
    } catch {
      // Ignore cross-frame messaging errors during unmount.
    }
  }, [mode, iframeReady, token, externalTime]);

  useEffect(() => {
    if (mode !== "loop" || !iframeReady) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage({ type: "scarlet-preview-pause", token, paused }, "*");
    } catch {
      // Ignore cross-frame messaging errors during unmount.
    }
  }, [mode, iframeReady, token, paused]);

  const scale = stageSize ? Math.min(stageSize.w / designW, stageSize.h / designH) : 1 / 3;

  return (
    <div ref={hostRef} className="sg-graphic-html-host">
      {poster && !iframeReady && <img className="sg-graphic-poster" src={poster} alt="" />}
      {srcDoc !== null && (
        <iframe
          key={token}
          ref={iframeRef}
          className="sg-graphic-frame"
          title={`${graphic.name} live preview`}
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          tabIndex={-1}
          aria-hidden="true"
          style={{
            width: `${designW}px`,
            height: `${designH}px`,
            transform: `translate(-50%, -50%) scale(${scale})`,
          }}
        />
      )}
    </div>
  );
}
