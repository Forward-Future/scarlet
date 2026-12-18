// @vitest-environment happy-dom
import type { YouTubeConnectionStatus } from "@scarlet/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { dispatchWsEvent } from "../../lib/realtime";
import { useYouTubeStore } from "../../stores/youtube";
import { YouTubeSettings } from "./YouTubeSettings";

let el: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useYouTubeStore.setState({ status: null, loaded: false, uploads: {} });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  useYouTubeStore.setState({ status: null, loaded: false, uploads: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mount = () => act(async () => root.render(<MemoryRouter><YouTubeSettings /></MemoryRouter>));
const buttonByText = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

describe("YouTubeSettings", () => {
  it("connects in one press with the Google app built into Scarlet, and asks before disconnecting", async () => {
    const ready: YouTubeConnectionStatus = { state: "disconnected", configured: true, configSource: "env" };
    const connecting: YouTubeConnectionStatus = { ...ready, state: "connecting", authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=builtin" };
    const connected: YouTubeConnectionStatus = { ...ready, state: "connected", channel: { id: "UC_1", title: "Forward Future", handle: "@forwardfuture" } };
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: ready });
    const startConnect = vi.spyOn(api, "youtubeConnect").mockResolvedValue({ authUrl: connecting.authUrl!, status: connecting });
    const disconnect = vi.spyOn(api, "youtubeDisconnect").mockResolvedValue({ status: ready });
    const open = vi.spyOn(desktop, "openUrl").mockResolvedValue();

    await mount();
    // At rest the card says only where it stands, in plain words, with one button and no form.
    expect(el.textContent).toContain("Not connected");
    expect(el.textContent).toContain("Upload finished videos with chapters to YouTube Studio");
    for (const word of ["OAuth", "Client ID", "PKCE", "oken"]) expect(el.textContent).not.toContain(word);
    expect(el.querySelector("input")).toBeNull();
    expect(buttonByText("Use your own Google app")?.getAttribute("aria-expanded")).toBe("false");

    await act(async () => buttonByText("Connect YouTube")!.click());
    expect(startConnect).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(connecting.authUrl);
    expect(el.textContent).toContain("Waiting for Google sign-in in your browser…");

    await act(async () => dispatchWsEvent({ type: "youtube.connection.updated", status: connected }));
    expect(el.textContent).toContain("Forward Future");
    expect(el.textContent).toContain("Your sign-in stays on this computer");
    expect(buttonByText("Use your own Google app")).toBeUndefined();

    // Disconnect asks first, and Cancel leaves the channel connected.
    await act(async () => buttonByText("Disconnect")!.click());
    expect(disconnect).not.toHaveBeenCalled();
    const dialog = () => document.querySelector("dialog");
    expect(dialog()?.textContent).toContain("Disconnect YouTube?");
    expect(dialog()?.textContent).toContain("Scarlet signs out of Forward Future on this computer.");
    await act(async () => [...dialog()!.querySelectorAll("button")].find(b => b.textContent === "Cancel")!.click());
    expect(dialog()).toBeNull();
    expect(disconnect).not.toHaveBeenCalled();
    await act(async () => buttonByText("Disconnect")!.click());
    await act(async () => [...dialog()!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Disconnect")!.click());
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("Not connected");
  });

  it("distinguishes a failed local sign-out from one that only needs a Google permissions check", async () => {
    const connected: YouTubeConnectionStatus = {
      state: "connected", configured: true, configSource: "env", channel: { id: "UC_1", title: "Studio" },
    };
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: connected });
    vi.spyOn(api, "youtubeDisconnect")
      .mockRejectedValueOnce(new Error("Couldn’t remove your YouTube sign-in on this computer. Try Disconnect again."))
      .mockResolvedValueOnce({ status: { state: "disconnected", configured: true, configSource: "env" }, revocationUnconfirmed: true });
    const confirm = async () => {
      await act(async () => buttonByText("Disconnect")!.click());
      await act(async () => [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find(b => b.textContent?.trim() === "Disconnect")!.click());
    };
    await mount();
    await confirm();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Try Disconnect again");
    expect(buttonByText("Disconnect")).toBeDefined();
    await confirm();
    expect(el.textContent).toContain("Not connected");
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Signed out on this computer");
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("Google Account under Third-party connections");
    expect(el.textContent).not.toContain("Try Disconnect again");
  });

  it("asks for the editor's own Google app when the build has none, then connects, and asks before removing it", async () => {
    const unconfigured: YouTubeConnectionStatus = {
      state: "disconnected",
      configured: false,
      configSource: "none",
      hasCustomClientId: false,
      hasCustomClientSecret: false,
    };
    const configured: YouTubeConnectionStatus = {
      state: "disconnected",
      configured: true,
      configSource: "custom",
      clientIdHint: "12345678…googleusercontent.com",
      hasCustomClientId: true,
      hasCustomClientSecret: true,
    };
    const connecting: YouTubeConnectionStatus = {
      ...configured,
      state: "connecting",
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=12345678",
    };
    const connected: YouTubeConnectionStatus = {
      ...configured,
      state: "connected",
      channel: { id: "UC_1", title: "Forward Future", handle: "@forwardfuture" },
      connectedAt: "2026-11-26T18:00:00.000Z",
    };

    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: unconfigured });
    const saveConfig = vi.spyOn(api, "youtubeUpdateConfig").mockResolvedValue({ status: configured });
    const startConnect = vi.spyOn(api, "youtubeConnect").mockResolvedValue({ authUrl: connecting.authUrl!, status: connecting });
    const disconnect = vi.spyOn(api, "youtubeDisconnect").mockResolvedValue({ status: configured });
    const open = vi.spyOn(desktop, "openUrl").mockResolvedValue();

    await mount();
    expect(el.textContent).toContain("Not connected");
    expect(el.querySelector("input")).toBeNull();
    expect(buttonByText("Use your own Google app")).toBeUndefined();

    // The one button opens the own-app form here, since there is nothing to sign in with yet.
    await act(async () => buttonByText("Connect YouTube")!.click());
    expect(startConnect).not.toHaveBeenCalled();
    expect(el.textContent).toContain("This build can’t sign in to YouTube by itself yet. Use your own Google app: paste its Client ID and Client secret below.");
    const idField = el.querySelector<HTMLInputElement>('input[aria-label="Client ID"]')!;
    const secretField = el.querySelector<HTMLInputElement>('input[aria-label="Client secret"]')!;
    expect(idField.className).not.toContain("border");
    await typeInto(idField, "123456789-abc.apps.googleusercontent.com");
    expect(buttonByText("Save")!.disabled).toBe(true);
    await typeInto(secretField, "test-client-secret");
    expect(buttonByText("Save")!.disabled).toBe(false);
    await act(async () => buttonByText("Save")!.click());
    expect(saveConfig).toHaveBeenCalledWith({
      clientId: "123456789-abc.apps.googleusercontent.com",
      clientSecret: "test-client-secret",
    });
    expect(el.querySelector("input")).toBeNull();

    // Remove saved client asks first.
    await act(async () => buttonByText("Your own Google app")!.click());
    await act(async () => buttonByText("Remove saved client")!.click());
    expect(saveConfig).toHaveBeenCalledTimes(1);
    expect(document.querySelector("dialog")?.textContent).toContain("Remove your Google app?");
    await act(async () => [...document.querySelectorAll("dialog button")].find(b => b.textContent === "Cancel")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(saveConfig).toHaveBeenCalledTimes(1);
    await act(async () => buttonByText("Cancel")!.click());

    // Start OAuth sign-in -> opens browser and shows waiting state
    await act(async () => buttonByText("Connect YouTube")!.click());
    expect(startConnect).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(connecting.authUrl);
    expect(el.textContent).toContain("Waiting for Google sign-in in your browser");

    // Live WebSocket event completes connection -> displays channel & Disconnect button
    await act(async () => dispatchWsEvent({ type: "youtube.connection.updated", status: connected }));
    expect(el.textContent).toContain("Forward Future");
    expect(el.textContent).toContain("@forwardfuture");
    expect(buttonByText("Disconnect")).toBeDefined();

    // Disconnect clears the connected channel, once confirmed
    await act(async () => buttonByText("Disconnect")!.click());
    await act(async () => [...document.querySelectorAll("dialog button")].find(b => b.textContent?.trim() === "Disconnect")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("Not connected");
  });

  it("leaves Enter on the own-app form's buttons to them, and saves on Enter in either field", async () => {
    const own: YouTubeConnectionStatus = {
      state: "disconnected", configured: true, configSource: "custom", hasCustomClientId: true, hasCustomClientSecret: true,
    };
    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: own });
    const saveConfig = vi.spyOn(api, "youtubeUpdateConfig").mockResolvedValue({ status: own });
    const field = (label: string) => el.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    // A press of Enter clicks the button it is on, unless something took the key first.
    const enter = (target: HTMLElement, options?: KeyboardEventInit) => act(async () => {
      const left = target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options }));
      if (left && target instanceof HTMLButtonElement) target.click();
    });
    const openForm = () => act(async () => buttonByText("Your own Google app")!.click());

    await mount();
    await openForm();
    await typeInto(field("Client ID"), "half-typed");
    await enter(buttonByText("Remove saved client")!);
    expect(saveConfig).not.toHaveBeenCalled();
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("Remove your Google app?");
    await act(async () => [...dialog.querySelectorAll("button")].find(b => b.textContent === "Cancel")!.click());
    await enter(buttonByText("Cancel")!);
    expect(saveConfig).not.toHaveBeenCalled();
    expect(el.querySelector("input")).toBeNull();

    await openForm();
    await typeInto(field("Client ID"), "first");
    // While an input method composes, Enter commits its words.
    await enter(field("Client ID"), { isComposing: true });
    expect(saveConfig).not.toHaveBeenCalled();
    await enter(field("Client ID"));
    await openForm();
    await typeInto(field("Client ID"), "second");
    await typeInto(field("Client secret"), "secret");
    await enter(field("Client secret"));
    await openForm();
    await typeInto(field("Client ID"), "third");
    await enter(buttonByText("Save")!);
    expect(saveConfig.mock.calls).toEqual([[{ clientId: "first" }], [{ clientId: "second", clientSecret: "secret" }], [{ clientId: "third" }]]);
  });

  it("shows Reconnect when sign-in expired and supports cancelling an active OAuth flow", async () => {
    const expired: YouTubeConnectionStatus = {
      state: "error",
      configured: true,
      configSource: "env",
      channel: { id: "UC_1", title: "Creator Channel" },
      needsReconnect: true,
      error: "Your YouTube sign-in expired or was revoked. Reconnect your account.",
    };
    const connecting: YouTubeConnectionStatus = {
      state: "connecting",
      configured: true,
      configSource: "env",
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=abc",
    };
    const disconnected: YouTubeConnectionStatus = {
      state: "disconnected",
      configured: true,
      configSource: "env",
    };

    vi.spyOn(api, "youtubeStatus").mockResolvedValue({ status: expired });
    vi.spyOn(api, "youtubeConnect").mockResolvedValue({ authUrl: connecting.authUrl!, status: connecting });
    const cancel = vi.spyOn(api, "youtubeCancelConnect").mockResolvedValue({ status: disconnected });
    vi.spyOn(desktop, "openUrl").mockResolvedValue();

    await mount();
    expect(el.textContent).toContain("Sign-in expired");
    expect(buttonByText("Reconnect")).toBeDefined();

    await act(async () => buttonByText("Reconnect")!.click());
    expect(buttonByText("Cancel")).toBeDefined();
    await act(async () => buttonByText("Cancel")!.click());
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("Not connected");
  });
});
