// Evaluated in the disposable, muted Scarlet window by macos.py run --measure.
// Keep route-specific content checks here so a title or a loading shell cannot win a timing.
(() => {
  // A covered page keeps its layout. Only controls on the current page count.
  const foreground = selector => `:is(${selector}):not([inert] *)`;
  const one = selector => document.querySelector(foreground(selector));
  const all = selector => [...document.querySelectorAll(foreground(selector))];
  const visible = el => !!el?.getClientRects().length;
  const has = selector => visible(one(selector));
  const button = label => all("button,a").find(el =>
    visible(el) && (el.textContent.trim() === label || el.getAttribute("aria-label") === label));
  const click = target => {
    const el = typeof target === "string" ? one(target) : target;
    if (!el) throw Error("Missing control");
    el.click();
  };
  const escape = () => (document.activeElement || document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));

  function navigate(path) {
    const link = all("a").find(el => el.getAttribute("href") === path && visible(el));
    if (link) return link.click();
    // Some destinations have no link from the current screen. Use the same in-app router.
    history.pushState({ idx: (history.state?.idx ?? 0) + 1, key: Math.random().toString(36).slice(2) }, "", path);
    window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  }

  const workspace = () => has(".timeline-slider") && has(".monitor-playback") && has(".simple-header .simple-more")
    && has(".review-rail") && has(".project-info-name") && !has('[aria-label="Loading"]');
  const library = () => has(".project-caption h2") && all(".project-card").length >= 32 && has('a[aria-label="Settings"]');
  const panels = [
    ["Transcript", ".transcript-words", () => has(".reading-passage [data-w]") && !one(".transcript-state")],
    ["Transitions", ".tx-tabs", () => has(".tx-tile")],
    ["Learnings", ".learn-panel", () => has(".learn-empty,.learn-rule")],
    ["Project settings", "#ps-name", () => !!one("#ps-name")?.value],
    ["Export", "#export-panel", () => has(".export-tabs") && has(".export-section")],
  ];
  // Each editor tab also supplies its saved item link and a ready marker shared by new and saved items.
  const tabs = [
    ["General", "/settings", () => has(".talking-to-you-field") && has(".check-in-preferences") && has(".learning-preferences")],
    ["Models", "/settings#models", () => has(".task-models-list button") && has("#task-models-heading")],
    ["Providers", "/settings#accounts", () => has("#hosts [data-provider]") && !has('#hosts [aria-label="Loading"]')],
    ["Linked computers", "/settings#connections", () => has("#linked-settings") && has("#linked-settings button")],
    ["Connectors", "/settings#connectors", () => has('section[aria-label="Google Drive"] h2') && has("#youtube-settings button") && !has('section[aria-label="Google Drive"] [aria-label="Loading"]')],
    ["Media", "/settings#media", () => has(".all-media") && has(".all-media summary, .all-media-project, .all-media button") && has(".media-storage-preferences")],
    ["Skills", "/settings/skills", () => has(".skill-row a") && has(".skill-search input"), ".skill-row a", "#sk-name"],
    ["Styles", "/settings/styles", () => has(".style-guide-starter") && has("a.style-guide-card"), "a.style-guide-card", '[aria-label="Style chat"]'],
    ["Learn", "/settings/learn", () => has('[aria-label="Learn"] .style-guide-card'), "a.style-guide-card", ".learn-chat-scroll"],
    ["Shortcuts", "/settings#shortcuts", () => has(".shortcuts-row-label") && has("#shortcuts-preset-heading")],
    ["Usage", "/settings#usage", () => all(".usage-refresh").length >= 2 && !one(".usage-refresh:disabled") && has('[aria-label="Token usage"]')],
    ["Advanced", "/settings#advanced", () => has("#desktop") && has("#alpha") && !one("#desktop").textContent.includes("Loading diagnostics")],
    ["Updates", "/settings#updates", () => has(".computer-update-row") && has("#changelog-heading")],
    ["About", "/settings#about", () => has(".about-telemetry-toggle") && has(".about-settings h2")],
  ];

  async function run({ rounds = 20, section = "all", project, settle = 45 }) {
    if (!window.__scarletBenchMuted || !window.__TAURI_INTERNALS__) throw Error("Expected the private muted native window");
    if (!/^\/p\/[\w-]+$/.test(project)) throw Error("Specify a local fixture path /p/<id>");
    if (!["all", "workspace", "library", "settings"].includes(section) || !Number.isInteger(rounds) || rounds < 1
      || !Number.isFinite(settle) || settle < 0) throw Error("Invalid section, rounds or settle");
    const stats = {}, requests = {}, summary = {};
    const result = { stats, requests, summary, viewport: [innerWidth, innerHeight], section, rounds, settle };
    window.scarletPlaybackBench.partial = result;
    performance.setResourceTimingBufferSize(50000);

    // An unnamed step is navigation between samples. Settling and request accounting are outside the timer.
    async function timed(label, action, ready) {
      result.step = label || "Set up next sample";
      const start = performance.now();
      action();
      for (;;) {
        await new Promise(requestAnimationFrame);
        if (ready() && !has(".boot-splash")) break;
        if (performance.now() - start > 4500) throw Error("Timed out on " + result.step);
      }
      const elapsed = performance.now() - start;
      if (label) (stats[label] ??= []).push(elapsed);
      await new Promise(resolve => setTimeout(resolve, settle));
      if (!label) return;
      const counts = { settings: 0, devices: 0 };
      for (const entry of performance.getEntriesByType("resource")) {
        if (entry.startTime < start) continue;
        const path = new URL(entry.name).pathname;
        if (path === "/api/settings") counts.settings++;
        if (path === "/api/devices") counts.devices++;
      }
      (requests[label] ??= []).push(counts);
    }

    const close = (name, selector) => timed("Close " + name, escape, () => !has(selector));
    async function visitWorkspace() {
      await timed("Project info", () => click(".project-info-trigger"), () => has(".project-info-menu"));
      await close("Project info", ".project-info-menu");
      await timed("Media drawer", () => click(".simple-media"), () =>
        has(".media-name") && has(".media-open") && one("img.media-thumb")?.naturalWidth > 0);
      await timed("Notes mode", () => click(".media-open"), () => has(".notes-mode-file-name") && has(".timeline-slider"));
      await timed("Return to edit", () => click(".notes-mode-back"), workspace);
      for (const [name, selector, ready] of panels) {
        // Sample More once per round. Each panel gets the same setup.
        await timed(name === "Transcript" ? "More menu" : "", () => click(".simple-more"),
          () => has('[role="menu"] .simple-menu-project') && !!button("Project settings"));
        await timed(name, () => click(all('[role="menuitem"]').find(el => el.textContent.trim().startsWith(name))),
          () => has(selector) && ready());
        await close(name, selector);
      }
      await timed("", () => click(".simple-more"), () => has('[role="menuitem"][href="/settings#updates"]'));
      const timeline = one(".timeline-slider");
      const picture = one(".watch-monitor video:not([hidden] *)");
      await timed("Updates from project", () => click('[role="menuitem"][href="/settings#updates"]'),
        () => has(".computer-update-row") && has("#changelog-heading"));
      await timed("Back from updates", escape, workspace);
      if (timeline !== one(".timeline-slider") || (picture && !picture.isConnected)) {
        throw Error("Returning from Updates rebuilt the editor");
      }
    }

    async function visitLibrary() {
      await timed("Projects", () => click(".simple-back"), library);
      await timed("Project actions", () => click(".project-actions button"), () => !!button("Rename") && has('[role="menu"]'));
      await timed("Rename", () => click(button("Rename")), () => !!one('[id^="rename-"]')?.value);
      await close("Rename", '[id^="rename-"]');
      await timed("New project", () => click(button("New project")), () => has("#np-name"));
      await close("New project", "#np-name");
      for (const layout of ["Grid", "List"]) {
        const toggle = () => button(layout + " view");
        await timed(layout, () => click(toggle()), () => toggle()?.getAttribute("aria-pressed") === "true" && library());
      }
    }

    async function visitSettings() {
      for (const [name, path, ready, item, editor] of tabs) {
        const loaded = () => one(".settings-section-title")?.textContent === name && ready() && !has('.settings-page [aria-label="Loading"]');
        await timed(name, () => navigate(path), loaded);
        if (!item) continue;
        const saved = one(item)?.getAttribute("href");
        if (!saved?.startsWith(path + "/") || saved === path + "/new") throw Error("Missing saved item in " + name);
        for (const [kind, target] of [["New", path + "/new"], ["Saved", saved]]) {
          await timed(kind + " " + name, () => navigate(target), () => location.pathname === target &&
            has(".skill-editor-toolbar") && has(".skill-editor-body") && has(editor) && !has('[aria-label="Loading"]'));
          await timed("", () => navigate(path), loaded);
        }
      }
      await timed("Back to projects", () => navigate("/"), library);
    }

    for (let i = 0; i < rounds; i++) {
      if (section !== "settings" && !workspace()) await timed("", () => navigate(project), workspace);
      if (section === "all" || section === "workspace") await visitWorkspace();
      if (section === "all" || section === "library") await visitLibrary();
      if (section === "all" || section === "settings") await visitSettings();
      if (section !== "workspace") await timed("Open interview", () => navigate(project), workspace);
    }
    delete result.step;
    result.overBudget = [];
    for (const [name, samples] of Object.entries(stats)) {
      const sorted = [...samples].sort((a, b) => a - b);
      const pct = p => sorted[Math.ceil(sorted.length * p) - 1];
      const peak = key => Math.max(...requests[name].map(row => row[key]));
      summary[name] = [samples.length, +pct(.5).toFixed(1), +pct(.95).toFixed(1), peak("settings"), peak("devices")];
      if (pct(.95) >= 50) result.overBudget.push(name);
    }
    result.passed = section === "all" && rounds >= 20 && !result.overBudget.length;
    return result;
  }

  window.scarletPlaybackBench = { run, tabs: tabs.map(([name, path, , item]) => ({ name, path, editor: !!item })) };
})();
