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

it("leaves an amount as it was said", () => {
  for (const said of [
    "Trim the pauses to 0.25 seconds.",
    "0.25 seconds is plenty.",
    "Shorten every gap from 0.75 seconds to 0.25 seconds.",
    "Speed it up to 1.25 times.",
    "Raise it to 2.25 dB.",
    "Set the type to 120 points.",
    "Zoom to 120 per cent.",
    "Keep the file about 250 MB.",
    "Say it got about 1.25 million views.",
    "Keep it about 2.30 minutes long.",
    // The unit said once, after the second number.
    "Keep pauses between 0.25 and 0.40 seconds.",
    "Stretch the pause from 0.25 to 0.40 seconds after each line.",
    "Cut it down from 120 to 90 seconds.",
    "Zoom from 100 to 120 percent.",
    "Zoom from 100-120%.",
    "Speed it up from 1.25 to 1.5x.",
    "Set the zoom to 110 or 120 percent.",
    "Keep the zoom around 100 to 120 percent.",
    "Keep the volume around 100 to 80 percent.",
    "Keep the pauses around 0.25 to 0.40 seconds.",
    "Stretch the gap from 100 to 150 milliseconds after each line.",
    // Sizes and prices.
    "Resize the screenshot to 640 by 360.",
    "Resize it to 540 by 960 pixels.",
    "Resize the logo to 120 by 80 pixels.",
    "Say revenue goes from $120 to $450.",
    "Show the price drop from €4.50 to 3.25 €.",
    "Say it costs around 350 dollars.",
  ]) expect(spokenTimesToClocks(said)).toBe(said);
});

it("still writes a time as a clock with an amount beside it", () => {
  expect(spokenTimesToClocks("At 5.12, words come up.")).toBe("At 5:12, words come up.");
  // Words, frames and clips come whole, so a decimal before them is a time without the comma too.
  expect(spokenTimesToClocks("At 5.12 words come up.")).toBe("At 5:12 words come up.");
  expect(spokenTimesToClocks("5.12 clip the pause")).toBe("5:12 clip the pause");
  expect(spokenTimesToClocks("From 2.30 to 2.45 frames are missing.")).toBe("From 2:30 to 2:45 frames are missing.");
  expect(spokenTimesToClocks("At 512 point the arrow at the logo.")).toBe("At 5:12 point the arrow at the logo.");
  expect(spokenTimesToClocks("At 5.12 - 30 seconds of silence.")).toBe("At 5:12 - 30 seconds of silence.");
  expect(spokenTimesToClocks("Move the cut at 512 by 10 frames.")).toBe("Move the cut at 5:12 by 10 frames.");
  expect(spokenTimesToClocks("Zoom in at 512 by 1.5.")).toBe("Zoom in at 5:12 by 1.5.");
  expect(spokenTimesToClocks("Zoom in at 512 to 120 percent.")).toBe("Zoom in at 5:12 to 120 percent.");
  // A range after "around" is written alike and goes up, and nobody speeds a clip up 512 times.
  expect(spokenTimesToClocks("Lower the music around five twelve to 20 percent.")).toBe("Lower the music around 5:12 to 20 percent.");
  expect(spokenTimesToClocks("Zoom in around 512 to 120 percent.")).toBe("Zoom in around 5:12 to 120 percent.");
  expect(spokenTimesToClocks("Lower the music around 5.00 to 20 percent.")).toBe("Lower the music around 5:00 to 20 percent.");
  expect(spokenTimesToClocks("Shorten the pause around 2.30 to 10 frames.")).toBe("Shorten the pause around 2:30 to 10 frames.");
  expect(spokenTimesToClocks("Speed it up from 512 to 2x.")).toBe("Speed it up from 5:12 to 2x.");
  expect(spokenTimesToClocks("Zoom in from 512 to 540 to 120 percent.")).toBe("Zoom in from 5:12 to 5:40 to 120 percent.");
  expect(spokenTimesToClocks("At 230 and 3 seconds later, zoom in.")).toBe("At 2:30 and 3 seconds later, zoom in.");
  expect(spokenTimesToClocks("Cut from 512 to 10 seconds before the end.")).toBe("Cut from 5:12 to 10 seconds before the end.");
  expect(spokenTimesToClocks("Cut from five twelve to 10 frames before the end.")).toBe("Cut from 5:12 to 10 frames before the end.");
  expect(spokenTimesToClocks("Cut from 5.12 to 1.5 seconds before the end.")).toBe("Cut from 5:12 to 1.5 seconds before the end.");
  expect(spokenTimesToClocks("Cut from 512 to 10s before the end.")).toBe("Cut from 5:12 to 10s before the end.");
  expect(spokenTimesToClocks("Cut between 512 and 12 frames later.")).toBe("Cut between 5:12 and 12 frames later.");
  // Nobody counts 5.12 frames.
  expect(spokenTimesToClocks("Shorten it from 5.12 to 10 frames.")).toBe("Shorten it from 5:12 to 10 frames.");
  expect(spokenTimesToClocks("Cut from 512 to 6 minutes.")).toBe("Cut from 5:12 to 6:00.");
  expect(spokenTimesToClocks("Make the short about 130 to 2 minutes long.")).toBe("Make the short about 1:30 to 2:00 long.");
  expect(spokenTimesToClocks("At 2.30 minutes, zoom in.")).toBe("At 2:30 minutes, zoom in.");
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
