import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import { spawnObserver } from "./exec.js";
import { shareAudio, type SharedAudio } from "./sharedAudio.js";

it("promotes an in-flight audio measurement while the player needs it, even when prefetch started it", async () => {
  const context = new AsyncLocalStorage<() => boolean>();
  const jobs = new Map<string, SharedAudio<number>>();
  const previous = spawnObserver.priority;
  const viewer = new AbortController();
  const changes: boolean[] = [];
  let finish!: (level: number) => void;
  let processPriority: (() => boolean) | undefined;
  const write = vi.fn(async () => {
    processPriority = context.getStore();
    return new Promise<number>(resolve => { finish = resolve; });
  });
  spawnObserver.priority = {
    current: () => context.getStore(),
    run: (background, task) => context.run(background, task),
    check: () => changes.push(processPriority!()),
  };
  const ahead = context.run(() => true, () => shareAudio(jobs, "gain", undefined, write));
  try {
    expect(processPriority!()).toBe(true);
    let waiting = true;
    const play = context.run(() => !waiting, () => shareAudio(jobs, "gain", viewer.signal, write));
    const left = expect(play).rejects.toThrow("moved");
    expect(processPriority!()).toBe(false);
    waiting = false;
    expect(processPriority!()).toBe(true);
    waiting = true;
    viewer.abort(new Error("moved"));
    await left;
    expect(changes).toEqual([false, true]);
    expect(processPriority!()).toBe(true);
    const foreground = shareAudio(jobs, "gain", undefined, write);
    expect(processPriority!()).toBe(false);
    finish(-18);
    expect(await Promise.all([ahead, foreground])).toEqual([-18, -18]);
    expect(write).toHaveBeenCalledOnce();
    expect(jobs.size).toBe(0);
  } finally {
    viewer.abort(new Error("moved"));
    finish(-18);
    await ahead;
    spawnObserver.priority = previous;
  }
});
