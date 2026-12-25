// Part 6 of the tests in pictureClock.test.ts, so a full run spreads that long file over several workers.
import { startInterleavedPart } from "../../../test/parts";

startInterleavedPart(5, 6);
await import("./pictureClock.test.js");
