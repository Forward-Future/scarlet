import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { AudioLane } from "./audioWork.js";
import { EditorFirst, editorFirst } from "./editorFirst.js";

function harness() {
  let time = 0;
  const calls: Array<[number, boolean]> = [];
  const first = new EditorFirst(async (pid, background) => { calls.push([pid, background]); }, () => time);
  return { first, calls, advance: (ms: number) => { time += ms; first.check(); } };
}

it("lowers background work only while the editor plays, and puts it back a moment after they stop", () => {
  const { first, calls, advance } = harness();
  const release = first.adopt(101, () => true);
  expect(calls).toEqual([]);

  first.touch();
  expect(calls).toEqual([[101, true]]);
  advance(9_000);
  expect(calls).toHaveLength(1);
  advance(2_000);
  expect(calls).toEqual([[101, true], [101, false]]);

  release();
  first.touch();
  expect(calls).toHaveLength(2);
});

it("knows where a process can be put behind the editor's and brought back", () => {
  // Elsewhere only root can undo it, so a lowered process would stay slow for whoever waits on it next.
  expect(editorFirst.lowers).toBe(["darwin", "win32"].includes(process.platform));
});

it("keeps background work lowered for as long as the editor waits for a playback section", () => {
  const { first, calls, advance } = harness();
  first.adopt(7, () => true);
  const done = first.hold();
  advance(60_000);
  expect(calls).toEqual([[7, true]]);
  done();
  advance(11_000);
  expect(calls).toEqual([[7, true], [7, false]]);
});

it("lowers background work as soon as the editor starts waiting for a playback section, not at the next check", () => {
  const { first, calls } = harness();
  first.adopt(8, () => true);
  first.hold();
  expect(calls).toEqual([[8, true]]);
});

it("tells whether the editor waits for something now, from the moment they ask until a moment after it is made", () => {
  const { first, calls, advance } = harness();
  first.adopt(9, () => first.asking());
  first.touch();
  expect(calls).toEqual([[9, true]]);
  advance(400);
  expect(calls).toHaveLength(1);
  // They still count as playing, which holds back the rest of the background work for longer.
  advance(200);
  expect(first.editorActive()).toBe(true);
  expect(calls).toEqual([[9, true], [9, false]]);

  // What they ask for next holds it back at once, not at the next check, and for as long as it takes to make.
  const made = first.hold();
  expect(calls.slice(2)).toEqual([[9, true]]);
  advance(20_000);
  made();
  advance(400);
  expect(calls).toHaveLength(3);
  advance(200);
  expect(calls.slice(3)).toEqual([[9, false]]);
  first.touch();
  expect(calls.slice(4)).toEqual([[9, true]]);
});

it("has everything background work started yield while the editor waits on a dictation, urgent or not, and says so in the log", () => {
  const { first, calls, advance } = harness();
  const lines: string[] = [];
  first.log = line => lines.push(line);
  let urgent = false;
  first.adopt(1, () => !urgent);
  first.adopt(2, () => true);
  // A pass is waiting on the first one, and the editor is doing nothing: both run at normal priority.
  urgent = true;
  advance(2_000);
  expect(calls).toEqual([]);

  const heard = first.wait("dictation");
  expect(first.waiting()).toBe(true);
  expect(calls).toEqual([[1, true], [2, true]]);
  expect(lines).toEqual(["[media] background_yields why=dictation count=2 of=2"]);
  advance(47_000);
  expect(calls).toHaveLength(2);

  // Read: the urgent one goes back at once, the other a moment after, as when the editor stops playing.
  heard();
  heard();
  expect(first.waiting()).toBe(false);
  expect(calls).toEqual([[1, true], [2, true], [1, false]]);
  advance(11_000);
  expect(calls).toEqual([[1, true], [2, true], [1, false], [2, false]]);
  expect(lines).toEqual(["[media] background_yields why=dictation count=2 of=2", "[media] background_resumes why=dictation ms=58000"]);
});

it("holds background work from starting a process while the editor waits on a dictation, and no longer", async () => {
  vi.useFakeTimers();
  try {
    const { first } = harness();
    // Nothing waited on: it starts at once.
    await first.clear();
    const heard = first.wait("dictation"), other = first.wait("dictation");
    let started = 0;
    void first.clear().then(() => started++);
    void first.clear().then(() => started++);
    heard();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(started).toBe(0);
    other();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(2);

    // A wait that never ends holds a start for half a minute at most, and a start that is cancelled meanwhile says why.
    first.wait("dictation");
    void first.clear().then(() => started++);
    const stop = new AbortController();
    const stopped = first.clear(stop.signal);
    stop.abort(new Error("cancelled"));
    await expect(stopped).rejects.toThrow("cancelled");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(started).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(started).toBe(3);
  } finally { vi.useRealTimers(); }
});

