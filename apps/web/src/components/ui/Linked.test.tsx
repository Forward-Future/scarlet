// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const openUrl = vi.hoisted(() => vi.fn(async (_url: string) => undefined));
vi.mock("../../lib/desktop", () => ({ desktop: { openUrl } }));

import { Linked, SourceLinks, extractSourceLinks, linkParts, linkedText, shortLinkLabel } from "./Linked";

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

it("formats clean short source labels and extracts standalone URL sentences for edit cards", () => {
  expect(shortLinkLabel("https://finance.yahoo.com/quote/BTC-USD/history")).toBe("Yahoo Finance · BTC-USD");
  expect(shortLinkLabel("https://finance.yahoo.com/quote/NET/history")).toBe("Yahoo Finance · NET");
  expect(shortLinkLabel("https://www.google.com/finance/quote/NET:NYSE?window=5D")).toBe("Google Finance · NET");
  expect(shortLinkLabel("https://x.com/elonmusk/status/123456")).toBe("X · @elonmusk");
  expect(shortLinkLabel("https://en.wikipedia.org/wiki/RSA_(cryptosystem)")).toBe("Wikipedia · RSA (cryptosystem)");
  expect(shortLinkLabel("https://www.reuters.com/technology/cybersecurity/nsa-warning-2026/")).toBe("reuters.com");

  const extracted = extractSourceLinks(
    "Plotted the Dec 2–3 prices from Yahoo Finance. https://finance.yahoo.com/quote/BTC-USD/history and https://finance.yahoo.com/quote/NET/history.",
  );
  expect(extracted).toEqual({
    body: "Plotted the Dec 2–3 prices from Yahoo Finance.",
    links: [
      { url: "https://finance.yahoo.com/quote/BTC-USD/history", label: "Yahoo Finance · BTC-USD" },
      { url: "https://finance.yahoo.com/quote/NET/history", label: "Yahoo Finance · NET" },
    ],
  });

  // Parenthetical source asides are pulled cleanly too, while inline prose links stay in place.
  expect(extractSourceLinks("Shows the NSA advisory (via https://www.cisa.gov/news/advisory).")).toEqual({
    body: "Shows the NSA advisory.",
    links: [{ url: "https://www.cisa.gov/news/advisory", label: "cisa.gov" }],
  });
  expect(extractSourceLinks("Uses charts for [Bitcoin](https://finance.yahoo.com/quote/BTC-USD/history) as you speak.")).toEqual({
    body: "Uses charts for [Bitcoin](https://finance.yahoo.com/quote/BTC-USD/history) as you speak.",
    links: [],
  });

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root!.render(<SourceLinks links={extracted.links} />));
  const rendered = container.querySelectorAll("a.edit-card-source");
  expect([...rendered].map(a => [a.textContent, a.getAttribute("title")])).toEqual([
    ["Yahoo Finance · BTC-USD", "https://finance.yahoo.com/quote/BTC-USD/history"],
    ["Yahoo Finance · NET", "https://finance.yahoo.com/quote/NET/history"],
  ]);
  act(() => (rendered[0] as HTMLElement).click());
  expect(openUrl).toHaveBeenCalledWith("https://finance.yahoo.com/quote/BTC-USD/history");
});
