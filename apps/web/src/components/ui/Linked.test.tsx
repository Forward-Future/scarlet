// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const openUrl = vi.hoisted(() => vi.fn(async (_url: string) => undefined));
vi.mock("../../lib/desktop", () => ({ desktop: { openUrl } }));

import { Linked, TimestampClockContext, TimestampText, linkParts, linkedText, shortLinkLabel, stripStandaloneUrls } from "./Linked";

let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.replaceChildren(); openUrl.mockClear(); });

it("finds the addresses in Scarlet's words, written out or as Markdown, and leaves the sentence its punctuation", () => {
  const url = "https://www.youtube.com/watch?v=zqzk43bSdDI&t=508s";
  expect(linkParts(`Kontorovich is at ${url}. Ellenberg: [Watch from 1:26](https://www.youtube.com/watch?v=zqzk43bSdDI&t=86s)!`)).toEqual([
    "Kontorovich is at ", { url, label: "youtube.com/watch?v=zqzk43bSdDI&t=508s" }, ". Ellenberg: ",
    { url: "https://www.youtube.com/watch?v=zqzk43bSdDI&t=86s", label: "Watch from 1:26" }, "!",
  ]);
  // A bracket inside the address is its own; one that only closes the sentence's aside is not.
  expect(linkParts("(see https://en.wikipedia.org/wiki/Riemann_(surface))")[1]).toMatchObject({ url: "https://en.wikipedia.org/wiki/Riemann_(surface)" });
  expect(linkParts("(see https://example.com/paper)")[1]).toMatchObject({ url: "https://example.com/paper" });
  expect(linkParts("Read [Riemann surface](https://en.wikipedia.org/wiki/Riemann_(surface)).")).toEqual([
    "Read ", { url: "https://en.wikipedia.org/wiki/Riemann_(surface)", label: "Riemann surface" }, "."]);
  expect(linkedText(`Play ${url}.`)).toBe("Play youtube.com/watch?v=zqzk43bSdDI&t=508s.");
  expect(linkParts("Nothing to open here.")).toEqual(["Nothing to open here."]);
});

it("ends an address at a dash, a quote or the marks around it, and keeps the ones it is spelled with", () => {
  const url = "https://example.com/report";
  const said: Array<[string, string]> = [
    [`From ${url}—the page you linked.`, "—the page you linked."],
    [`Read \`${url}\`.`, "`."],
    [`Read \`${url}\`, then the notes.`, "`, then the notes."],
    [`Read **${url}** first.`, "** first."],
    [`Read **${url}.**`, ".**"],
    [`Read *${url}*.`, "*."],
    [`Read '${url}'.`, "'."],
    [`Read ${url}…`, "…"],
    [`Read ${url} — the page you linked.`, " — the page you linked."],
  ];
  for (const [text, after] of said) expect(linkParts(text).slice(1), text).toEqual([{ url, label: "example.com/report" }, after]);
  const whole = [
    "https://en.wikipedia.org/wiki/McDonald's",
    "https://en.wikipedia.org/wiki/Hardy–Littlewood_circle_method",
    "https://en.wikipedia.org/wiki/Riemann_(surface)",
    "https://example.com/a*b",
    "https://example.com/draft_",
  ];
  for (const address of whole) expect(linkParts(`See ${address} for more.`)[1], address).toMatchObject({ url: address });
  expect(linkParts("('https://en.wikipedia.org/wiki/Riemann_(surface)')")[1]).toMatchObject({ url: "https://en.wikipedia.org/wiki/Riemann_(surface)" });
  // The words after the dash are the sentence's, not the link's.
  expect(stripStandaloneUrls(`Shows the figures from ${url}—the page you linked.`))
    .toBe(`Shows the figures from [example.com](${url})—the page you linked.`);
});

it("opens an address in the browser without the press reaching the words it is in", () => {
  const folded = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root!.render(<p onClick={folded}><Linked text="Found it: https://example.com/clip. And http://example.com/old stays text." /></p>));
  const links = container.querySelectorAll("a.said-link");
  expect([...links].map(a => [a.textContent, a.getAttribute("title")])).toEqual([["example.com/clip", "https://example.com/clip"]]);
  expect(container.textContent).toBe("Found it: example.com/clip. And example.com/old stays text.");
  // An address that isn't opened says itself whole on hover.
  expect(container.querySelector("span[title]")?.getAttribute("title")).toBe("http://example.com/old");
  act(() => (links[0] as HTMLElement).click());
  expect(openUrl).toHaveBeenCalledWith("https://example.com/clip");
  expect(folded).not.toHaveBeenCalled();
});

