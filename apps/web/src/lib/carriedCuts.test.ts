import { expect, it } from "vitest";
import type { Change, Timeline } from "@scarlet/timeline";
import { carriedCall, carryingVersions } from "./carriedCuts";

/** Pieces of one recording, end to end, as [from, to] in the recording. */
const timeline = (version: string, ...pieces: [number, number][]) => {
  let at = 0;
  const clips = pieces.map(([sourceIn, sourceOut], i) => {
    const clip = { id: `clp_${i}_${sourceIn}`, kind: "media" as const, mediaId: "med_a", timelineIn: at, sourceIn, sourceOut, speed: 1, opacity: 1, volume: 1, enabled: true, effects: [] };
    at += sourceOut - sourceIn;
    return clip;
  });
  return { version, tracks: [{ id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips }] } as unknown as Timeline;
};

const edit = (from: string, to: string, more: Partial<Change> = {}) =>
  ({ id: `chg_${to}`, state: "approved", fromVersion: from, toVersion: to, description: "", reason: "", ranges: [], ...more }) as unknown as Change;
const proposal = (id: string, from: string, ...cuts: [number, number][]) =>
  edit(from, id, { id, state: "ready", intent: "suggestion", cutReasons: cuts.map(([start, end]) => ({ start, end, reason: "" })) } as Partial<Change>);

const asked = (versions: Map<string, Timeline>) => {
  const read: string[] = [];
  return { read, footage: { fps: 30, at: (version: string) => { read.push(version); return versions.get(version); } } };
};

it("crosses a run of edits by the timelines at its two ends", () => {
  // Ten edits, each taking half a second off the start, with nothing known of the versions between.
  const edits = Array.from({ length: 10 }, (_, i) => edit(`v${i}`, `v${i + 1}`));
  const earlier = proposal("earlier", "v0", [20, 22], [40, 41]), pass = proposal("pass", "v10", [15, 17], [35, 36]);
  const changes = [earlier, ...edits, pass];
  expect(carryingVersions(pass, [earlier, pass], changes)).toEqual(["v0", "v10"]);
  const { read, footage } = asked(new Map([["v0", timeline("v0", [0, 60])], ["v10", timeline("v10", [5, 60])]]));
  expect(carriedCall(pass, { changeId: "earlier", index: 1, cut: { start: 40, end: 41 } }, changes, [], footage)).toEqual({ index: 1, cut: { start: 35, end: 36 } });
  expect(new Set(read)).toEqual(new Set(["v0", "v10"]));
});

it("takes a part's confident cuts by their length, and the edits on each side of them as a run", () => {
  const changes = [
    proposal("earlier", "v0", [20, 22]),
    edit("v0", "v1"), edit("v1", "v2"),
    // The part cut 4 s from before the call.
    edit("v2", "v3", { cutReasons: [{ start: 1, end: 5, reason: "" }] } as Partial<Change>),
    edit("v3", "v4"), edit("v4", "v5"),
    proposal("pass", "v5", [13, 15]),
  ];
  const [earlier, pass] = [changes[0]!, changes.at(-1)!];
  expect(carryingVersions(pass, [earlier], changes)).toEqual(["v0", "v2", "v3", "v5"]);
  const { footage } = asked(new Map([
    ["v0", timeline("v0", [0, 60])], ["v2", timeline("v2", [2, 60])],
    ["v3", timeline("v3", [2, 3], [7, 60])], ["v5", timeline("v5", [3, 3.5], [7.5, 60])],
  ]));
  // 20 less the 2 s the first run took from the start, the part's 4 s and the second run's 1 s.
  expect(carriedCall(pass, { changeId: "earlier", index: 0, cut: { start: 20, end: 22 } }, changes, [], footage)).toEqual({ index: 0, cut: { start: 13, end: 15 } });
});

it("doesn't carry a cut whose own footage the edits changed, or across a way that isn't there", () => {
  const changes = [proposal("earlier", "v0", [20, 22]), edit("v0", "v1"), edit("v1", "v2"), proposal("pass", "v2", [20, 21])];
  const [earlier, pass] = [changes[0]!, changes.at(-1)!];
  const { footage } = asked(new Map([["v0", timeline("v0", [0, 60])], ["v2", timeline("v2", [0, 20.5], [21.5, 60])]]));
  expect(carriedCall(pass, { changeId: "earlier", index: 0, cut: { start: 20, end: 22 } }, changes, [], footage)).toBeUndefined();
  const broken = changes.filter(change => change.toVersion !== "v1");
  expect(carryingVersions(pass, [earlier], broken)).toEqual([]);
  expect(carriedCall(pass, { changeId: "earlier", index: 0, cut: { start: 20, end: 22 } }, broken, [], footage)).toBeUndefined();
});
