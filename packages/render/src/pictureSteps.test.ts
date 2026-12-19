import { expect, it } from "vitest";
import { followSteps } from "./pictureSteps.js";

/** Ten pictures, a tenth of a second each. What the steps make of real recordings is in nativePlan.test.ts, next to FFmpeg's own pictures. */
const times = { scale: 600, ticks: Float64Array.from({ length: 11 }, (_, n) => n * 60) };
const follow = (steps: string[], { args = [] as string[], forgets = false, count = 32 } = {}) =>
  followSteps(times, "10/1", { args, steps, forgets }, 30, count)?.map(shown => shown ? Math.round(shown.time * 10) : undefined);
/** Pictures that are each up for `length` frames, then nothing. */
const held = (from: number, to: number, length = 3) => Array.from({ length: 32 }, (_, i) => from + Math.floor(i / length) <= to ? from + Math.floor(i / length) : undefined);

it("gives each picture until the next has come, from where the file is read", () => {
  expect(follow(["fps=30:eof_action=pass"])).toEqual(held(0, 9));
  expect(follow(["fps=30:eof_action=pass"], { args: ["-ss", "0.4", "-t", "0.3"] })).toEqual(held(4, 6));
  expect(follow(["trim=end=0.5", "setpts='(PTS-STARTPTS)/2'", "fps=30:round=down:eof_action=pass"]))
    .toEqual([0, 1, 1, 2, 3, 3, 4, 4, ...Array(24).fill(undefined)]);
});

it("puts a picture on the frame nearest to it, and keeps the last one for that frame", () => {
  // A clip further on in its section can come a hair before its frame, as its place is written in millionths of a second.
  for (const [shift, first] of [[-0.00001, 6], [0, 6], [0.00001, 6], [0.014, 6], [0.018, 7]] as const) {
    expect(follow(["settb=1/90000", "trim=end=0.2", `setpts=PTS+${0.2 + shift}/TB`], { count: 14 }), `${shift} s later`)
      .toEqual([...Array(first), 0, 0, 0, 1, ...Array(10 - first)]);
  }
});

it("loses the last picture behind a step that forgets when it ends, unless there is another of it", () => {
  const rounded = ["format=yuva420p,split[a][b];[a][b]alphamerge", "fps=30:eof_action=pass"];
  expect(follow(rounded)).toEqual(held(0, 9));
  expect(follow(rounded, { forgets: true })).toEqual(held(0, 8));
  expect(follow(["tpad=stop_mode=clone:stop=1", ...rounded], { forgets: true })).toEqual(held(0, 9));
});

it("says how much of a picture its fades leave, and how many were drawn before it", () => {
  const shown = followSteps(times, "10/1", { args: [], steps: ["trim=end=0.4", "fade=t=in:st=0:d=0.2:alpha=1", "fade=t=out:st=0.2:d=0.4:alpha=1", "perspective=eval=frame"], forgets: false }, 10, 4)!;
  expect(shown.map(picture => [picture!.n, picture!.left])).toEqual([[0, 0], [1, .5], [2, 1], [3, .75]]);
});

it("leaves it to FFmpeg when a step isn't one it knows", () => {
  for (const step of ["select='lt(n,3)'", "split[a][b];[a]reverse[c];[b][c]overlay", "setpts='PTS+random(0)'", "setpts='PTS+'", "minterpolate=fps=60",
    // FFmpeg takes a fade of no ticks for one of 25 pictures.
    "fade=t=out:st=0.2:d=0.0005:alpha=1"]) expect(follow([step]), step).toBeUndefined();
});