it("formats short link labels and strips standalone source-URL sentences from edit card prose", () => {
  expect(shortLinkLabel("https://finance.yahoo.com/quote/BTC-USD/history")).toBe("Yahoo Finance · BTC-USD");
  expect(shortLinkLabel("https://finance.yahoo.com/quote/NET/history")).toBe("Yahoo Finance · NET");
  expect(shortLinkLabel("https://www.google.com/finance/quote/NET:NYSE?window=5D")).toBe("Google Finance · NET");
  expect(shortLinkLabel("https://x.com/elonmusk/status/123456")).toBe("X · @elonmusk");
  expect(shortLinkLabel("https://en.wikipedia.org/wiki/RSA_(cryptosystem)")).toBe("Wikipedia · RSA (cryptosystem)");
  expect(shortLinkLabel("https://www.reuters.com/technology/cybersecurity/nsa-warning-2026/")).toBe("reuters.com");

  expect(stripStandaloneUrls(
    "Plotted the Dec 2–3 prices from Yahoo Finance. https://finance.yahoo.com/quote/BTC-USD/history and https://finance.yahoo.com/quote/NET/history.",
  )).toBe("Plotted the Dec 2–3 prices from Yahoo Finance.");

  // Parenthetical source asides are stripped cleanly too, while inline prose links stay intact.
  expect(stripStandaloneUrls("Shows the NSA advisory (via https://www.cisa.gov/news/advisory).")).toBe("Shows the NSA advisory.");
  expect(stripStandaloneUrls("Uses charts for [Bitcoin](https://finance.yahoo.com/quote/BTC-USD/history) as you speak."))
    .toBe("Uses charts for [Bitcoin](https://finance.yahoo.com/quote/BTC-USD/history) as you speak.");
});

it("turns in-range timestamps into subtle clickable jump buttons only inside a timestamp clock, without touching URLs or aspect ratios", () => {
  const seek = vi.fn();
  const outer = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);

  // Without a clock, timestamps stay plain text.
  act(() => root!.render(<Linked text="Check 0:10 and 1:20." />));
  expect(container.querySelector(".inline-timestamp")).toBeNull();

  // With a clock, in-range clocks become buttons; URLs, Markdown link labels, aspect ratios, and out-of-range clocks stay untouched.
  act(() => root!.render(
    <TimestampClockContext.Provider value={{ duration: 1000, seek }}>
      <p onClick={outer}>
        <Linked text="At 0:04 check 0:11–0:13, keep 9:16, ignore 99:00, and [watch 1:26](https://example.com/1:26)." />
      </p>
      <p id="plain"><TimestampText text="Jump to 1:10" /></p>
      <p id="other">Unrelated selected text</p>
    </TimestampClockContext.Provider>,
  ));
  const buttons = [...container.querySelectorAll<HTMLButtonElement>("button.inline-timestamp")];
  expect(buttons.map(b => [b.textContent, b.getAttribute("title"), b.getAttribute("aria-label")])).toEqual([
    ["0:04", "Jump to 0:04", "Jump to 0:04"],
    ["0:11", "Jump to 0:11", "Jump to 0:11"],
    ["0:13", "Jump to 0:13", "Jump to 0:13"],
    ["1:10", "Jump to 1:10", "Jump to 1:10"],
  ]);
  expect(container.querySelectorAll("a.said-link")).toHaveLength(1);
  expect(container.querySelector("a.said-link")?.textContent).toBe("watch 1:26");

  // Clicking seeks and does not bubble to the enclosing paragraph.
  act(() => buttons[0]!.click());
  act(() => buttons[3]!.click());
  expect(seek.mock.calls).toEqual([[4], [70]]);
  expect(outer).not.toHaveBeenCalled();

  // An active text selection covering the timestamp suppresses seeking; an unrelated selection does not.
  const selection = window.getSelection()!;
  const covered = document.createRange();
  covered.selectNodeContents(buttons[1]!);
  selection.removeAllRanges();
  selection.addRange(covered);
  act(() => buttons[1]!.click());
  expect(seek).toHaveBeenCalledTimes(2);

  const unrelated = document.createRange();
  unrelated.selectNodeContents(container.querySelector("#other")!);
  selection.removeAllRanges();
  selection.addRange(unrelated);
  act(() => buttons[1]!.click());
  expect(seek).toHaveBeenLastCalledWith(11);
  selection.removeAllRanges();
});
