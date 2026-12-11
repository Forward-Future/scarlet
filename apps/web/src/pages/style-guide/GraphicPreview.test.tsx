// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StyleGuideGraphic, StyleGuideRecord } from "@scarlet/shared";
import { api } from "../../lib/client";
import { GraphicPreview } from "./GraphicPreview";
import { buildGraphicPreviewDocument, findReferencedStyleAssets, replaceHtmlLinks } from "./HtmlGraphicPreview";

let root: Root;
let container: HTMLDivElement;
const now = "2026-12-02T12:00:00.000Z";

const baseGuide: StyleGuideRecord = {
  id: "sg_ff",
  name: "ff-style",
  description: "Bold orange and charcoal",
  instructions: "",
  isDefault: false,
  assets: [
    { id: "sga_logo", name: "brand logo.png", size: 1024, mime: "image/png", createdAt: now },
    { id: "sga_font", name: "BrandSans.woff2", size: 2048, mime: "font/woff2", createdAt: now },
    { id: "sga_wipe", name: "wipe.mov", size: 4096, mime: "video/quicktime", duration: 0.47, hasAlpha: true, createdAt: now },
  ],
  transitions: [],
  graphics: [],
  sounds: [],
  createdAt: now,
  updatedAt: now,
};

const htmlGraphic: StyleGuideGraphic = {
  id: "gfx_rail",
  name: "Side-rail article",
  kind: "graphic",
  html: `<!doctype html><html><head><style>body{margin:0}</style></head><body><div id="rail">Scrolling</div><script>window.scarletSeek = (t) => { document.getElementById("rail").dataset.t = String(t); }; window.scarletSeek(1.5);</script></body></html>`,
  editableText: true,
  duration: 7,
  width: 1920,
  height: 1080,
  hasAlpha: true,
  usageRule: "Side rail article",
};

const pngGraphic: StyleGuideGraphic = {
  id: "gfx_bug",
  name: "Corner bug",
  kind: "overlay",
  assetId: "sga_logo",
  editableText: false,
  placement: "top right",
  hasAlpha: true,
  usageRule: "Top right logo",
};

const videoGraphic: StyleGuideGraphic = {
  id: "gfx_wipe",
  name: "Stepped wipe",
  kind: "sting",
  assetId: "sga_wipe",
  editableText: false,
  duration: 0.47,
  hasAlpha: true,
  usageRule: "Between sections",
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const renderPreview = (graphic: StyleGuideGraphic, guide: StyleGuideRecord = baseGuide) =>
  act(async () => root.render(<GraphicPreview guide={guide} graphic={graphic} onEnded={vi.fn()} />));

function extractToken(srcDoc: string): string {
  const match = /"token":"(sp_[^"]+)"/.exec(srcDoc);
  if (!match) throw new Error("Token not found in preview srcDoc");
  return match[1]!;
}

it("renders HTML-backed graphics live in a sandboxed iframe with strict CSP and driver script", async () => {
  await renderPreview(htmlGraphic);
  const iframe = container.querySelector<HTMLIFrameElement>("iframe.sg-graphic-frame");
  expect(iframe).not.toBeNull();
  expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts");
  expect(iframe!.style.width).toBe("1920px");
  expect(iframe!.style.height).toBe("1080px");
  const srcDoc = iframe!.getAttribute("srcdoc") ?? "";
  expect(srcDoc).toContain("Content-Security-Policy");
  expect(srcDoc).toContain("default-src 'none'");
  expect(srcDoc).toContain("window.__scarletPreviewClock");
  expect(srcDoc).toContain("window.scarletSeek");
  expect(srcDoc).toContain('"mode":"loop"');
  expect(srcDoc).toContain('"duration":7');
  expect(srcDoc).toContain('"reducedMotion":false');
  expect(container.querySelector("img")).toBeNull();
});

