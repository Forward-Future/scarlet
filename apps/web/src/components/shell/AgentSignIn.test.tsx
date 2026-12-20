// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentAvailability } from "@scarlet/shared";
import { desktop, type AgentLoginStatus, type HostStatus } from "../../lib/desktop";
import { useHostsStore } from "../../stores/hosts";
import { AgentSignIn, authLabel, canSignIn, useLocalHost } from "./AgentSignIn";

let root: Root;
let container: HTMLDivElement;
/** What the desktop app reports about a sign-in, as the row hears it. */
let report: (status: AgentLoginStatus) => void;
const inDesktop = (on: boolean) => {
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  inDesktop(true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  report = () => {};
  vi.spyOn(desktop, "onAgentLogin").mockImplementation(async cb => { report = cb; return () => { report = () => {}; }; });
  vi.spyOn(desktop, "agentLoginStatus").mockResolvedValue(null);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  inDesktop(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const claude: AgentAvailability = { id: "claude", installed: true, loggedIn: false };
const show = (agent: AgentAvailability = claude, compact = false) => act(async () => root.render(<AgentSignIn agent={agent} compact={compact} />));
const button = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const click = (text: string) => act(async () => button(text)!.click());
const alert = () => container.querySelector('[role="alert"]')?.textContent;
const waiting = () => !!container.textContent?.includes("Finish signing in in your browser…");

it("says what an agent is signed in with", () => {
  expect(authLabel({ id: "claude", installed: false })).toBe("Not installed");
  expect(authLabel({ id: "claude", installed: true, loggedIn: false })).toBe("Not signed in");
  expect(authLabel({ id: "claude", installed: true, auth: "subscription", plan: "max" })).toBe("Max subscription");
  expect(authLabel({ id: "codex", installed: true, auth: "subscription" })).toBe("Subscription");
  expect(authLabel({ id: "claude", installed: true, auth: "api_key" })).toBe("API key (pay per use)");
  expect(authLabel({ id: "gemini", installed: true })).toBe("Not signed in");
  expect(authLabel({ id: "gemini", installed: true, loggedIn: true })).toBe("Signed in");
  expect([canSignIn("claude"), canSignIn("codex"), canSignIn("gemini")]).toEqual([true, true, true]);
});

it("offers Install Gemini and Sign in with Google for Gemini", async () => {
  await show({ id: "gemini", installed: false });
  expect(button("Install Gemini")).toBeDefined();
  const start = vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "gemini", state: "waiting", acceptsCode: true });
  await show({ id: "gemini", installed: true, loggedIn: false });
  expect(button("Sign in with Google")?.title).toBe("Uses your Google AI subscription; opens your browser");
  await click("Sign in with Google");
  expect(start).toHaveBeenCalledWith("gemini");
  expect(waiting()).toBe(true);
});

it("starts the sign-in, waits on the browser, and goes back to the button when the app says it failed", async () => {
  const start = vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  await show();
  expect(button("Sign in with Claude")?.title).toBe("Uses your Claude Pro or Max subscription; opens your browser");
  await click("Sign in with Claude");
  expect(start).toHaveBeenCalledWith("claude");
  expect(waiting()).toBe(true);
  // Another agent's sign-in is not this row's.
  await act(async () => report({ agent: "codex", state: "failed", acceptsCode: false, message: "Not this one" }));
  expect(waiting()).toBe(true);
  // The page can be opened again once the app knows its address.
  const open = vi.spyOn(desktop, "openUrl").mockResolvedValue(undefined);
  expect(button("Open page again")).toBeUndefined();
  await act(async () => report({ agent: "claude", state: "waiting", acceptsCode: true, url: "https://example.test/sign-in" }));
  await click("Open page again");
  expect(open).toHaveBeenCalledWith("https://example.test/sign-in");
  await act(async () => report({ agent: "claude", state: "failed", acceptsCode: true, message: "The browser was closed." }));
  expect(waiting()).toBe(false);
  expect(alert()).toBe("The browser was closed.");
  expect(button("Sign in with Claude")).toBeDefined();
  // A failure with nothing to say still says it failed.
  await act(async () => report({ agent: "claude", state: "failed", acceptsCode: true }));
  expect(alert()).toBe("Sign-in failed");
});

it("says why a sign-in couldn't start, and clears that when the next one does", async () => {
  const start = vi.spyOn(desktop, "agentLoginStart").mockRejectedValueOnce(new Error("claude isn't on this computer's PATH"));
  await show();
  await click("Sign in with Claude");
  expect(waiting()).toBe(false);
  expect(alert()).toBe("claude isn't on this computer's PATH");
  start.mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  await click("Sign in with Claude");
  expect(waiting()).toBe(true);
  expect(alert()).toBeUndefined();
});

it("says why a sign-in failed in a menu too, on a row of its own after the button", async () => {
  vi.spyOn(desktop, "agentLoginStart").mockRejectedValueOnce(new Error("claude isn't on this computer's PATH")).mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  await show(claude, true);
  // One that couldn't start: the button is back, with the reason. Before, the press looked like it did nothing.
  await click("Sign in with Claude");
  expect(waiting()).toBe(false);
  expect(alert()).toBe("claude isn't on this computer's PATH");
  // The reason isn't in a block with the button, which a long one widens until the name beside it gives way. It is the
  // menu row's next item, across the whole row, and breaks anywhere: a sign-in address has no spaces to break at.
  const reason = container.querySelector('[role="alert"]')!.parentElement!;
  expect([reason.parentElement, reason.previousElementSibling, reason.className]).toEqual([container, button("Sign in with Claude"), "col-span-full min-w-0 wrap-anywhere"]);
  // One that started and then failed says so as well, and the next try clears it.
  await click("Sign in with Claude");
  expect(alert()).toBeUndefined();
  await act(async () => report({ agent: "claude", state: "failed", acceptsCode: true, message: "The browser was closed." }));
  expect(alert()).toBe("The browser was closed.");
});

it("picks up a sign-in already under way when the row appears", async () => {
  vi.spyOn(desktop, "agentLoginStatus").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  await show();
  expect(waiting()).toBe(true);
});

it("doesn't stay waiting when a sign-in ends before the desktop listener is ready", async () => {
  let ready!: () => void;
  vi.spyOn(desktop, "onAgentLogin").mockImplementation(cb => new Promise(resolve => {
    ready = () => { report = cb; resolve(() => {}); };
  }));
  let latest: AgentLoginStatus | null = null;
  vi.spyOn(desktop, "agentLoginStatus").mockImplementation(async () => latest);
  vi.spyOn(desktop, "agentLoginStart").mockImplementation(async agent => {
    latest = { agent, state: "failed", acceptsCode: false, message: "Please try signing in again." };
    report(latest);
    return { agent, state: "waiting", acceptsCode: false };
  });
  await show();
  await act(async () => container.querySelector("button")!.click());
  await act(async () => ready());
  expect(waiting()).toBe(false);
  expect(alert()).toBe("Please try signing in again.");
});

it("cancels a sign-in even when the desktop has not finished starting it", async () => {
  let started!: (value: AgentLoginStatus) => void;
  const start = vi.spyOn(desktop, "agentLoginStart").mockReturnValue(new Promise(resolve => { started = resolve; }));
  const cancel = vi.spyOn(desktop, "agentLoginCancel").mockImplementation(async agent => {
    report({ agent, state: "cancelled", acceptsCode: false });
  });
  await show();
  await act(async () => container.querySelector("button")!.click());
  await click("Cancel");
  expect(cancel).not.toHaveBeenCalled();
  await act(async () => started({ agent: start.mock.calls[0]![0], state: "waiting", acceptsCode: false }));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(waiting()).toBe(false);
});

it("stops waiting when Cancel works, and when it doesn't: the row goes back to its button and says why", async () => {
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  const cancel = vi.spyOn(desktop, "agentLoginCancel").mockImplementation(async agent => { report({ agent, state: "cancelled", acceptsCode: true }); });
  await show();
  await click("Sign in with Claude");
  await click("Cancel");
  expect(cancel).toHaveBeenCalledWith("claude");
  expect(waiting()).toBe(false);
  expect(alert()).toBeUndefined();
  // The app can't be told to stop, so it reports nothing. The row doesn't go on waiting for a sign-in nobody is finishing.
  cancel.mockRejectedValue(new Error("The app isn't answering."));
  await click("Sign in with Claude");
  expect(waiting()).toBe(true);
  await click("Cancel");
  expect(waiting()).toBe(false);
  expect(alert()).toBe("The app isn't answering.");
  expect(button("Sign in with Claude")).toBeDefined();
});

it("takes a pasted code when the browser showed one, and says when the app refuses it", async () => {
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  const send = vi.spyOn(desktop, "agentLoginCode").mockRejectedValueOnce(new Error("That code has expired.")).mockResolvedValue(undefined);
  await show();
  await click("Sign in with Claude");
  expect(container.querySelector("input")).toBeNull();
  await click("Browser showed a code instead?");
  const field = container.querySelector("input")!;
  const submit = () => act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  // Nothing typed, nothing sent.
  expect(button("Submit")?.disabled).toBe(true);
  await submit();
  expect(send).not.toHaveBeenCalled();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "pasted-test-code");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await submit();
  expect(send).toHaveBeenCalledWith("claude", "pasted-test-code");
  expect(alert()).toBe("That code has expired.");
  await submit();
  expect(alert()).toBeUndefined();
  // Starting over puts the code box away, empty.
  await act(async () => report({ agent: "claude", state: "cancelled", acceptsCode: true }));
  await click("Sign in with Claude");
  expect(container.querySelector("input")).toBeNull();
});

