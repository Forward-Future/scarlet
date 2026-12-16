/**
 * A tab as it was left: a copy of its editor's elements with nothing running in it. Picking the tab shows it in the
 * next frame, and the live editor gets ready underneath, where its lists, pictures and video arrive out of sight.
 */
export interface TabStill {
  editor: HTMLElement[];
  tools: HTMLElement[];
  toolsSize: { width: number; height: number };
  /** Where the editor was in the window, and how sharp. It fits no other. */
  fit: string;
  scrolled: Array<{ copy: Element; path: number[]; look: string; left: number; top: number }>;
}

const lookOf = (el: Element) => el.tagName + " " + el.getAttribute("class");
/** What lays a video out, for the picture in its place: the rules that name `video` don't reach a canvas. */
const VIDEO_LAYOUT = ["display", "position", "top", "left", "width", "height", "margin", "flex", "grid-area", "object-fit", "object-position",
  "opacity", "visibility", "z-index", "transform", "border-radius"];
/** Open menus and sheets close as a tab is left, all but Media, which opens again with it. Sound has no picture. */
const LEFT_OUT = 'dialog:not(.is-non-modal[open]), [popover], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"], audio, script';

export function stillFit(editor: Element) {
  const { left, top, width, height } = editor.getBoundingClientRect();
  return width && height ? [left, top, width, height, window.devicePixelRatio].join() : "";
}

function draw(canvas: HTMLCanvasElement, from: HTMLCanvasElement | HTMLVideoElement) {
  if (!canvas.width || !canvas.height) return;
  try { canvas.getContext("2d")?.drawImage(from, 0, 0, canvas.width, canvas.height); }
  catch { /* A picture that can't be read stays empty until the live one takes over. */ }
}

