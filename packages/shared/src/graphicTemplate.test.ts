import { describe, expect, it } from "vitest";
import { extractGraphicSlots, instantiateGraphicTemplate } from "./graphicTemplate.js";

const LEGACY_FF_ARTICLE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Forward Future full-screen article</title>
<style>
  .ff-steps {
    background: #FF5033;
    clip-path: polygon(100% 0, 100% 100%, 0 100%, 0 84%, 17% 84%, 17% 68%, 34% 68%, 34% 52%, 51% 52%, 51% 36%, 68% 36%, 68% 20%, 84% 20%, 84% 0);
  }
</style>
</head>
<body>
<div class="ff-stage">
  <div class="ff-backdrop is-full" id="ff-backdrop" aria-hidden="true">
    <div class="ff-ticker-grid">
      <div class="ff-ticker-row is-primary" data-row="0">
        <div class="ff-ticker-track">
          <div class="ff-ticker-set"><span>FORWARD FUTURE // SPECIAL REPORT</span><span>FORWARD FUTURE // SPECIAL REPORT</span></div>
          <div class="ff-ticker-set" aria-hidden="true"><span>FORWARD FUTURE // SPECIAL REPORT</span><span>FORWARD FUTURE // SPECIAL REPORT</span></div>
        </div>
      </div>
    </div>
    <div class="ff-steps"></div>
  </div>
  <article class="ff-card" id="ff-card">
    <header class="ff-masthead">
      <div class="ff-mast-left">
        <div class="ff-pub-name">The Signal</div>
        <div class="ff-dateline">DEC. 2, 2026 // SPECIAL REPORT</div>
      </div>
      <span class="ff-kind-tag"><span class="ff-kind-dot"></span>ARTICLE</span>
    </header>
    <div class="ff-rule"></div>
    <div class="ff-kicker">COMPUTE &amp; HARDWARE</div>
    <h1 class="ff-headline">Open-weight models now match cloud benchmarks on one desktop</h1>
    <div class="ff-byline">By Jordan Ellis // San Francisco</div>
    <p class="ff-excerpt">For three years, flagship reasoning required data-center clusters.</p>
    <div class="ff-hl-wrap">
      <span class="ff-hl-line">Teams cut latency by 62 percent while keeping</span>
      <span class="ff-hl-line">every project file local on the editing machine.</span>
    </div>
    <footer class="ff-foot">
      <span>THESIGNAL.PRESS/WORKSTATION-BENCHMARKS</span>
      <span>DEC 2026</span>
    </footer>
  </article>
</div>
<script>
(() => {
  const DURATION = 8;
  const HL_START = 0.72;
  const HL_END = 1.42;
  window.scarletSeek = function(t) { return t + DURATION + HL_START + HL_END; };
})();
</script>
</body>
</html>`;

const DECLARATIVE_TWEET = `<!doctype html>
<html>
<head><title>Tweet</title></head>
<body>
  <header class="ff-masthead">
    <div class="ff-dateline" data-slot="dateline">DEC 2</div>
    <span class="ff-kind-tag"><span class="ff-kind-dot"></span><span data-slot="tag">POST</span></span>
  </header>
  <div class="ff-author">
    <div class="ff-avatar" data-slot="avatar">AR</div>
    <span class="ff-author-name" data-slot="authorName">Alex</span>
    <svg class="ff-verified" data-slot-toggle="verified" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>
    <span class="ff-handle" data-slot="handle">@alex</span>
  </div>
  <div class="ff-body">
    <p data-slot="body">Sample post body.</p>
    <div class="ff-hl-wrap" data-slot-lines="highlight" data-slot-optional>
      <span class="ff-hl-line is-butter">Sample highlighted line.</span>
    </div>
    <span class="ff-link" data-slot="link" data-slot-optional>example.com</span>
  </div>
  <footer class="ff-foot">
    <span data-slot="footerLeft" data-slot-optional>09:14</span>
    <span data-slot="footerRight" data-slot-optional><strong>2.4M</strong> VIEWS</span>
  </footer>
