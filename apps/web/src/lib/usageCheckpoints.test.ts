// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import * as client from "./client";
import { recordCheckpoint } from "./usageCheckpoints";

afterEach(() => { vi.restoreAllMocks(); });

it("sends only to the editor's local engine even when the active project is on a linked computer", async () => {
  const remote = vi.spyOn(client.api, "recordCheckpoint").mockResolvedValue();
  const local = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(client, "localApi").mockReturnValue(Object.assign(Object.create(client.api), { recordCheckpoint: local }));
  await recordCheckpoint({ event: "export.opened" });
  expect(local).toHaveBeenCalledExactlyOnceWith({ event: "export.opened" });
  expect(remote).not.toHaveBeenCalled();
});

it("lets the action proceed if startup is incomplete or the engine rejects the request", async () => {
  vi.spyOn(client, "localApi").mockImplementationOnce(() => { throw new Error("Starting"); });
  vi.spyOn(client.api, "recordCheckpoint").mockRejectedValue(new Error("Offline"));
  await expect(recordCheckpoint({ event: "export.opened" })).resolves.toBeUndefined();
  await expect(recordCheckpoint({ event: "edit.previewed" })).resolves.toBeUndefined();
});
