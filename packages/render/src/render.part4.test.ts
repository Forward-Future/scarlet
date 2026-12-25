// Part 4 of the tests in render.test.ts, so a full run spreads that long file over several workers.
import { startInterleavedPart } from "../../../test/parts";

startInterleavedPart(3, 4);
await import("./render.test.js");