it("updates the stage progress bar from matching iframe messages, ignores forged ones, and falls back to thumbnail on error", async () => {
  await renderPreview(htmlGraphic);
  const iframe = container.querySelector<HTMLIFrameElement>("iframe.sg-graphic-frame")!;
  const token = extractToken(iframe.getAttribute("srcdoc") ?? "");
  const fakeWin = {} as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });

  // Initially no progress bar until the live iframe reports ready with motion + duration.
  expect(container.querySelector(".sg-ab-progress")).toBeNull();

  // Wrong token or wrong source must be ignored.
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      source: fakeWin,
      data: { type: "scarlet-preview", token: "wrong_token", kind: "ready", hasMotion: true, hasDuration: true },
    }));
    window.dispatchEvent(new MessageEvent("message", {
      source: window,
      data: { type: "scarlet-preview", token, kind: "ready", hasMotion: true, hasDuration: true },
    }));
  });
  expect(container.querySelector(".sg-ab-progress")).toBeNull();

  // Valid ready + progress messages from the iframe light and advance the progress bar.
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      source: fakeWin,
      data: { type: "scarlet-preview", token, kind: "ready", hasMotion: true, hasDuration: true },
    }));
  });
  expect(container.querySelector<HTMLElement>(".sg-ab-progress-fill")!.style.width).toBe("0%");

  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      source: fakeWin,
      data: { type: "scarlet-preview", token, kind: "progress", progress: 0.42 },
    }));
  });
  expect(container.querySelector<HTMLElement>(".sg-ab-progress-fill")!.style.width).toBe("42%");

  // If the graphic script errors, fall back cleanly to the static thumbnail.
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      source: fakeWin,
      data: { type: "scarlet-preview", token, kind: "error", message: "boom" },
    }));
  });
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.querySelector("img.sg-graphic-media")).not.toBeNull();
  expect(container.querySelector(".sg-ab-progress")).toBeNull();
});

it("holds HTML graphics still when prefers-reduced-motion is enabled", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduce"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  await renderPreview(htmlGraphic);
  const srcDoc = container.querySelector<HTMLIFrameElement>("iframe.sg-graphic-frame")!.getAttribute("srcdoc") ?? "";
  expect(srcDoc).toContain('"reducedMotion":true');
});

it("keeps raster images as <img> and video assets as <video>", async () => {
  await renderPreview(pngGraphic);
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.querySelector("img.sg-graphic-media.sg-graphic-corner.is-tr")).not.toBeNull();

  await renderPreview(videoGraphic);
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.querySelector("video.sg-graphic-media")).not.toBeNull();
});

it("inlines referenced style-guide assets as data URIs without leaking authenticated URLs into the iframe", async () => {
  const logoPath = "/Users/editor/Library/Application Support/Scarlet/data/style-guides/sg_ff/assets/sga_logo/brand%20logo.png";
  const fontPath = "file:///C:/Users/editor/style-guides/sg_ff/assets/sga_font/BrandSans.woff2";
  const htmlWithAssets = `<!doctype html><html><head><style>@font-face{font-family:Brand;src:url("${fontPath}");}</style></head><body><img src="${logoPath}"><img src="https://example.com/ignore.png"></body></html>`;

  const refs = findReferencedStyleAssets(htmlWithAssets, baseGuide.assets);
  expect(refs.map(r => r.asset.id)).toEqual(["sga_font", "sga_logo"]);

  const replaced = replaceHtmlLinks(htmlWithAssets, new Map([
    [logoPath, "data:image/png;base64,AA=="],
    [fontPath, "data:font/woff2;base64,BB=="],
  ]));
  expect(replaced).toContain('src="data:image/png;base64,AA=="');
  expect(replaced).toContain('url("data:font/woff2;base64,BB==")');
  expect(replaced).toContain('src="https://example.com/ignore.png"');

  vi.spyOn(api, "styleGuideAssetUrl").mockImplementation((_gid, aid) => `http://127.0.0.1:9999/assets/${aid}?token=sct_secret_token`);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    const mime = url.includes("sga_font") ? "font/woff2" : "image/png";
    return new Response(new Blob(["abc"], { type: mime }), { status: 200 });
  });

  await renderPreview({ ...htmlGraphic, html: htmlWithAssets });
  // Inlining reads each file before the frame is drawn, which a slow Windows runner takes more than a moment over.
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(container.querySelector("iframe.sg-graphic-frame")?.getAttribute("srcdoc") ?? "").toContain("data:font/woff2;base64,");
  }, { timeout: 5000 });

  expect(fetchSpy).toHaveBeenCalledTimes(2);
  const srcDoc = container.querySelector<HTMLIFrameElement>("iframe.sg-graphic-frame")!.getAttribute("srcdoc") ?? "";
  expect(srcDoc).toContain("data:image/png;base64,");
  expect(srcDoc).toContain("data:font/woff2;base64,");
  expect(srcDoc).not.toContain("sct_secret_token");
  expect(srcDoc).not.toContain("127.0.0.1:9999");
});

it("wraps bare HTML fragments cleanly in buildGraphicPreviewDocument", () => {
  const doc = buildGraphicPreviewDocument({
    html: `<div class="card">Lower third</div>`,
    duration: 4,
    mode: "loop",
    reducedMotion: false,
    token: "sp_test",
  });
  expect(doc.startsWith("<!doctype html><html><head>")).toBe(true);
  expect(doc).toContain("Content-Security-Policy");
  expect(doc).toContain(`<div class="card">Lower third</div>`);
  expect(doc).toContain('"token":"sp_test"');
});

