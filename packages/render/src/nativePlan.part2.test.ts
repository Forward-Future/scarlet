// Part 2 of the tests in nativePlan.test.ts, so a full run spreads that long file over several workers.
import { startInterleavedPart } from "../../../test/parts";

startInterleavedPart(1, 4);
await import("./nativePlan.test.js");
