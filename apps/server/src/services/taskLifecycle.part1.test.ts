// Part 1 of the tests in taskLifecycle.test.ts, so a full run spreads that long file over several workers.
import { runPart, startPart } from "../../../../test/parts";

startPart(0, 2);
await import("./taskLifecycle.test.js");
runPart();
