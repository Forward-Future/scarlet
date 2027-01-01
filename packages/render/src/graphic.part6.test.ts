// Part 6 of the tests in graphic.test.ts, so a full run spreads that long file over several workers.
import { startInterleavedPart } from "../../../test/parts";

startInterleavedPart(5, 8);
await import("./graphic.test.js");