it("puts the network policy before everything in the page, in the document's head", () => {
  const doc = buildGraphicPreviewDocument({
    html: `<!doctype html><html><img src="https://example.com/seen.png"><head><title><head></title></head><body><div>Safe</div><!-- </body> --></body></html>`,
    duration: 4,
    mode: "loop",
    reducedMotion: false,
    token: "sp_csp",
  });
  expect(doc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true);
  // Driver script lands before the real closing </body>, not inside the trailing comment.
  const realBodyClose = doc.lastIndexOf("</body>");
  expect(doc.indexOf('"token":"sp_csp"')).toBeGreaterThan(doc.indexOf("<!-- </body> -->") + "<!-- </body> -->".length);
  expect(doc.indexOf('"token":"sp_csp"')).toBeLessThan(realBodyClose);
});

it("pauses a moving HTML graphic and the footage behind it from the picture or its button, and plays on again", async () => {
  const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  const guide: StyleGuideRecord = {
    ...baseGuide,
    previewBackdrop: { kind: "video", name: "loop.mp4", width: 1920, height: 1080, duration: 500, updatedAt: now },
  };
  await renderPreview(htmlGraphic, guide);
  const iframe = container.querySelector<HTMLIFrameElement>("iframe.sg-graphic-frame")!;
  const token = extractToken(iframe.getAttribute("srcdoc") ?? "");
  const posted: unknown[] = [];
  const fakeWin = { postMessage: (data: unknown) => posted.push(data) } as unknown as MessageEventSource;
  Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
  await act(async () => {
    window.dispatchEvent(new MessageEvent("message", {
      source: fakeWin,
      data: { type: "scarlet-preview", token, kind: "ready", hasMotion: true, hasDuration: true },
    }));
  });

  const stage = container.querySelector<HTMLElement>(".sg-graphic-stage")!;
  const button = () => container.querySelector<HTMLButtonElement>(".sg-preview-pause")!;
  expect(button().getAttribute("aria-label")).toBe("Pause preview");
  expect(posted.at(-1)).toEqual({ type: "scarlet-preview-pause", token, paused: false });

  await act(async () => button().click());
  expect(button().getAttribute("aria-label")).toBe("Play preview");
  expect(stage.classList.contains("is-paused")).toBe(true);
  expect(posted.at(-1)).toEqual({ type: "scarlet-preview-pause", token, paused: true });
  expect(pauseSpy).toHaveBeenCalled();

  const playsBefore = playSpy.mock.calls.length;
  await act(async () => stage.click());
  expect(button().getAttribute("aria-label")).toBe("Pause preview");
  expect(posted.at(-1)).toEqual({ type: "scarlet-preview-pause", token, paused: false });
  expect(playSpy.mock.calls.length).toBeGreaterThan(playsBefore);
});

it("offers no pause for a still graphic over still footage", async () => {
  await renderPreview(pngGraphic);
  expect(container.querySelector(".sg-preview-pause")).toBeNull();
  expect(container.querySelector(".sg-graphic-stage")!.classList.contains("can-pause")).toBe(false);
});

it("pauses and plays a video graphic", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  await renderPreview(videoGraphic);
  await act(async () => container.querySelector<HTMLButtonElement>(".sg-preview-pause")!.click());
  expect(pauseSpy).toHaveBeenCalled();
  expect(container.querySelector(".sg-preview-pause")!.getAttribute("aria-label")).toBe("Play preview");
});

it("holds the thumbnail over an opaque graphic until its first picture is ready", async () => {
  const thumbnail = vi.spyOn(api, "styleGuideGraphicThumbnailUrl").mockReturnValue("/intro.jpg");
  await renderPreview({ ...videoGraphic, kind: "intro" });
  expect(container.querySelector("video")?.getAttribute("poster")).toBe("/intro.jpg");
  let finish!: () => void;
  vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(resolve => {
    finish = () => resolve(new Response(null, { status: 404 }));
  }));
  await renderPreview({ ...htmlGraphic, kind: "outro", html: '<img src="/assets/sga_logo/brand%20logo.png">' });
  const poster = () => container.querySelector(".sg-graphic-poster");
  expect(thumbnail).toHaveBeenCalled();
  expect(container.querySelector("iframe")).toBeNull();
  expect(poster()?.getAttribute("src")).toBe("/intro.jpg");
  await act(async () => finish());
  const frame = container.querySelector("iframe")!;
  const token = extractToken(frame.getAttribute("srcdoc")!);
  const source = {} as MessageEventSource;
  Object.defineProperty(frame, "contentWindow", { value: source, configurable: true });
  expect(poster()).not.toBeNull();
  await act(async () => { window.dispatchEvent(new MessageEvent("message", {
    source, data: { type: "scarlet-preview", kind: "ready", token },
  })); });
  expect(poster()).toBeNull();
});
