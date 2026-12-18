import { describe, expect, it } from "vitest";
import { renderLog } from "@scarlet/render";
import { frameDecoder, framePriority, machineBusy, pictureDecoder, PictureLane, pictureLane, readingDecoder } from "./pictureWork.js";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe("picture lane", () => {
  it("runs a few decodes at a time, the editor's ahead of the agent's", async () => {
    const lane = new PictureLane(2);
    const started: string[] = [];
    const add = (name: string, priority = false) => {
      const g = gate();
      const done = lane.run(async () => { started.push(name); await g.opened; }, { priority });
      return { release: g.open, done };
    };
    const [a, b, c, d] = [add("agent 1"), add("agent 2"), add("agent 3"), add("agent 4")];
    const monitor = add("monitor", true);
    const scrub = add("scrub", true);
    await tick();
    // The editor's first frame has a slot kept for it; its second waits ahead of the agent's.
    expect(started).toEqual(["agent 1", "agent 2", "monitor"]);
    expect(lane.queued).toBe(3);
    a.release(); await a.done; await tick();
    expect(started).toEqual(["agent 1", "agent 2", "monitor", "scrub"]);
    // The kept slot is the editor's alone: the agent's third waits for one of its own two.
    monitor.release(); await monitor.done; await tick();
    expect(started).toEqual(["agent 1", "agent 2", "monitor", "scrub"]);
    scrub.release(); await scrub.done; await tick();
    expect(started).toEqual(["agent 1", "agent 2", "monitor", "scrub", "agent 3"]);
    for (const job of [b, c, d]) { job.release(); await job.done; await tick(); }
    expect(started).toEqual(["agent 1", "agent 2", "monitor", "scrub", "agent 3", "agent 4"]);
    expect(lane.queued).toBe(0);
  });

  it("limits simultaneous 4K composites across batches without blocking lighter pictures or the editor", async () => {
    const lane = new PictureLane(4);
    const composite = { width: 3840, height: 2160 };
    const first = gate(), rest = gate();
    const started: number[] = [];
    const decode = async (id: number) => { started.push(id); await (id === 0 ? first : rest).opened; };
    const batch = [0, 1, 2, 3].map(i => lane.run(() => decode(i), { composite }));
    const other = lane.run(() => decode(4), { composite: { width: 1920, height: 1080 } });
    const camera = lane.run(() => decode(5));
    const scrub = lane.run(() => decode(6), { priority: true });
    await tick();
    expect(started).toEqual([0, 1, 4, 5, 6]);
    first.open();
    await batch[0];
    await tick();
    expect(started).toEqual([0, 1, 4, 5, 6]);
    rest.open();
    await Promise.all([...batch, other, camera, scrub]);
    expect(started).toEqual([0, 1, 4, 5, 6, 2, 3]);
    expect(lane.queued).toBe(0);
  });

  it("puts the timeline's stills ahead of the agent's, behind the editor's, without the editor's kept slot", async () => {
    const lane = new PictureLane(1);
    const started: string[] = [];
    const add = (name: string, priority: boolean | "timeline" = false) => {
      const g = gate();
      const done = lane.run(async () => { started.push(name); await g.opened; }, { priority });
      return { release: g.open, done };
    };
    const jobs = [add("agent 1"), add("agent 2"), add("still 1", "timeline"), add("still 2", "timeline"), add("scrub", true)];
    await tick();
    // The scrub takes the kept slot at once; the timeline's stills don't, but wait ahead of the agent's second.
    expect(started).toEqual(["agent 1", "scrub"]);
    const [agent1, agent2, still1, still2, scrub] = jobs;
    for (const job of [agent1!, scrub!, still1!, still2!, agent2!]) { job.release(); await job.done; await tick(); }
    expect(started).toEqual(["agent 1", "scrub", "still 1", "still 2", "agent 2"]);
    expect(framePriority("timeline")).toBe("timeline");
    expect(framePriority("interactive")).toBe(true);
    expect(framePriority(undefined)).toBe(false);
  });

  it("reads what nobody asked for behind everything that was", async () => {
    const lane = new PictureLane(1);
    const started: string[] = [];
    const add = (name: string, priority: boolean | "timeline" | "background" = false) => {
      const g = gate();
      const done = lane.run(async () => { started.push(name); await g.opened; }, { priority });
      return { release: g.open, done };
    };
    const jobs = [add("rest 1", "background"), add("rest 2", "background"), add("agent 1"), add("still", "timeline"), add("agent 2")];
    await tick();
    // The window being read keeps its turn: the next one waits for the agent's frames and the timeline's still.
    expect(started).toEqual(["rest 1"]);
    const [rest1, rest2, agent1, still, agent2] = jobs;
    for (const job of [rest1!, still!, agent1!, agent2!, rest2!]) { job.release(); await job.done; await tick(); }
    expect(started).toEqual(["rest 1", "still", "agent 1", "agent 2", "rest 2"]);
  });

  it("moves a waiting reading up once a request asks for it", async () => {
    const lane = new PictureLane(1);
    const started: string[] = [];
    let asked = false;
    const add = (name: string, priority: NonNullable<Parameters<PictureLane["run"]>[1]>["priority"] = false) => {
      const g = gate();
      const done = lane.run(async () => { started.push(name); await g.opened; }, { priority });
      return { release: g.open, done };
    };
    const jobs = [add("agent 1"), add("ahead", () => "background"), add("joined", () => asked ? false : "background"), add("agent 2")];
    await tick();
    asked = true;
    lane.recheck();
    jobs.push(add("agent 3"));
    const [agent1, ahead, joined, agent2, agent3] = jobs;
    // Asked for after the second frame and before the third, it is read between them.
    for (const job of [agent1!, agent2!, joined!, agent3!, ahead!]) { job.release(); await job.done; await tick(); }
    expect(started).toEqual(["agent 1", "agent 2", "joined", "agent 3", "ahead"]);
  });

  it("reads what nobody asked for one at a time while the computer has no room, and everything else as before", async () => {
    let crowded = true;
    const lane = new PictureLane(3, 1, undefined, undefined, undefined, () => crowded);
    const started: string[] = [];
    const add = (name: string, priority?: "background") => {
      const g = gate();
      const done = lane.run(async () => { started.push(name); await g.opened; }, { priority });
      return { release: g.open, done };
    };
    const jobs = [add("whole 1", "background"), add("whole 2", "background"), add("agent"), add("whole 3", "background")];
    await tick();
    expect(started).toEqual(["whole 1", "agent"]);
    jobs[0]!.release(); await jobs[0]!.done; await tick();
    expect(started).toEqual(["whole 1", "agent"]);
    // Alone, it still gets done.
    jobs[2]!.release(); await jobs[2]!.done; await tick();
    expect(started).toEqual(["whole 1", "agent", "whole 2"]);
    crowded = false;
    jobs[1]!.release(); await jobs[1]!.done; await tick();
    expect(started).toEqual(["whole 1", "agent", "whole 2", "whole 3"]);
    jobs[3]!.release(); await jobs[3]!.done;
  });

  it("starts one more window of a reading only while a slot stays free after it, and not while the editor looks", async () => {
    let now = 0, behind = true;
    const lane = new PictureLane(3, 1, () => now);
    const started: string[] = [];
    const add = (name: string, options: Parameters<PictureLane["run"]>[1] = {}) => {
      const g = gate();
      const done = lane.run(async () => { started.push(name); await g.opened; }, options);
      return { release: g.open, done };
    };
    const spare = { spare: () => behind };
    const first = add("window 1"), second = add("window 2", spare), third = add("window 3", spare);
    await tick();
    // The third would take the last slot: a request of any kind still finds it free.
    expect(started).toEqual(["window 1", "window 2"]);
    const frame = add("agent's frame");
    await tick();
    expect(started).toEqual(["window 1", "window 2", "agent's frame"]);
    frame.release(); await frame.done;
    // Once the windows before it have their frames, it is a request like any other.
    behind = false;
    lane.recheck();
    await tick();
    expect(started).toEqual(["window 1", "window 2", "agent's frame", "window 3"]);
    for (const job of [first, second, third]) { job.release(); await job.done; }
    behind = true;
    const scrub = add("scrub", { priority: true });
    scrub.release(); await scrub.done;
    const fourth = add("window 4", spare);
    await tick();
    expect(started).not.toContain("window 4");
    now += 60_000;
    lane.recheck();
    await tick();
    expect(started.at(-1)).toBe("window 4");
    fourth.release(); await fourth.done;
  });

  it("calls a machine busy once it has twice as much work as cores", () => {
    expect(machineBusy(0, 18)).toBe(false);
    expect(machineBusy(30, 18)).toBe(false);
    expect(machineBusy(100, 18)).toBe(true);
  });

  it("drops a cancelled request and frees its slot after a failure", async () => {
    const lane = new PictureLane(1);
    const g = gate();
    const running = lane.run(() => g.opened);
    const abort = new AbortController();
    const cancelled = lane.run(async () => "never", { signal: abort.signal });
    abort.abort(new Error("left the page"));
    await expect(cancelled).rejects.toThrow("left the page");
    expect(lane.queued).toBe(0);
    g.open(); await running;
    await expect(lane.run(async () => { throw new Error("decode failed"); })).rejects.toThrow("decode failed");
    await expect(lane.run(async () => "after")).resolves.toBe("after");
  });

  it("keeps a decoder fault that races a memory pause instead of replaying failed work", async () => {
    const lane = new PictureLane(1);
    let attempts = 0;
    const failed = lane.run(async () => {
      if (++attempts > 1) return;
      lane.memoryChanged({ concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true });
      throw new Error("no decoder");
    });
    lane.memoryChanged({ concurrency: 1, burst: 0, lowMemory: false });
    await expect(failed).rejects.toThrow("no decoder");
    expect(attempts).toBe(1);
  });

  it("shares one lane per engine, with at least two slots", () => {
    expect(pictureLane({ paths: { root: "/tmp/one" } })).toBe(pictureLane({ paths: { root: "/tmp/one" } }));
    expect(pictureLane({ paths: { root: "/tmp/one" } }).slots).toBeGreaterThanOrEqual(2);
  });

  it("decodes on the GPU unless hardware decoding is off", async () => {
    expect(await pictureDecoder("none")).toBeUndefined();
    expect(await pictureDecoder("nvenc")).toBe("cuda");
    expect(await pictureDecoder("videotoolbox")).toBe("videotoolbox");
    if (process.platform === "darwin") expect(await pictureDecoder("auto")).toBe("videotoolbox");
  });

  it("measures footage on a Mac's CPU while that has room, and on an NVIDIA GPU always", async () => {
    expect(await readingDecoder("none", true)).toBeUndefined();
    expect(await readingDecoder("nvenc", false)).toBe("cuda");
    expect(await readingDecoder("videotoolbox", false)).toBeUndefined();
    expect(await readingDecoder("videotoolbox", true)).toBe("videotoolbox");
  });

  it("sends the agent's frames to a Mac's media engine only while the editor looks at pictures", async () => {
    let now = 0;
    const lane = new PictureLane(2, 1, () => now);
    expect(lane.editorLooking()).toBe(false);
    expect(await frameDecoder("videotoolbox", false, lane)).toBeUndefined();
    const g = gate();
    const scrub = lane.run(() => g.opened, { priority: true });
    await tick();
    expect(lane.editorLooking()).toBe(true);
    // The agent's goes to VideoToolbox; the editor's own and the timeline's stay on the CPU, quickest for one frame.
    expect(await frameDecoder("videotoolbox", false, lane)).toBe("videotoolbox");
    expect(await frameDecoder("videotoolbox", true, lane)).toBeUndefined();
    expect(await frameDecoder("videotoolbox", "timeline", lane)).toBeUndefined();
    // Hardware decoding off, or an HDR file the CPU tone-maps, stays on the CPU.
    expect(await frameDecoder("none", false, lane)).toBeUndefined();
    expect(await frameDecoder("videotoolbox", false, lane, "pq")).toBeUndefined();
    // An NVIDIA GPU decodes every frame, as before.
    expect(await frameDecoder("nvenc", true, lane)).toBe("cuda");
    now = 10_000;
    g.open(); await scrub;
    now = 14_000;
    expect(lane.editorLooking()).toBe(true);
    now = 15_001;
    expect(lane.editorLooking()).toBe(false);
    expect(await frameDecoder("videotoolbox", false, lane)).toBeUndefined();
    // A failed or cancelled frame of the editor's still counts as looking.
    await expect(lane.run(async () => { throw new Error("decode failed"); }, { priority: true })).rejects.toThrow("decode failed");
    expect(lane.editorLooking()).toBe(true);
  });

  it("lets one of the agent's GPU decodes past the slots only while the editor looks, never into the editor's kept slot", async () => {
    let now = 0;
    const lane = new PictureLane(2, 1, () => now);
    const started: string[] = [];
    const add = (name: string, options: { priority?: boolean; gpu?: boolean } = {}) => {
      const g = gate();
      const done = lane.run(async () => { started.push(name); await g.opened; }, options);
      return { release: g.open, done };
    };
    const [agent1, agent2, agent3, cpu] = [add("agent 1", { gpu: true }), add("agent 2", { gpu: true }), add("agent 3", { gpu: true }), add("cpu")];
    await tick();
    // Nobody looking: the slots alone.
    expect(started).toEqual(["agent 1", "agent 2"]);
    const scrub = add("scrub", { priority: true });
    await tick();
    // The editor's frame takes its kept slot, and the waiting GPU decode goes past the slots; the CPU one waits.
    expect(started).toEqual(["agent 1", "agent 2", "scrub", "agent 3"]);
    const [agent4, agent5] = [add("agent 4", { gpu: true }), add("agent 5", { gpu: true })];
    await tick();
    // Only one past the slots.
    expect(started).toEqual(["agent 1", "agent 2", "scrub", "agent 3"]);
    // A second frame of the editor's still goes first when a slot frees.
    const scrub2 = add("scrub 2", { priority: true });
    agent1!.release(); await agent1!.done; await tick();
    expect(started.at(-1)).toBe("scrub 2");
    now = 1_000;
    scrub.release(); await scrub.done;
    scrub2.release(); await scrub2.done; await tick();
    expect(started.at(-1)).toBe("cpu");
    now = 7_000;
    // Looked away: the rest wait for slots of their own.
    agent3!.release(); await agent3!.done; await tick();
    expect(started).not.toContain("agent 4");
    agent2!.release(); await agent2!.done; await tick();
    cpu!.release(); await cpu!.done; await tick();
    expect(started.slice(-2)).toEqual(["agent 4", "agent 5"]);
    for (const job of [agent4!, agent5!]) { job.release(); await job.done; }
    expect(lane.queued).toBe(0);
  });

  it("says of a slow picture how long it waited for a turn and how long it decoded", async () => {
    let now = 0;
    const lines: string[] = [];
    renderLog.log = line => { if (line.includes("picture_slow")) lines.push(line); };
    try {
      const lane = new PictureLane(1, 0, () => now);
      const first = gate(), second = gate();
      const agent = lane.run(() => first.opened);
      const editor = lane.run(() => second.opened, { priority: "timeline" });
      await tick();
      now = 9_000; first.open(); await agent;
      // The first took 9 s in all: not slow. The timeline's waited those 9 s, then decoded for 3.
      now = 12_000; second.open(); await editor;
      expect(lines).toEqual(["[media] picture_slow who=timeline waited_ms=9000 ran_ms=3000 waiting=0 running=0 (9s in line, 3s decoding)"]);
    } finally { renderLog.log = undefined; }
  });
});
