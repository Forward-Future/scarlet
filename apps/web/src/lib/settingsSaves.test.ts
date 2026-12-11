// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { api, clientForDevice } from "./client";
import { buildDb } from "./mock/fixtures";
import { flushSaves } from "./pendingSaves";
import { lastSettings, readSettings, saveSettings } from "./settingsSaves";

afterEach(() => vi.restoreAllMocks());

it("waits for the most recent choice on a quick return to Settings, even after an earlier save failed", async () => {
  const settings = buildDb().settings;
  let fail!: () => void;
  let finish!: () => void;
  const write = vi.spyOn(api, "updateSettings")
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("Offline")); }))
    .mockImplementationOnce(change => new Promise(resolve => {
      finish = () => { Object.assign(settings, change); resolve({ settings }); };
    }));
  const read = vi.spyOn(api, "settings").mockImplementation(async () => ({ settings }));
  const first = saveSettings({ checkIn: "more" });
  const second = saveSettings({ checkIn: "less" });
  const returning = readSettings(api);
  expect(write).toHaveBeenCalledTimes(1);
  expect(read).not.toHaveBeenCalled();
  fail();
  await expect(first).rejects.toThrow("Offline");
  expect(write).toHaveBeenCalledTimes(2);
  expect(read).not.toHaveBeenCalled();
  expect(flushSaves(true)).toBe("saving");
  finish();
  await second;
  expect((await returning).settings.checkIn).toBe("less");
  expect(flushSaves(false)).toBe("ready");
});

it("keeps pending preferences on the computer that received them", async () => {
  const settings = buildDb().settings;
  const remote = clientForDevice("some-other-computer");
  let finish!: () => void;
  vi.spyOn(api, "updateSettings").mockImplementation(() => new Promise(resolve => { finish = () => resolve({ settings }); }));
  const read = vi.spyOn(remote, "settings").mockResolvedValue({ settings });
  const pending = saveSettings({ learningChecks: false });
  const other = readSettings(remote);
  expect(read).toHaveBeenCalledTimes(1);
  finish();
  await Promise.all([pending, other]);
});

it("keeps a read-modify-write on the project computer and waits for both parts before quitting", async () => {
  const settings = buildDb().settings;
  const remote = clientForDevice("project-computer");
  let finish!: () => void;
  vi.spyOn(remote, "settings").mockImplementation(() => new Promise(resolve => { finish = () => resolve({ settings }); }));
  const write = vi.spyOn(remote, "updateSettings").mockResolvedValue({ settings });
  const pending = saveSettings(current => ({ transcription: { ...current.transcription, provider: "whispercpp" } }), remote);
  expect(flushSaves(true)).toBe("saving");
  expect(write).not.toHaveBeenCalled();
  finish();
  await pending;
  expect(write).toHaveBeenCalledWith({ transcription: { ...settings.transcription, provider: "whispercpp" } });
  expect(flushSaves(false)).toBe("ready");
});

it("does not let a slow refresh overwrite settings saved while it was in flight", async () => {
  const settings = buildDb().settings;
  const updated = { ...settings, checkIn: "less" as const };
  let finish!: () => void;
  vi.spyOn(api, "settings")
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ settings }); }))
    .mockResolvedValue({ settings: updated });
  vi.spyOn(api, "updateSettings").mockResolvedValue({ settings: updated });
  const refresh = readSettings();
  await saveSettings({ checkIn: "less" });
  finish();
  expect((await refresh).settings.checkIn).toBe("less");
});

it("seeds section changes only from the same computer’s confirmed preferences", async () => {
  const own = clientForDevice("settings-snapshot");
  const other = clientForDevice("other-settings-snapshot");
  const settings = buildDb().settings;
  vi.spyOn(own, "settings").mockResolvedValue({ settings });
  await readSettings(own);
  expect(lastSettings(own)?.settings).toBe(settings);
  expect(lastSettings(other)).toBeUndefined();
  const next = { ...settings, checkIn: "more" as const };
  vi.spyOn(own, "updateSettings").mockResolvedValue({ settings: next });
  const saving = saveSettings({ checkIn: "more" }, own);
  expect(lastSettings(own)).toBeUndefined();
  await saving;
  expect(lastSettings(own)?.settings).toBe(next);
});
