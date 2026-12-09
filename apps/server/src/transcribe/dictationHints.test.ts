import { expect, it } from "vitest";
import { dictationPrompt, isPromptEcho, spokenTimesToClocks } from "./dictationHints.js";

it("writes spoken times as clocks after words that point at a time", () => {
  expect(spokenTimesToClocks("At five twelve, cut the pause.")).toBe("At 5:12, cut the pause.");
  expect(spokenTimesToClocks("Cut the pause at one oh five")).toBe("Cut the pause at 1:05");
  expect(spokenTimesToClocks("at two thirty add a title")).toBe("at 2:30 add a title");
  expect(spokenTimesToClocks("from twelve fifteen to twelve forty-five, tighten it")).toBe("from 12:15 to 12:45, tighten it");
  expect(spokenTimesToClocks("around one twenty three the audio drops")).toBe("around 1:23 the audio drops");
  expect(spokenTimesToClocks("between 2.30 and 2.45 remove the ums")).toBe("between 2:30 and 2:45 remove the ums");
  expect(spokenTimesToClocks("At 512, cut that.")).toBe("At 5:12, cut that.");
  expect(spokenTimesToClocks("from 1205 to 1230")).toBe("from 12:05 to 12:30");
  expect(spokenTimesToClocks("skip to 5 12 please")).toBe("skip to 5:12 please");
  expect(spokenTimesToClocks("at two minutes and thirty seconds zoom in")).toBe("at 2:30 zoom in");
  expect(spokenTimesToClocks("at 3 minutes 5 seconds zoom in")).toBe("at 3:05 zoom in");
  expect(spokenTimesToClocks("at 4 minutes, add music")).toBe("at 4:00, add music");
});

it("writes a spoken clock that opens the message", () => {
  expect(spokenTimesToClocks("Five twelve, cut the pause.")).toBe("5:12, cut the pause.");
  expect(spokenTimesToClocks("5.12 cut the pause")).toBe("5:12 cut the pause");
  // As Whisper wrote spoken requests on 2026-12-08.
  expect(spokenTimesToClocks("105, zoom in on his face.")).toBe("1:05, zoom in on his face.");
  expect(spokenTimesToClocks("1215 to 1240, tighten it up.")).toBe("12:15 to 12:40, tighten it up.");
  expect(spokenTimesToClocks("Remove everything from 410 to 450.")).toBe("Remove everything from 4:10 to 4:50.");
  expect(spokenTimesToClocks("Cut from 410-450.")).toBe("Cut from 4:10-4:50.");
});

it("leaves counts, measures, lengths and clocks already written as they were said", () => {
  for (const said of [
    "Two clips need captions.",
    "Five twenty people watched it.",
    "Export it at 1080p.",
    "Make it 120 fps at 1080.",
    "Set the volume to 200%.",
    "Use the footage from 2019.",
    "2019, what a year.",
    "500 people watched it.",
    "Keep it about two minutes long.",
    "Trim it to two minutes.",
    "Cut 30 seconds from the intro.",
    "At 5:12, cut the pause.",
    "From 2:30 to 2:45, tighten it up.",
    "at one point it gets loud",
    "between two and three takes",
    "",
  ]) expect(spokenTimesToClocks(said)).toBe(said);
});

it("gives Whisper an English example of times, or only clocks for another language", () => {
  expect(dictationPrompt()).toMatch(/At 1:05/);
  expect(dictationPrompt("auto")).toMatch(/At 1:05/);
  expect(dictationPrompt("en")).toMatch(/At 1:05/);
  expect(dictationPrompt("es")).not.toMatch(/[a-z]/i);
});

it("recognizes Whisper writing back its own prompt", () => {
  expect(isPromptEcho(dictationPrompt())).toBe(true);
  expect(isPromptEcho("at 1:05, cut the pause.")).toBe(true);
  expect(isPromptEcho("From 12:30 to 12:45, tighten it up.")).toBe(true);
  expect(isPromptEcho(dictationPrompt("fr"))).toBe(true);
  // Pieces of it, and times alone, as Whisper wrote over steady noise.
  expect(isPromptEcho("2:30, tighten it up.")).toBe(true);
  expect(isPromptEcho("2:50,0:00:00:00.")).toBe(true);
  expect(isPromptEcho("At 3:10, cut the cough.")).toBe(false);
  expect(isPromptEcho("Make the music quieter.")).toBe(false);
  expect(isPromptEcho("")).toBe(false);
});