function videoFrame(video: HTMLVideoElement) {
  const canvas = document.createElement("canvas");
  for (const { name, value } of video.attributes) if (/^(class|style|hidden|data-.*)$/.test(name)) canvas.setAttribute(name, value);
  const style = getComputedStyle(video);
  for (const name of VIDEO_LAYOUT) canvas.style.setProperty(name, style.getPropertyValue(name));
  const { width, height } = video.getBoundingClientRect();
  if (video.readyState >= 2 && width && height && video.videoWidth) {
    const density = window.devicePixelRatio || 1;
    const scale = Math.min(1, Math.max(width * density / video.videoWidth, height * density / video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    draw(canvas, video);
  }
  return canvas;
}

export function takeStill(editor: Element, tools?: Element | null): TabStill | undefined {
  const fit = stillFit(editor);
  if (!fit) return;
  const scrolled: TabStill["scrolled"] = [];
  const copy = (from: Node, path: number[]): Node | undefined => {
    if (!(from instanceof Element)) return from.cloneNode();
    if (from.hasAttribute("data-tab-cover") || from.matches(LEFT_OUT)) return;
    if (from instanceof HTMLVideoElement) return videoFrame(from);
    const to = from.cloneNode(false) as Element;
    // Something waiting for Escape or a dropped file is the live editor's to find.
    for (const name of ["data-escape-owner", "data-shortcut-overlay", "data-media-drop"]) to.removeAttribute(name);
    if (from instanceof HTMLImageElement) {
      const image = to as HTMLImageElement;
      if (from.complete && from.naturalWidth) image.decoding = "sync";
      else image.removeAttribute("src");
    } else if (from instanceof HTMLCanvasElement) draw(to as HTMLCanvasElement, from);
    if (from.scrollTop || from.scrollLeft) scrolled.push({ copy: to, path, look: lookOf(from), left: from.scrollLeft, top: from.scrollTop });
    let index = 0;
    for (const child of from.childNodes) {
      const made = copy(child, child instanceof Element ? [...path, index++] : path);
      if (made) to.appendChild(made);
    }
    if (from instanceof HTMLSelectElement) (to as HTMLSelectElement).selectedIndex = from.selectedIndex;
    return to;
  };
  const copies = (of: Element) => Array.from(of.children).flatMap((child, i) => (copy(child, [i]) as HTMLElement | undefined) ?? []);
  const editorCopies = copies(editor);
  // Only the editor's own lists are put back where they were.
  const inEditor = scrolled.length;
  const toolCopies = tools ? copies(tools) : [];
  scrolled.length = inEditor;
  const { width = 0, height = 0 } = tools?.getBoundingClientRect() ?? {};
  return { editor: editorCopies, tools: toolCopies, toolsSize: { width, height }, fit, scrolled };
}

/** How long a tab may take to catch up with its still, and how long one that is open may keep its loading blocks. */
const STILL_MS = 2500, LOADING_MS = 1200;
/** Frames without a change before the live editor counts as ready. One where Scarlet is writing never stops changing. */
const QUIET_FRAMES = 3, BUSY_MS = 600;

/** Shows a still, or a tab's loading blocks (tabLoading.ts), over the live editor until it has caught up. */
export class TabCover {
  private shown?: { slot: HTMLElement; tools?: HTMLElement | null; still: TabStill; loading: boolean };
  private stop?: () => void;

  /** Whether what is on screen is a cover, which is no picture to take a still of. */
  get up() { return !!this.shown; }

  /** `loading`: the tab has no still, and these are the blocks in its place. */
  show(slot: HTMLElement, tools: HTMLElement | null | undefined, still: TabStill, loading = false) {
    this.stop?.();
    const editor = slot.parentElement!;
    if (this.shown?.still !== still) {
      // The grid's sidebar is as wide as what is in it, which can go before the next is there.
      const width = editor.closest("[data-grid]") ? editor.style.width || editor.getBoundingClientRect().width + "px" : "";
      this.clear();
      editor.style.width = width;
      slot.replaceChildren(...still.editor);
      if (tools) {
        const layer = document.createElement("div");
        layer.className = "project-tab-tools-still";
        layer.inert = true;
        layer.append(...still.tools);
        // One set of the player's buttons goes before the next is there. Neither they nor the tabs beside them may move.
        tools.style.width = still.toolsSize.width + "px";
        tools.style.height = still.toolsSize.height + "px";
        tools.dataset.covered = "";
        tools.append(layer);
      }
      for (const { copy, left, top } of still.scrolled) copy.scrollTo({ left, top, behavior: "instant" });
    }
    // An inert cover would let a press through to what is under it. The blocks have nothing in them to press or focus.
    slot.inert = !loading;
    slot.toggleAttribute("data-loading", loading);
    // Not left to `:has()` in the styles: WebKit can be a frame late to it, with the cover over the tabs until then.
    editor.setAttribute("data-covered", "");
    this.shown = { slot, tools, still, loading };
  }

  /** The live editor is under the still now. `opened` says when its project is there, or `undefined` once it won't be. */
  settle(opened: () => boolean | undefined) {
    const shown = this.shown;
    const editor = shown?.slot.parentElement;
    this.stop?.();
    if (!shown || !editor) return;
    const { slot, loading, still } = shown;
    let quiet = 0, placed = false, frame = 0;
    let since = performance.now(), there = false;
    const changes = new MutationObserver(() => { quiet = 0; });
    changes.observe(editor, { subtree: true, childList: true, attributes: true, characterData: true });
    const look = () => {
      const state = opened();
      if (state && !there) {
        there = true;
        if (loading) since = performance.now();
      }
      // Under the blocks is another tab, or nothing, for as long as the project takes to come.
      const late = loading ? there && performance.now() - since > LOADING_MS : performance.now() - since > STILL_MS;
      if (state === undefined || late) return this.lift();
      if (state && (++quiet > QUIET_FRAMES || performance.now() - since > BUSY_MS) && picturesIn(editor, slot)) {
        if (placed || loading) return this.lift();
        // Its lists go back first, and draw the rows that brings in.
        placed = true;
        quiet = 0;
        putBack(editor, still);
      }
      frame = requestAnimationFrame(look);
    };
    frame = requestAnimationFrame(look);
    // The editor got to work already: what they press has to be what they see.
    const touched = (event: Event) => {
      if (loading && !there) return;
      if (!(event.target instanceof Element && event.target.closest(".project-tabs"))) this.lift();
    };
    const touches = ["pointerdown", "wheel", "keydown"] as const;
    for (const name of touches) window.addEventListener(name, touched, { capture: true, passive: true });
    this.stop = () => {
      this.stop = undefined;
      cancelAnimationFrame(frame);
      changes.disconnect();
      for (const name of touches) window.removeEventListener(name, touched, true);
    };
  }

  lift() {
    const editor = this.shown?.slot.parentElement;
    this.stop?.();
    if (!editor) return;
    // Its fades would go on in the open. They end where they were going.
    for (const animation of document.getAnimations?.() ?? []) {
      const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
      if (target && editor.contains(target) && Number.isFinite(animation.effect!.getComputedTiming().endTime)) animation.finish();
    }
    this.clear();
  }

  private clear() {
    const shown = this.shown;
    this.shown = undefined;
    if (!shown) return;
    shown.slot.replaceChildren();
    shown.slot.inert = false;
    shown.slot.removeAttribute("data-loading");
    const editor = shown.slot.parentElement;
    if (editor) editor.style.width = "";
    editor?.removeAttribute("data-covered");
    if (shown.tools) {
      shown.tools.querySelector(":scope > .project-tab-tools-still")?.remove();
      shown.tools.style.width = shown.tools.style.height = "";
      delete shown.tools.dataset.covered;
    }
  }
}

/** Whether every picture on screen is in: an image still waiting its turn has no address yet. */
function picturesIn(editor: Element, slot: Element) {
  const view = editor.getBoundingClientRect();
  const waiting = (el: Element) => {
    if (slot.contains(el)) return false;
    const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
    return width > 0 && height > 0 && right > view.left && left < view.right && bottom > view.top && top < view.bottom;
  };
  for (const image of editor.querySelectorAll("img")) {
    if ((!image.complete || !image.hasAttribute("src")) && waiting(image)) return false;
  }
  // Until the video has a frame the player holds, a little dimmed, the picture it was left on.
  for (const held of editor.querySelectorAll(".monitor-load-held")) if (waiting(held)) return false;
  for (const video of editor.querySelectorAll("video")) {
    if (video.readyState < 2 && !video.error && !video.closest("[hidden], [data-parked]") && waiting(video)) return false;
  }
  return true;
}

/** Lists open at the top. Put each back where it was, unless it has gone somewhere by itself. */
function putBack(editor: Element, { scrolled }: TabStill) {
  for (const { path, look, left, top } of scrolled) {
    const el = path.reduce<Element | undefined>((at, index) => at?.children[index], editor);
    if (el && lookOf(el) === look && !el.scrollTop && !el.scrollLeft) el.scrollTo({ left, top, behavior: "instant" });
  }
}
