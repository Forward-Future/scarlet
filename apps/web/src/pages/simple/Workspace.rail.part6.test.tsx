// @vitest-environment happy-dom
// Part 6 of the tests in Workspace.rail.test.tsx, so a full run spreads that long file over several workers.
import { startInterleavedPart } from "../../../../../test/parts";

startInterleavedPart(5, 6);
await import("./Workspace.rail.test");
