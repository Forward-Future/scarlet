// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startAppLog, stopAppLog } from "./appLog";
import { desktop } from "./desktop";

const eventListen = vi.hoisted(() => vi.fn());
const dragDrop = vi.hoisted(() => vi.fn());
const command = vi.hoisted(() => vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>());
vi.mock("@tauri-apps/api/core", () => ({ invoke: command }));
vi.mock("@tauri-apps/api/event", () => ({ listen: eventListen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: dragDrop }) }));

let lines: string[];
beforeEach(() => {
  vi.useFakeTimers();
  lines = [];
  command.mockReset();
  command.mockResolvedValue("answer");
  eventListen.mockReset();
  dragDrop.mockReset();
  startAppLog(batch => { for (const line of batch) lines.push(line.replace(/^(\[\w+\]) \S+ \S+ /, "$1 ")); });
});
afterEach(() => {
  stopAppLog();
  vi.useRealTimers();
});

it("leaves an empty argument in the failure's line, since it can't hide anything", async () => {
  command.mockRejectedValue("nothing to open at ");
  await desktop.openPath("").catch(() => {});
  expect(lines).toEqual(['[error] desktop cmd=open_path error="nothing to open at "']);
});
