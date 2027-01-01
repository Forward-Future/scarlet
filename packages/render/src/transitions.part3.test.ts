// Part 3 of the tests in transitions.test.ts, so a full run spreads that long file over several workers.
import { startInterleavedPart } from "../../../test/parts";

startInterleavedPart(2, 4);
await import("./transitions.test.js");
