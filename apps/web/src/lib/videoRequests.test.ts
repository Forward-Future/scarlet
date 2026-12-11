import { expect, it } from "vitest";
import { refreshVideoRequests, withVideoRequest } from "./videoRequests";

function job(kind: "warmup" | "stream", urgent = false) {
  const controller = new AbortController();
  const reads: { signal: AbortSignal; finish: (value: number) => void }[] = [];
  const result = withVideoRequest(kind, controller.signal, () => urgent,
    signal => new Promise<number>(finish => reads.push({ signal, finish })));
  return { reads, result, controller, setUrgent(value: boolean) { urgent = value; refreshVideoRequests(); } };
}

it("shares three video slots, reserves one for warmups and admits a playhead immediately", async () => {
  const first = job("stream"), second = job("stream"), third = job("stream");
  const before = job("warmup"), after = job("warmup");
  expect(first.reads).toHaveLength(1);
  expect(second.reads).toHaveLength(1);
  expect(third.reads).toHaveLength(0);
  expect(before.reads).toHaveLength(1);
  expect(after.reads).toHaveLength(0);
  third.setUrgent(true);
  expect(third.reads).toHaveLength(1);
  before.setUrgent(true);
  after.setUrgent(true);
  expect(after.reads).toHaveLength(1);
  expect(second.reads[0]!.signal.aborted).toBe(true);
  // A parked job can still receive a late response. Only its replacement
  // may settle the caller, even if the encoder ignored cancellation.
  second.reads[0]!.finish(-1);
  second.setUrgent(true);
  expect(second.reads).toHaveLength(2);
  first.reads[0]!.finish(1);
  second.reads[1]!.finish(2);
  third.reads[0]!.finish(3);
  before.reads[0]!.finish(4);
  after.reads[0]!.finish(5);
  await expect(Promise.all([first.result, second.result, third.result, before.result, after.result]))
    .resolves.toEqual([1, 2, 3, 4, 5]);
});

it("releases both cancelled and demoted playheads without losing queued requests", async () => {
  const first = job("stream"), second = job("stream"), play = job("stream", true), queued = job("stream");
  play.setUrgent(false);
  expect(play.reads[0]!.signal.aborted).toBe(true);
  expect(queued.reads).toHaveLength(0);
  queued.controller.abort();
  await expect(queued.result).rejects.toMatchObject({ name: "AbortError" });
  first.controller.abort();
  await expect(first.result).rejects.toMatchObject({ name: "AbortError" });
  expect(play.reads).toHaveLength(2);
  play.reads[1]!.finish(7);
  second.reads[0]!.finish(8);
  await expect(Promise.all([play.result, second.result])).resolves.toEqual([7, 8]);
  expect(queued.reads).toHaveLength(0);
});
