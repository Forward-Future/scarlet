import { afterEach, describe, expect, it, vi } from "vitest";
import { askThrough, CarriedWork } from "./carried-work.js";
import { createDialogueRepeatCheck, type DialogueRepeatCheckDeps } from "./dialogue-repeat-check.js";

afterEach(() => { vi.useRealTimers(); });

describe("work that outlasts its call", () => {
  /** Work that ends when told to, and how often it was begun. */
  function slow() {
    const ends: Array<(value: string) => void> = [];
    return { ends, run: () => new Promise<string>(resolve => { ends.push(resolve); }) };
  }

  it("goes to the call that comes back for it, and is read afresh once nobody did for half a minute", async () => {
    vi.useFakeTimers();
    const work = new CarriedWork<string>(), { ends, run } = slow();
    const ask = async (ms: number) => { const got = work.collect("v7", run, 1000); await vi.advanceTimersByTimeAsync(ms); return got; };
    expect(await ask(1000)).toBeUndefined();
    ends[0]!("first");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await ask(0)).toBe("first");
    // Something it lists can have been kept or heard while nobody asked (2026-12-15).
    expect(await ask(1000)).toBeUndefined();
    ends[1]!("second");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await ask(1000)).toBeUndefined();
    expect(ends).toHaveLength(3);
  });

  it("is handed to nobody once what it reads has changed, and can be waited for", async () => {
    const work = new CarriedWork<string>(), { ends, run } = slow();
    expect(await work.collect("v7", run, 0)).toBeUndefined();
    const ended = vi.fn(), waiting = work.ended("v7").then(ended);
    await work.ended("another");
    expect(ended).not.toHaveBeenCalled();
    ends[0]!("read");
    await waiting;
    work.forget();
    expect(await work.collect("v7", run, 0)).toBeUndefined();
    expect(ends).toHaveLength(2);
  });

  it("asks again when Node stopped waiting for the answer, and for nothing else", async () => {
    const stopped = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
    const ask = vi.fn().mockRejectedValueOnce(stopped()).mockRejectedValueOnce(stopped()).mockResolvedValue("read");
    expect(await askThrough(ask)).toBe("read");
    expect(ask).toHaveBeenCalledTimes(3);
    const never = vi.fn().mockImplementation(() => Promise.reject(stopped()));
    await expect(askThrough(never)).rejects.toThrow("fetch failed");
    expect(never).toHaveBeenCalledTimes(4);
    const refused = vi.fn().mockRejectedValue(new Error("This edit is no longer running."));
    await expect(askThrough(refused)).rejects.toThrow("no longer running");
    expect(refused).toHaveBeenCalledTimes(1);
  });

  /** A closing check whose every call runs out of time at once, and the readings it began, ended by hand. */
  function closingCheck() {
    const audits: Array<() => void> = [], unread = () => Promise.reject(new Error("not read"));
    return { audits, checks: createDialogueRepeatCheck({
      projectId: "p", taskId: "t", waitLeft: () => 0, getPerception: () => ({}), proposePipeline: { explained: (o: object) => o },
      client: { checkDialogueRepeats: (_p: string, _t: string, { version }: { version: string }) => new Promise(resolve => { audits.push(() => resolve({ version, heard: 0, staged: 0, remaining: 0, repeats: [] })); }) },
      session: { getHeader: async () => ({ project: { head: "v7" } }), getProject: unread, peekTimeline: unread, readPrepared: unread },
      errors: { without: (_what: string, instead: unknown) => () => instead },
    } as unknown as DialogueRepeatCheckDeps) };
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));

  it("comes back to a check that kept something and outlasted its call, asked again as it says", async () => {
    const { checks, audits } = closingCheck(), keep = [{ id: "r1", reason: "Said twice on purpose" }];
    expect(await checks.askRepeats("v7", keep)).toMatchObject({ status: "reading" });
    await settle();
    // Each ask threw the reading before it away and began another, so one longer than a call never came to an end.
    expect(await checks.askRepeats("v7", keep)).toMatchObject({ status: "reading" });
    await settle();
    expect(audits).toHaveLength(1);
    audits[0]!();
    await settle();
    expect(await checks.askRepeats("v7", keep)).toMatchObject({ version: "v7", repeats: [] });
    expect(audits).toHaveLength(1);
  });

  it("goes on from the check a save left running, not beside it", async () => {
    const { checks, audits } = closingCheck();
    expect(await checks.recheckRepeats("v7")).toMatchObject({ status: "reading", next: expect.stringContaining("dialogue_check_repeats") });
    await vi.waitFor(() => expect(audits).toHaveLength(1));
    expect(await checks.askRepeats("v7")).toMatchObject({ status: "reading" });
    await settle();
    expect(audits).toHaveLength(1);
    audits[0]!();
    await vi.waitFor(() => expect(audits).toHaveLength(2));
  });
});
