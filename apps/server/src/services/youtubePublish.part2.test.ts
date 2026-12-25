// Part 2 of the tests in youtubePublish.test.ts, so a full run spreads that long file over several workers.
import { runPart, startPart } from "../../../../test/parts";

startPart(1, 2);
await import("./youtubePublish.test.js");
runPart();
