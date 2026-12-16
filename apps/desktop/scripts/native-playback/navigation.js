// Run inside the isolated, muted Scarlet benchmark window with the bundled sample open.
window.scarletPlaybackBench = {
  async run({ rounds = 20 }) {
    if (!Number.isInteger(rounds) || rounds < 1) throw Error("Expected a positive round count");
    // A covered page keeps its layout. Only controls on the current page count.
    const foreground = selector => `:is(${selector}):not([inert] *)`;
    const q = selector => document.querySelector(foreground(selector));
    const all = selector => [...document.querySelectorAll(foreground(selector))];
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const shown = n => n && n.getClientRects().length && getComputedStyle(n).visibility === "visible";
    const has = (s, text) => all(s).some(n => shown(n) && n.innerText.includes(text));
    const byText = (s, t) => all(s).find(n => n.textContent.trim() === t);
    const samples = {};
    const project = location.pathname;
    const click = async (name, target, ready) => {
      if (typeof target === "string") target = q(target);
      if (!target || target.disabled) throw Error("Missing control for " + name);
      const start = performance.now();
      target.click();
      do {
        await frame();
        if (ready()) {
          // Allow a paint with the actual content, then verify it survived the next frame.
          await frame();
          if (ready()) {
            if (name) (samples[name] ??= []).push(Math.round((performance.now() - start) * 10) / 10);
            return;
          }
        }
      } while (performance.now() - start < 30000);
      throw Error("Timed out on " + name + " in " + location.pathname + location.hash + " " + document.body.innerText.slice(0,220));
    };
    const close = (name, s = "dialog[open] [aria-label=Close]") => click("Close " + name, s, () => !shown(q(s)));
    const library = () => {
      const sample = q('.project-link[href="' + project + '"]');
      const size = sample?.querySelector(".project-size-total");
      return shown(sample?.querySelector("h2")) && shown(sample.querySelector(".project-format")) &&
        shown(size) && /\d/.test(size.textContent);
    };
    const menu = () => shown(q('[role=menuitem]'));
    const tabs = {
      General: "Ask me to check", Models: "Task models", Accounts: "Refresh models", "Linked computers": "Your other computers", Connectors: "Google Drive",
      Media: "All media", Skills: "Getting started", Styles: "Built-in styles", Shortcuts: "Keyboard shortcuts",
      Usage: "Cached files", Advanced: "Requests at once", Updates: "What’s new", About: "Usage telemetry",
    };
    // WebKit limits history writes in a short interval. Pace whole rounds outside
    // the measured clicks or rapid navigation can force a document reload.
    let previousRound = -Infinity;
    for (let i = 0; i < rounds; i++) {
      const delay = previousRound + 7500 - performance.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      previousRound = performance.now();
      await click("Media drawer", ".simple-media", () => has("dialog[open]", "Scott Kelly"));
      await close("Media");
      await click(null, ".simple-media", () => shown(q(".media-open")));
      await click("Notes mode", ".media-open", () => shown(q(".notes-mode-back")) && shown(q(".timeline-slider")));
      await click("Leave Notes", ".notes-mode-back", () => shown(q(".timeline-slider")) && shown(q(".project-info-trigger")));
      const done = () => all("button.review-sec").find(n => n.textContent.includes("Done"));
      if (shown(q(".simple-edit"))) await click(null, done(), () => !shown(q(".simple-edit")));
      await click("Done", done(), () => has(".simple-edit", "Silence before the first word"));
      await click(null, done(), () => !shown(q(".simple-edit")));
      for (const [name, ready, dismiss] of [
        ["Transcript", () => has(".simple-transcript-rail", "bullying"), '[aria-label="Close transcript"]'],
        ["Transitions", () => shown(q(".tx-title")), '[aria-label="Close transitions"]'],
        ["Project settings", () => has("dialog[open]", "Move to Trash")],
        ["Export dialog", () => has("dialog[open]", "Whole video")],
      ]) {
        await click(name === "Transcript" ? "Project menu" : null, "[aria-label=More]", menu);
        await click(name, byText("[role=menuitem]", name.split(" dialog")[0]), ready);
        await close(name, dismiss);
      }
      await click("Projects", ".simple-back", library);
      if (q(".project-collection.grid")) await click(null, '[aria-label="List view"]', () => q(".project-collection.list"));
      await click("Grid", '[aria-label="Grid view"]', () => library() && q(".project-collection.grid"));
      await click("List", '[aria-label="List view"]', () => library() && q(".project-collection.list"));
      const box = n => all(".project-card input[type=checkbox]")[n];
      await click("Select first", box(0), () => q(".project-card.is-selected"));
      await click("Select another", box(1), () => all(".project-card.is-selected").length === 2);
      await click(null, box(1), () => !box(1).checked);
      await click("Clear selection", box(0), () => library() && !box(0).checked);
      await click("New project", ".library-heading .btn-primary", () => has("dialog[open]", "Choose files"));
      await close("New project");
      for (const [tab, content] of Object.entries(tabs)) {
        const target = tab === "General" ? 'a[aria-label=Settings]' : byText(".settings-nav a", tab);
        await click("Settings / " + tab, target, () => q(".settings-section-title")?.innerText === tab &&
          has(".settings-page", content) && (tab !== "Media" || has(".all-media-summary", "Scott Kelly")) && !/Loading[^\n]*…/.test(q(".settings-page").innerText));
        if (tab === "Skills" || tab === "Styles") {
          const ready = tab === "Skills" ? () => shown(q(".skill-find-trigger")) : () => shown(q('[aria-label="Use as default style"]'));
          await click("New " + (tab === "Skills" ? "skill" : "style"), ".settings-page a.btn-primary", ready);
          await click(null, byText("button", "← " + tab), () => has(".settings-page", content));
        }
      }
      const extra = all(".settings-nav a").map(n => n.textContent.trim()).filter(t => !(t in tabs));
      if (extra.length) throw Error("Add readiness checks for " + extra.join(", "));
      await click("Back from settings", ".settings-back", library);
      await click("Open sample", '.project-link[href="' + project + '"]', () => shown(q(".timeline-slider")) &&
        has(".review-sec", "4") && has(".project-info-trigger", "Scott Kelly"));
    }
    return Object.fromEntries(Object.entries(samples).map(([name, ms]) => {
      const sorted = [...ms].sort((a,b) => a-b);
      return [name, { p50: sorted[Math.ceil(ms.length * .5)-1], p95: sorted[Math.ceil(ms.length * .95)-1], ms }];
    }));
  },
};
