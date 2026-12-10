// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectors, type ConnectorStatus } from "../../lib/connectors";
import { desktop } from "../../lib/desktop";
import { DriveConnection } from "./DriveConnection";

const drive = vi.hoisted(() => ({
  status: vi.fn(), connect: vi.fn(), cancel: vi.fn(), disconnect: vi.fn(), allowLinked: vi.fn(),
}));
vi.mock("../../lib/connectors", () => ({ connectors: vi.fn(() => drive) }));

const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?state=example";
const signedOut: ConnectorStatus = { configured: true, connected: false, connecting: false, allowLinked: false };
const connected = { ...signedOut, connected: true, account: "editor@example.org" };
let status: ConnectorStatus;
let el: HTMLDivElement;
let root: Root;
const mount = (onConnected?: () => void) => act(async () => root.render(<DriveConnection onConnected={onConnected} />));
const button = (text: string, scope: ParentNode = el) => [...scope.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const click = (text: string, scope?: ParentNode) => act(async () => button(text, scope)!.click());
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sharing = () => el.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Allow imports from linked computers"]');

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(desktop, "openUrl").mockResolvedValue(undefined);
  status = signedOut;
  drive.status.mockImplementation(async () => status);
  drive.connect.mockImplementation(async () => {
    status = { ...signedOut, connecting: true };
    return { authUrl };
  });
  drive.cancel.mockImplementation(async () => status = signedOut);
  drive.disconnect.mockImplementation(async () => status = signedOut);
  drive.allowLinked.mockImplementation(async (allowLinked: boolean) => status = { ...status, allowLinked });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("opens Google in the external browser, waits for sign-in and returns the picker to the local account", async () => {
  const ready = vi.fn();
  await mount(ready);
  expect(el.textContent).toContain("read-only access");
  await click("Connect Google Drive");
  expect(drive.connect).toHaveBeenCalledOnce();
  expect(desktop.openUrl).toHaveBeenCalledWith(authUrl);
  expect(el.textContent).toContain("Finish signing in with Google");
  expect(ready).not.toHaveBeenCalled();
  status = connected;
  await advance(1200);
  expect(ready).toHaveBeenCalledOnce();
  expect(el.textContent).toContain(connected.account);
  expect(sharing()).toBeNull();
  expect(vi.mocked(connectors).mock.calls.every(([device]) => device == null)).toBe(true);
  const reads = drive.status.mock.calls.length;
  await advance(5000);
  expect(drive.status).toHaveBeenCalledTimes(reads);
});

it("lets the editor cancel while waiting and ignores a late status response", async () => {
  const ready = vi.fn();
  await mount(ready);
  await click("Connect Google Drive");
  let resolve!: (value: ConnectorStatus) => void;
  drive.status.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await advance(1200);
  await click("Cancel");
  expect(drive.cancel).toHaveBeenCalledOnce();
  await act(async () => resolve(connected));
  expect(button("Connect Google Drive")).toBeDefined();
  expect(ready).not.toHaveBeenCalled();
  expect(sharing()).toBeNull();
});

it("keeps browser failures visible after cancelling the pending sign-in and lets the editor retry", async () => {
  vi.mocked(desktop.openUrl).mockRejectedValueOnce(new Error("Browser unavailable"));
  await mount();
  await click("Connect Google Drive");
  expect(drive.cancel).toHaveBeenCalledOnce();
  expect(el.textContent).toContain("Browser unavailable");
  await click("Connect Google Drive");
  expect(el.textContent).not.toContain("Browser unavailable");
  expect(button("Cancel")).toBeDefined();
});

it("refuses to open a lookalike Google address and cancels its listener", async () => {
  drive.connect.mockResolvedValueOnce({ authUrl: "https://accounts.google.com.example.org/auth" });
  await mount();
  await click("Connect Google Drive");
  expect(desktop.openUrl).not.toHaveBeenCalled();
  expect(drive.cancel).toHaveBeenCalledOnce();
  expect(el.textContent).toContain("Couldn’t open Google sign-in");
});

it("shows a rejected sign-in from Google without opening the picker or requesting linked access", async () => {
  const ready = vi.fn();
  await mount(ready);
  await click("Connect Google Drive");
  status = { ...signedOut, error: "Google sign-in was cancelled." };
  await advance(1200);
  expect(el.textContent).toContain(status.error);
  expect(button("Connect Google Drive")).toBeDefined();
  expect(ready).not.toHaveBeenCalled();
  expect(drive.allowLinked).not.toHaveBeenCalled();
});

it("shows a failed status check and reports an unavailable build when the check is retried", async () => {
  drive.status.mockRejectedValueOnce(new Error("Lost connection"));
  status = { ...signedOut, configured: false };
  await mount();
  expect(el.textContent).toContain("Lost connection");
  await click("Retry");
  expect(el.textContent).toContain("isn’t configured in this build");
  expect(button("Connect Google Drive")).toBeUndefined();
  expect(sharing()).toBeNull();
});

it("lets only Settings opt the local account into linked access and asks before disconnecting", async () => {
  status = connected;
  await mount();
  expect(el.textContent).toContain(connected.account);
  expect(sharing()?.getAttribute("aria-checked")).toBe("false");
  await act(async () => sharing()!.click());
  expect(drive.allowLinked).toHaveBeenCalledWith(true);
  expect(sharing()?.getAttribute("aria-checked")).toBe("true");
  await act(async () => sharing()!.click());
  expect(drive.allowLinked).toHaveBeenLastCalledWith(false);
  expect(sharing()?.getAttribute("aria-checked")).toBe("false");
  await click("Disconnect");
  const dialog = () => document.querySelector("dialog")!;
  expect(dialog().textContent).toContain("cancel unfinished Drive imports");
  expect(drive.disconnect).not.toHaveBeenCalled();
  await click("Cancel", dialog());
  expect(drive.disconnect).not.toHaveBeenCalled();
  expect(el.textContent).toContain(connected.account);
  await click("Disconnect");
  await click("Disconnect", dialog());
  expect(drive.disconnect).toHaveBeenCalledOnce();
  expect(sharing()).toBeNull();
  expect(el.textContent).not.toContain(connected.account);
  expect(button("Connect Google Drive")).toBeDefined();
  expect(vi.mocked(connectors).mock.calls.every(([device]) => device == null)).toBe(true);
});