it("says when the sign-in page can't be opened, and hands over its link", async () => {
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  const open = vi.spyOn(desktop, "openUrl").mockRejectedValueOnce(new Error("no browser")).mockResolvedValue(undefined);
  const copy = vi.fn().mockRejectedValueOnce(new Error("not allowed")).mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: copy } });
  await show();
  await click("Sign in with Claude");
  await act(async () => report({ agent: "claude", state: "waiting", acceptsCode: true, url: "https://example.test/sign-in" }));
  expect(button("Copy link")).toBeUndefined();
  await click("Open page again");
  expect(waiting()).toBe(true);
  expect(alert()).toBe("Couldn’t open your browser. Copy the link and paste it there.");
  await click("Copy link");
  expect(container.textContent).toContain("Couldn’t copy the link.");
  await click("Copy link");
  expect(copy).toHaveBeenLastCalledWith("https://example.test/sign-in");
  expect(button("Copied")).toBeDefined();
  expect(container.textContent).not.toContain("Couldn’t copy the link.");
  // The next try opens it, and the error goes.
  await click("Open page again");
  expect(open).toHaveBeenCalledTimes(2);
  expect(alert()).toBeUndefined();
  expect(button("Copied")).toBeUndefined();
});

it("shows the code box once Claude's page is opened again, since that page ends with a code", async () => {
  vi.spyOn(desktop, "openUrl").mockResolvedValue(undefined);
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  await show();
  await click("Sign in with Claude");
  await act(async () => report({ agent: "claude", state: "waiting", acceptsCode: true, url: "https://example.test/sign-in" }));
  expect(container.querySelector("input")).toBeNull();
  await click("Open page again");
  expect(container.querySelector("input")).not.toBeNull();
  expect(container.textContent).toContain("If Claude shows a code, paste it here.");
});

