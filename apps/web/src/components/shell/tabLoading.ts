import type { TabStill } from "./tabStill";

/** How wide the sidebar and how tall the timeline were last seen, for a tab picked while neither is on screen. */
const seen = { rail: 400, timeline: 158 };

const block = (name = "") => `<i class="${name}"></i>`;
const row = `<div class="tab-loading-row">${block("is-thumb")}<span>${block()}${block()}</span></div>`;

/**
 * What a tab with no still that fits shows until it is ready: the editor's layout in plain blocks with light passing over
 * them, each where the real thing is about to be. `aspect` is the shape of the project's video.
 */
export function tabLoading(editor: Element, tools?: Element | null, aspect = 16 / 9): TabStill {
  const rail = editor.querySelector(".simple-rail")?.getBoundingClientRect().width;
  const timeline = editor.querySelector(".timeline-panel")?.getBoundingClientRect().height;
  if (rail) seen.rail = rail;
  if (timeline) seen.timeline = timeline;
  const page = document.createElement("div");
  page.className = "tab-loading";
  page.innerHTML = `<div class="tab-loading-rail">
      <header>${block()}${block()}${block()}</header>
      <div class="tab-loading-rows">${row.repeat(5)}</div>
      <footer>${block()}</footer>
    </div>
    <div class="tab-loading-stage">
      <div class="tab-loading-view">${block()}</div>
      <div class="tab-loading-controls">${block()}${block()}</div>
      <div class="tab-loading-timeline">${block()}${block()}</div>
    </div>`;
  const buttons = document.createElement("div");
  buttons.className = "tab-loading tab-loading-tools";
  buttons.innerHTML = block() + block();
  const { width = 0, height = 0 } = tools?.getBoundingClientRect() ?? {};
  // Picking one tab after another draws this again. The light goes on from where it was.
  const since = -Math.round(performance.now() % 1600) + "ms";
  for (const part of [page, buttons]) part.style.setProperty("--since", since);
  page.style.setProperty("--rail", seen.rail + "px");
  page.style.setProperty("--timeline", seen.timeline + "px");
  page.style.setProperty("--aspect", String(aspect));
  return { editor: [page], tools: [buttons], toolsSize: { width, height }, fit: "", scrolled: [] };
}
