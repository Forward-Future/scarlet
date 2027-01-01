// Part 10 of the tests in linkedDevices.test.ts, so a full run spreads that long file over several workers.
import { runPart, startPart } from "../../../../test/parts";

startPart(9, 12);
await import("./linkedDevices.test.js");
runPart();