it("says in the log when background work yields to playback and when it has the computer back", () => {
  const { first, advance } = harness();
  const lines: string[] = [];
  first.log = line => lines.push(line);
  const release = first.adopt(5, () => true);
  first.touch();
  advance(11_000);
  const done = first.hold();
  done();
  release();
  expect(lines).toEqual([
    "[media] background_yields why=playback count=1 of=1",
    "[media] background_resumes why=playback ms=11000",
    "[media] background_yields why=playback count=1 of=1",
    "[media] background_resumes why=playback ms=0",
  ]);
});

it("has background work give way while the computer has no room, but not what someone waits for", () => {
  const { first, calls } = harness();
  const lines: string[] = [];
  first.log = line => lines.push(line);
  first.adopt(1, () => true);
  first.adopt(2, () => false);
  first.giveWay(true);
  first.giveWay(true);
  expect(calls).toEqual([[1, true]]);
  // The editor isn't waiting, so new work may still start.
  expect(first.waiting()).toBe(false);
  first.giveWay(false);
  expect(calls).toEqual([[1, true], [1, false]]);
  expect(lines).toEqual(["[media] background_yields why=load count=1 of=2", "[media] background_resumes why=load ms=0"]);
});

it("runs work at normal priority once someone waits for it, whatever the editor does", () => {
  const { first, calls, advance } = harness();
  let nobodyWaits = true;
  first.adopt(5, () => nobodyWaits);
  first.adopt(6, () => false);
  first.touch();
  expect(calls).toEqual([[5, true]]);
  nobodyWaits = false;
  advance(2_000);
  expect(calls).toEqual([[5, true], [5, false]]);
});

it("adopts the processes background work starts, and only those", async () => {
  const { first } = harness();
  const started = (background: boolean) => {
    // As the engine's `run` does: the process is adopted where it starts, inside the work that started it.
    const start = () => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"]);
      first.adoptChild(child);
      return child;
    };
    return background ? first.run(() => true, start) : start();
  };
  const plain = started(false);
  const quiet = started(true);
  expect(first.snapshot().map(entry => entry.pid)).toEqual([quiet.pid]);
  await new Promise(resolve => { quiet.once("exit", resolve); quiet.kill(); });
  plain.kill();
  expect(first.snapshot()).toEqual([]);
});

it("ranks a lane's turn as background only for a recording no pass is reading, and only while nothing a pass needs waits", async () => {
  const lane = new AudioLane();
  let mark: (() => boolean) | undefined;
  let finish!: () => void;
  const running = lane.run({ mediaId: "imported", kind: "transcript" }, undefined, () => {
    mark = editorFirst.current();
    return new Promise<void>(resolve => { finish = resolve; });
  });
  await Promise.resolve();
  expect(mark?.()).toBe(true);
  const release = lane.focus("read");
  const page = lane.run({ mediaId: "read", kind: "page" }, undefined, async () => editorFirst.current());
  expect(mark?.()).toBe(false);
  finish();
  await running;
  expect(await page).toBeUndefined();
  release();
});

it("tries again to put a process back to normal priority when the first try fails", async () => {
  let time = 0;
  const calls: Array<[number, boolean]> = [];
  let failNext = false;
  const first = new EditorFirst(async (pid, background) => {
    calls.push([pid, background]);
    if (failNext) { failNext = false; throw new Error("timed out"); }
  }, () => time);
  first.adopt(9, () => true);
  first.touch();
  await Promise.resolve();
  expect(first.snapshot()).toEqual([{ pid: 9, lowered: true }]);

  failNext = true;
  time += 11_000;
  first.check();
  expect(calls).toEqual([[9, true], [9, false]]);
  await new Promise(resolve => setImmediate(resolve));
  expect(first.snapshot()).toEqual([{ pid: 9, lowered: true }]);

  first.check();
  expect(calls).toEqual([[9, true], [9, false], [9, false]]);
  await new Promise(resolve => setImmediate(resolve));
  expect(first.snapshot()).toEqual([{ pid: 9, lowered: false }]);
});
