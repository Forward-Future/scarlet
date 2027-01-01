// Part 3 of the tests in renderQueue.test.ts, so a full run spreads that long file over several workers.
import { runPart, startPart } from "../../../../test/parts";

startPart(2, 6);
await import("./renderQueue.test.js");
runPart();
