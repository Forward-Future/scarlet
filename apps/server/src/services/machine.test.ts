import { expect, it, vi } from "vitest";
import { cpuBusy, graphicsChips, graphicsLoad, loadText, logMachine, machineLine } from "./machine.js";

it("says what computer the engine runs on in fields the log export lets through", () => {
  expect(machineLine()).toMatch(/^os=[a-z0-9]+ os_release=[A-Za-z0-9._+-]+ arch=[a-z0-9_]+ cpu_model="[A-Za-z0-9 ()@.,+\/_#:-]+" cores=\d+ memory_gb=\d+\.\d$/);
});

it("reads how busy the cores were between two readings", () => {
  expect(cpuBusy({ busy: 100, total: 1000 }, { busy: 197, total: 1100 })).toBe(97);
  expect(cpuBusy({ busy: 100, total: 1000 }, { busy: 100, total: 1100 })).toBe(0);
  // No time between the readings says nothing.
  expect(cpuBusy({ busy: 100, total: 1000 }, { busy: 100, total: 1000 })).toBeUndefined();
  expect(loadText(97, 1.2 * 1024 ** 3)).toBe("cpu_busy=97 free_gb=1.2");
  expect(loadText(undefined, 8 * 1024 ** 3)).toBe("free_gb=8.0");
});

it("names the graphics chips as each system lists them, and none where it can't", async () => {
  const windows = vi.fn(async () => "NVIDIA GeForce RTX 4070|32.0.15.6094\r\nIntel(R) UHD Graphics 770|31.0.101.5186\r\n");
  expect(await graphicsChips(windows, "win32")).toEqual([
    { name: "NVIDIA GeForce RTX 4070", driver: "32.0.15.6094" }, { name: "Intel(R) UHD Graphics 770", driver: "31.0.101.5186" }]);
  expect(windows).toHaveBeenCalledWith("powershell.exe", expect.arrayContaining(["-NoProfile"]));
  expect(await graphicsChips(async () => JSON.stringify({ SPDisplaysDataType: [{ sppci_model: "Apple M5 Max" }] }), "darwin")).toEqual([{ name: "Apple M5 Max" }]);
  expect(await graphicsChips(async () => "NVIDIA RTX A4000, 550.120\n", "linux")).toEqual([{ name: "NVIDIA RTX A4000", driver: "550.120" }]);
  expect(await graphicsChips(async () => { throw new Error("not found"); }, "linux")).toEqual([]);
});

it("reads how busy an NVIDIA chip is and how much of its memory is in use, and nothing without NVIDIA's tool", async () => {
  expect(await graphicsLoad(async () => "98, 7782, 8192\n3, 512, 24564\n")).toEqual([
    "gpu=0 busy=98 used_gb=7.6 total_gb=8.0", "gpu=1 busy=3 used_gb=0.5 total_gb=24.0"]);
  expect(await graphicsLoad(async () => "[N/A], [N/A], [N/A]\n")).toEqual([]);
  expect(await graphicsLoad(async () => { throw Object.assign(new Error("spawn nvidia-smi ENOENT"), { code: "ENOENT" }); })).toEqual([]);
});

it("logs the computer when the engine is ready, and each graphics chip once the system has named it", async () => {
  const lines: string[] = [];
  logMachine(line => lines.push(line), undefined, async () => [{ name: 'NVIDIA GeForce RTX 4070 "Ti"', driver: "32.0.15.6094" }, { name: "Intel(R) UHD Graphics 770" }]);
  await vi.waitFor(() => expect(lines).toHaveLength(3));
  expect(lines[0]).toMatch(/^\[lifecycle\] machine os=/);
  // A quote in a name would end the field early, so it is left out.
  expect(lines.slice(1)).toEqual([
    '[lifecycle] graphics_chip chip="NVIDIA GeForce RTX 4070 Ti" driver=32.0.15.6094',
    '[lifecycle] graphics_chip chip="Intel(R) UHD Graphics 770"',
  ]);
  // An engine that stopped before the system answered says no more.
  const stopped = new AbortController(), late: string[] = [];
  stopped.abort();
  logMachine(line => late.push(line), stopped.signal, async () => [{ name: "Apple M5 Max" }]);
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(late).toHaveLength(1);
});