it("keeps the code box away for ChatGPT, whose page never shows a code", async () => {
  vi.spyOn(desktop, "openUrl").mockResolvedValue(undefined);
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "codex", state: "waiting", acceptsCode: false });
  await show({ id: "codex", installed: true, loggedIn: false });
  await click("Sign in with ChatGPT");
  await act(async () => report({ agent: "codex", state: "waiting", acceptsCode: false, url: "https://example.test/chatgpt" }));
  await click("Open page again");
  expect(container.querySelector("input")).toBeNull();
});

it("shows what Claude says about a code it can't use, and keeps waiting for the whole one", async () => {
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  await show();
  await click("Sign in with Claude");
  await click("Browser showed a code instead?");
  await act(async () => report({ agent: "claude", state: "waiting", acceptsCode: true, message: "That doesn't look like the full code." }));
  expect(waiting()).toBe(true);
  expect(alert()).toBe("That doesn't look like the full code.");
  expect(container.querySelector("input")).not.toBeNull();
  // Another code is on its way.
  await act(async () => report({ agent: "claude", state: "waiting", acceptsCode: true }));
  expect(alert()).toBeUndefined();
});

it("offers what fits how the agent is signed in, and only the button in a menu", async () => {
  vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "claude", state: "waiting", acceptsCode: true });
  await show({ id: "claude", installed: true, auth: "subscription", plan: "max" });
  expect([...container.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Switch account"]);
  expect(button("Switch account")?.title).toBe("Open your browser to switch accounts or sign in again");
  await show({ id: "gemini", installed: true, loggedIn: true });
  expect([...container.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Switch account"]);
  await show({ id: "claude", installed: true, auth: "subscription" }, true);
  expect(container.textContent).toBe("");
  await show({ id: "claude", installed: true, auth: "api_key" });
  expect(button("Use my subscription instead")).toBeDefined();
  await show({ id: "codex", installed: true, auth: "api_key" });
  expect(button("Sign in with ChatGPT")?.title).toBe("Uses your ChatGPT subscription; opens your browser");
  // Both sign in with the same verb.
  await show({ id: "codex", installed: true, loggedIn: false });
  expect([...container.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Sign in with ChatGPT"]);
  // In a menu the wait is the line and Cancel: no link to the page, no code box.
  await show(claude, true);
  await click("Sign in with Claude");
  await act(async () => report({ agent: "claude", state: "waiting", acceptsCode: true, url: "https://example.test/sign-in" }));
  expect([...container.querySelectorAll("button")].map(b => b.textContent?.trim())).toEqual(["Cancel"]);
});

it("reloads hosts when a sign-in finishes", async () => {
  const prevHosts = useHostsStore.getState();
  const load = vi.fn(async () => {});
  useHostsStore.setState({ load });
  try {
    vi.spyOn(desktop, "agentLoginStart").mockResolvedValue({ agent: "gemini", state: "waiting", acceptsCode: true });
    await show({ id: "gemini", installed: true, loggedIn: false });
    await click("Sign in with Google");
    await act(async () => report({ agent: "gemini", state: "done", acceptsCode: true }));
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    useHostsStore.setState(prevHosts, true);
  }
});

it("offers to install a missing agent in the app, and says what else is needed", async () => {
  const install = vi.spyOn(desktop, "agentInstall").mockResolvedValueOnce("needsNode").mockRejectedValueOnce(new Error("The download stopped.")).mockResolvedValue("installed");
  await show({ id: "codex", installed: false }, true);
  expect(container.textContent).toBe("");
  await show({ id: "codex", installed: false });
  await click("Install Codex");
  expect(install).toHaveBeenCalledWith("codex");
  expect(container.textContent).toContain("Install Node.js LTS, then return here to finish.");
  const open = vi.spyOn(desktop, "openUrl").mockRejectedValue(new Error("only https links can be opened"));
  await click("Get Node.js");
  expect(open).toHaveBeenCalledWith("https://nodejs.org/en/download");
  expect(alert()).toBe("only https links can be opened");
  await click("Install Codex");
  expect(alert()).toBe("The download stopped.");
  await click("Install Codex");
  expect(alert()).toBeUndefined();
  expect(container.textContent).not.toContain("Install Node.js");
});

it("still shows an install that is running, and why it ended, to an editor who left the page meanwhile", async () => {
  let fail!: (reason: Error) => void;
  const install = vi.spyOn(desktop, "agentInstall").mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  const gemini: AgentAvailability = { id: "gemini", installed: false };
  const leave = () => act(async () => root.render(null));
  await show(gemini);
  await click("Install Gemini");
  await leave();
  await show(gemini);
  expect(button("Installing…")?.disabled).toBe(true);
  await leave();
  await act(async () => fail(new Error("The download stopped.")));
  await show(gemini);
  expect(button("Install Gemini")?.disabled).toBe(false);
  expect(alert()).toBe("The download stopped.");
  expect(install).toHaveBeenCalledTimes(1);
});

it("follows this app's own agent host: what it last reported, then each report after", async () => {
  const host = (name: string): HostStatus => ({ hostId: "local", agents: [], running: [], connected: true, name, error: null, mcpCommand: null, configured: true });
  let tell: (status: HostStatus) => void = () => {};
  const stopped = vi.fn();
  vi.spyOn(desktop, "onHostStatus").mockImplementation(async cb => { tell = cb; return stopped; });
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(host("as it stood"));
  function Host() { return <p>{useLocalHost()?.name ?? "none"}</p>; }
  await act(async () => root.render(<Host />));
  expect(container.textContent).toBe("as it stood");
  await act(async () => tell(host("as it is now")));
  expect(container.textContent).toBe("as it is now");
  await act(async () => root.render(<p />));
  expect(stopped).toHaveBeenCalledTimes(1);
  // Outside the desktop app there is no host of its own to follow.
  inDesktop(false);
  await act(async () => root.render(<Host />));
  expect(container.textContent).toBe("none");
});

it("shares one live host across cards and drops the snapshot when the last one leaves", async () => {
  const host = (name: string): HostStatus => ({ hostId: "local", agents: [], running: [], connected: true, name, error: null, mcpCommand: null, configured: true });
  const off = vi.fn();
  let notify!: (status: HostStatus) => void;
  const listen = vi.spyOn(desktop, "onHostStatus").mockImplementation(async cb => { notify = cb; return off; });
  const read = vi.spyOn(desktop, "hostStatus").mockResolvedValueOnce(host("initial")).mockResolvedValueOnce(host("new"));
  function Host() { return <p>{useLocalHost()?.name ?? "none"}</p>; }
  const showCards = (ids: number[]) => act(async () => root.render(ids.map(id => <Host key={id} />)));
  await showCards([1, 2]);
  expect(container.textContent).toBe("initialinitial");
  await act(async () => notify(host("live")));
  await showCards([2, 3]);
  expect(container.textContent).toBe("livelive");
  expect(listen).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(off).not.toHaveBeenCalled();
  await showCards([]);
  expect(off).toHaveBeenCalledTimes(1);
  await act(async () => notify(host("late")));
  await showCards([4]);
  expect(container.textContent).toBe("new");
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(["listen", "read"])("retries a failed host %s when another card opens", async failure => {
  const off = vi.fn();
  const listen = vi.spyOn(desktop, "onHostStatus").mockResolvedValue(off);
  const read = vi.spyOn(desktop, "hostStatus").mockResolvedValue({
    hostId: "local", agents: [], running: [], connected: true, name: "Studio", error: null, mcpCommand: null, configured: true,
  });
  if (failure === "listen") listen.mockRejectedValueOnce(new Error("Not ready"));
  else read.mockRejectedValueOnce(new Error("Not ready"));
  function Host() { return <p>{useLocalHost()?.name ?? "none"}</p>; }
  await act(async () => root.render(<><Host /></>));
  expect(container.textContent).toBe("none");
  await act(async () => root.render(<><Host /><Host /></>));
  expect(container.textContent).toBe("StudioStudio");
  expect(listen).toHaveBeenCalledTimes(2);
  expect(off).toHaveBeenCalledTimes(failure === "read" ? 1 : 0);
});

it("offers a newer version of an installed tool, updates it with one press and says how it went", async () => {
  const { AgentUpdate } = await import("./AgentSignIn");
  const codex: AgentAvailability = { id: "codex", installed: true, loggedIn: true, auth: "subscription", version: "0.50.0" };
  const render = (agent: AgentAvailability) => act(async () => root.render(<AgentUpdate agent={agent} />));
  // Nothing newer, or nothing Scarlet can update in place: the row says nothing.
  await render(codex);
  expect(container.textContent).toBe("");
  let finish: (version: string | null) => void = () => {};
  const update = vi.spyOn(desktop, "agentUpdate").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await render({ ...codex, latestVersion: "0.171.0" });
  expect(container.textContent).toContain("Version 0.171.0 is available");
  expect(button("Update")?.title).toBe("Codex 0.50.0 is installed");
  await click("Update");
  expect(update).toHaveBeenCalledWith("codex");
  expect(container.textContent).toContain("Updating Codex…");
  // The app detects it again: the newer version is installed and nothing more is offered.
  await act(async () => finish("0.171.0"));
  await render({ ...codex, version: "0.171.0" });
  expect(container.textContent).toBe("Updated to 0.171.0");

  // An updater that leaves the tool where it was is said plainly, and a failure says why under the offer.
  await render({ ...codex, latestVersion: "0.172.0" });
  update.mockResolvedValueOnce("0.50.0");
  await click("Update");
  await render(codex);
  expect(container.textContent).toBe("Already up to date");
  update.mockRejectedValueOnce(new Error("Scarlet is editing with it right now. Update it once that edit is done."));
  await render({ ...codex, latestVersion: "0.172.0" });
  await click("Update");
  expect(button("Update")).toBeDefined();
  expect(alert()).toContain("Update it once that edit is done.");
});