</body>
</html>`;

describe("graphicTemplate", () => {
  it("discovers all slots on legacy already-saved Forward Future article templates without data-slot", () => {
    const slots = extractGraphicSlots(LEGACY_FF_ARTICLE);
    expect(slots.map(s => s.name)).toEqual([
      "ticker",
      "publication",
      "dateline",
      "kicker",
      "headline",
      "byline",
      "excerpt",
      "tag",
      "highlight",
      "footerLeft",
      "footerRight",
      "highlightStart",
      "highlightEnd",
    ]);
    expect(slots.find(s => s.name === "kicker")?.sample).toBe("COMPUTE & HARDWARE");
    expect(slots.find(s => s.name === "tag")?.sample).toBe("ARTICLE");
    expect(slots.find(s => s.name === "highlight")).toEqual({
      name: "highlight",
      kind: "lines",
      sample: [
        "Teams cut latency by 62 percent while keeping",
        "every project file local on the editing machine.",
      ],
      optional: true,
    });
    expect(slots.find(s => s.name === "highlightStart")?.sample).toBe(0.72);
  });

  it("instantiates a CIRG card from the legacy Forward Future template while preserving stepped corner geometry, dot badge, and script timing", () => {
    const res = instantiateGraphicTemplate(LEGACY_FF_ARTICLE, {
      title: "CIRG Official Statement",
      duration: 6.5,
      fields: {
        ticker: "cirg.org // cryptographic resilience",
        publication: "CIRG.ORG",
        dateline: "NOV 2026 // OFFICIAL STATEMENT",
        tag: "MISSION",
        kicker: "INDEPENDENT CRYPTOGRAPHERS",
        headline: "Cryptography Incident Review Group & $100M <Audit>",
        byline: "",
        excerpt: "A group of cryptographers aiming to review and help navigate cryptanalytic advances.",
        highlight: [
          "We advise on how to disclose a break, communicate with those",
          "affected, and plan for cryptographic resilience.",
        ],
        footerLeft: "CIRG.ORG // FORTHCOMING STATEMENT",
        footerRight: "NOV 2026",
        highlightStart: 1.1,
        highlightEnd: 2.6,
      },
    });

    expect(res.unknownFields).toEqual([]);
    expect(res.unmatchedReplacements).toEqual([]);
    // Exact stepped pixelated corner CSS is preserved untouched.
    expect(res.html).toContain(
      "clip-path: polygon(100% 0, 100% 100%, 0 100%, 0 84%, 17% 84%, 17% 68%, 34% 68%, 34% 52%, 51% 52%, 51% 36%, 68% 36%, 68% 20%, 84% 20%, 84% 0);",
    );
    // All four ticker spans were uppercased and updated.
    expect(res.html.match(/CIRG\.ORG \/\/ CRYPTOGRAPHIC RESILIENCE/g)).toHaveLength(4);
    expect(res.html).not.toContain("FORWARD FUTURE // SPECIAL REPORT");
    // Kind badge preserves its orange dot span.
    expect(res.html).toContain('<span class="ff-kind-tag"><span class="ff-kind-dot"></span>MISSION</span>');
    // Special HTML characters and $100M are escaped literally without regex $-interpolation bugs.
    expect(res.html).toContain('<h1 class="ff-headline">Cryptography Incident Review Group &amp; $100M &lt;Audit&gt;</h1>');
    // Empty optional byline collapses with display:none.
    expect(res.html).toContain('<div class="ff-byline" style="display:none !important"></div>');
    // Highlight lines keep .ff-hl-line markup.
    expect(res.html).toContain('<span class="ff-hl-line">We advise on how to disclose a break, communicate with those</span>');
    expect(res.html).toContain('<span class="ff-hl-line">affected, and plan for cryptographic resilience.</span>');
    // Script timing constants and title are synced.
    expect(res.html).toContain("const DURATION = 6.5;");
    expect(res.html).toContain("const HL_START = 1.1;");
    expect(res.html).toContain("const HL_END = 2.6;");
    expect(res.html).toContain("<title>CIRG Official Statement</title>");
  });

  it("handles declarative data-slot, multi-paragraph body, butter highlights, verified toggle, and collapsing empty footers", () => {
    const res = instantiateGraphicTemplate(DECLARATIVE_TWEET, {
      fields: {
        dateline: "NOV 30, 2026",
        tag: "UPDATE",
        avatar: "SW",
        authorName: "Steve Weiss",
        verified: false,
        handle: "@steveweiss",
        body: ["First paragraph.\nLine 2.", "Second paragraph."],
        highlight: "One highlighted line\nSecond highlighted line",
        link: "",
        footerLeft: "",
        footerRight: "",
      },
    });

    expect(res.unknownFields).toEqual([]);
    expect(res.html).toContain('<span data-slot="tag">UPDATE</span>');
    expect(res.html).toContain('<svg class="ff-verified" data-slot-toggle="verified" viewBox="0 0 24 24" style="display:none !important">');
    expect(res.html).toContain('<p data-slot="body">First paragraph.<br>Line 2.</p>\n<p data-slot="body">Second paragraph.</p>');
    expect(res.html).toContain('<span class="ff-hl-line is-butter">One highlighted line</span>');
    expect(res.html).toContain('<span class="ff-hl-line is-butter">Second highlighted line</span>');
    expect(res.html).toContain('<span class="ff-link" data-slot="link" data-slot-optional style="display:none !important"></span>');
    expect(res.html).toContain('<footer class="ff-foot" style="display:none !important">');
  });

  it("supports mustache placeholders outside style/script and explicit literal replacements", () => {
    const page = `<!doctype html><html><head><style>.a{content:"{{Ignored}}"}</style></head><body><div>{{Name}} — {{Role}}</div><script>const x="{{Ignored}}";</script></body></html>`;
    expect(extractGraphicSlots(page).map(s => s.name)).toEqual(["Name", "Role"]);

    const filled = instantiateGraphicTemplate(page, {
      fields: { Name: "Ada <Lovelace>", Role: "Mathematician" },
      replacements: [{ find: " — ", replace: " · " }],
    });
    expect(filled.html).toContain("<div>Ada &lt;Lovelace&gt; · Mathematician</div>");
    expect(filled.html).toContain('content:"{{Ignored}}"');
    expect(filled.html).toContain('const x="{{Ignored}}";');
  });

  it("says which placeholders the page still shows, and not the ones a page keeps to itself", () => {
    const left = (page: string, fields: Record<string, string> = {}, replacements: Array<{ find: string; replace: string }> = []) =>
      instantiateGraphicTemplate(page, { fields, replacements }).unfilled;
    const card = "<h1>{{headline}}</h1><p>{{ kicker }} <b>{{kicker}}</b></p>";
    expect(left(card)).toEqual(["headline", "kicker"]);
    expect(left(card, { headline: "Type {{name}} here" })).toEqual(["kicker"]);
    expect(left(card, { headline: "Prices fell", kicker: "" })).toEqual([]);
    expect(left("<p>{{kicker}}</p>", {}, [{ find: "{{kicker}}", replace: "Now" }])).toEqual([]);
    for (const kept of ['<a hidden href="{{image2}}">{{link}}</a>', '<i data-stats="{{stats}}"></i>', '<div style="display:none"><p>{{note}}</p></div>',
      "<title>{{name}}</title>", "<!-- {{aside}} -->", "<style>/* {{ink}} */</style>"]) expect(left(card + kept, { headline: "Prices fell", kicker: "" })).toEqual([]);
    // Its script takes out the words nothing filled.
    for (const look of ['p.textContent.includes("{{")', "/\\{\\{/.test(p.textContent)"]) {
      expect(left(`${card}<script>for (const p of document.querySelectorAll("p")) if (${look}) p.remove();</script>`)).toEqual([]);
    }
  });

  it("only replaces copy in saved designs, even when the same text occurs in the animation and markup", () => {
    const page = '<style>.Blue { color: blue }</style><p class="Blue">Blue</p><p>Blue</p><script>move(Blue)</script>';
    const result = instantiateGraphicTemplate(page, {
      textOnlyReplacements: true,
      replacements: [
        { find: "move(Blue)", replace: "stop()" }, { find: "color: blue", replace: "display:none" },
        { find: 'class="Blue"', replace: 'hidden' }, { find: "Blue</p>", replace: "Red" },
        { find: "Blue", replace: "<b>Red</b>", all: false },
      ],
    });
    expect(result.unmatchedReplacements).toEqual(["move(Blue)", "color: blue", 'class="Blue"', "Blue</p>"]);
    expect(result.html).toBe(page.replace(">Blue<", ">&lt;b&gt;Red&lt;/b&gt;<"));
    // A custom page can still be revised, including its script.
    expect(instantiateGraphicTemplate(page, { replacements: [{ find: "move(Blue)", replace: "stop()" }] }).html).toContain("<script>stop()</script>");
  });

  it.each(["&#9999999999;", "&#xFFFFFFF;", "&#xD800;", "&#0;"])("reads a character code no character has (%s) as a page shows it", code => {
    const page = `<h1 data-slot="headline">Prices ${code} up &#65;</h1>`;
    expect(extractGraphicSlots(page)).toEqual([expect.objectContaining({ name: "headline", sample: "Prices \uFFFD up A" })]);
    expect(instantiateGraphicTemplate(page, { fields: { headline: "Prices fell" } }).html).toBe('<h1 data-slot="headline">Prices fell</h1>');
  });

  it("flags unknown non-empty fields and unmatched replacements while ignoring empty absent optional fields", () => {
    const res = instantiateGraphicTemplate(DECLARATIVE_TWEET, {
      fields: {
        kicker: "",
        notARealSlot: "Hello",
      },
      replacements: [{ find: "TEXT_THAT_IS_NOT_THERE", replace: "X" }],
    });
    expect(res.unknownFields).toEqual(["notARealSlot"]);
    expect(res.unmatchedReplacements).toEqual(["TEXT_THAT_IS_NOT_THERE"]);
  });

  it("unhides a previously cleared slot or toggle when a revision restores its value", () => {
    const hidden = instantiateGraphicTemplate(DECLARATIVE_TWEET, {
      fields: { verified: false, link: "" },
    });
    expect(hidden.html).toContain('data-slot-toggle="verified" viewBox="0 0 24 24" style="display:none !important"');
    expect(hidden.html).toContain('data-slot="link" data-slot-optional style="display:none !important"');

    const restored = instantiateGraphicTemplate(hidden.html, {
      fields: { verified: true, link: "cirg.org" },
    });
    expect(restored.html).not.toContain("display:none");
    expect(restored.html).toContain('<span class="ff-link" data-slot="link" data-slot-optional>cirg.org</span>');
  });

  it("discovers and updates exitDuration for both EXIT_DUR and legacy exitDur script constants", () => {
    const legacyWithExit = LEGACY_FF_ARTICLE.replace(
      "const HL_END = 1.42;",
      "const HL_END = 1.42;\n  const exitDur = 0.30;",
    );
    const legacySlots = extractGraphicSlots(legacyWithExit);
    expect(legacySlots.find(s => s.name === "exitDuration")).toEqual({
      name: "exitDuration",
      kind: "number",
      sample: 0.3,
      optional: true,
    });
    const zeroed = instantiateGraphicTemplate(legacyWithExit, { fields: { exitDuration: 0 } });
    expect(zeroed.unknownFields).toEqual([]);
    expect(zeroed.html).toContain("const exitDur = 0;");
    expect(extractGraphicSlots(zeroed.html).find(s => s.name === "exitDuration")?.sample).toBe(0);

    const modern = LEGACY_FF_ARTICLE.replace(
      "const HL_END = 1.42;",
      "const HL_END = 1.42;\n  const EXIT_DUR = 0;",
    );
    expect(extractGraphicSlots(modern).find(s => s.name === "exitDuration")?.sample).toBe(0);
    const withExit = instantiateGraphicTemplate(modern, { fields: { exitDuration: 0.25 } });
    expect(withExit.unknownFields).toEqual([]);
    expect(withExit.html).toContain("const EXIT_DUR = 0.25;");
  });

  it("treats tweet stat slots as optional and collapses/restores the X stats bar cleanly", () => {
    const withXStats = `<!doctype html><html><body>
      <div class="ff-x-stats">
        <span class="ff-x-stat"><span data-slot="replies" data-slot-optional>1.4K</span></span>
        <span class="ff-x-stat"><span data-slot="reposts" data-slot-optional>4.2K</span></span>
        <span class="ff-x-stat"><span data-slot="likes" data-slot-optional>38.6K</span></span>
        <span class="ff-x-stat"><span data-slot="views" data-slot-optional>2.4M</span></span>
      </div>
      <span hidden data-v="{{stats}}"></span>
    </body></html>`;

    const slots = extractGraphicSlots(withXStats);
    for (const name of ["replies", "reposts", "likes", "views", "stats"]) {
      expect(slots.find(s => s.name === name)?.optional).toBe(true);
    }

    const updated = instantiateGraphicTemplate(withXStats, {
      fields: { replies: "", reposts: "10.4K", likes: "66.3K", views: "16.7M" },
    });
    expect(updated.unknownFields).toEqual([]);
    expect(updated.html).toContain('<div class="ff-x-stats">');
    expect(updated.html).toContain('<span data-slot="replies" data-slot-optional style="display:none !important"></span>');
    expect(updated.html).toContain('<span data-slot="likes" data-slot-optional>66.3K</span>');
    expect(updated.html).toContain('<span data-slot="views" data-slot-optional>16.7M</span>');

    const cleared = instantiateGraphicTemplate(updated.html, {
      fields: { replies: "", reposts: "", likes: "", views: "" },
    });
    expect(cleared.html).toContain('<div class="ff-x-stats" style="display:none !important">');

    const restored = instantiateGraphicTemplate(cleared.html, {
      fields: { likes: "854", views: "190.7K" },
    });
    expect(restored.html).toContain('<div class="ff-x-stats">');
    expect(restored.html).toContain('<span data-slot="likes" data-slot-optional>854</span>');
    expect(restored.html).toContain('<span data-slot="views" data-slot-optional>190.7K</span>');
  });

  it("discovers and replaces data-slot-src image attributes without altering data-slot-src", () => {
    const html = `<!doctype html><html><body>
      <img class="portrait" data-slot-src="photo" src="data:image/svg+xml;utf8,%3Csvg/%3E" alt="" />
      <img class="badge" data-slot-src="logo" data-slot-optional alt="" />
      <div data-slot="name">Sample Name</div>
    </body></html>`;

    const slots = extractGraphicSlots(html);
    expect(slots).toEqual([
      { name: "photo", kind: "text", sample: "(sample image)" },
      { name: "logo", kind: "text", sample: "", optional: true },
      { name: "name", kind: "text", sample: "Sample Name" },
    ]);

    const filled = instantiateGraphicTemplate(html, {
      fields: { photo: "picture-1/portrait.png", logo: "picture-2/mark.png", name: "Alex Rivera" },
    });
    expect(filled.unknownFields).toEqual([]);
    expect(filled.appliedFields).toEqual(["photo", "logo", "name"]);
    expect(filled.html).toContain('<img class="portrait" data-slot-src="photo" src="picture-1/portrait.png" alt="" />');
    expect(filled.html).toContain('<img class="badge" data-slot-src="logo" data-slot-optional alt="" src="picture-2/mark.png" />');

    const cleared = instantiateGraphicTemplate(filled.html, { fields: { logo: "" } });
    expect(cleared.html).toContain('data-slot-src="logo"');
    expect(cleared.html).toContain('style="display:none !important"');

    const restored = instantiateGraphicTemplate(cleared.html, { fields: { logo: "picture-3/new.png" } });
    expect(restored.html).not.toContain("display:none");
    expect(restored.html).toContain('src="picture-3/new.png"');
  });
});
