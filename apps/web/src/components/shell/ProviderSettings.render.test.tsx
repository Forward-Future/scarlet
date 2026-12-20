// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentAvailability } from "@scarlet/shared";
import { desktop, type HostStatus, type ProviderSettingsChange, type ProviderSettingsView } from "../../lib/desktop";
import { useHostsStore } from "../../stores/hosts";
import { SIGN_IN_ORDER } from "./AgentSignIn";
import { ProviderSettings } from "./ProviderSettings";

let root: Root;
let container: HTMLDivElement;
let saved: ProviderSettingsView;
/** What the desktop app reports about this computer's host, as the settings hear it. */
let report: (status: HostStatus) => void;
let save: ReturnType<typeof vi.fn<(change: ProviderSettingsChange) => Promise<HostStatus>>>;
let load: ReturnType<typeof vi.fn<() => Promise<void>>>;

const inDesktop = (on: boolean) => {
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
};
const claude: AgentAvailability = { id: "claude", installed: true, loggedIn: true };
const updateOffers = SIGN_IN_ORDER.map(id => ({ id, installed: true, loggedIn: true, version: "1", latestVersion: "2" }));
const first = SIGN_IN_ORDER[0]!, second = SIGN_IN_ORDER[1]!, third = SIGN_IN_ORDER[2]!;
const host = (agents: AgentAvailability[]): HostStatus => ({
  hostId: "host_1", agents, running: [], connected: true, name: "Studio Mac", error: null, mcpCommand: null, configured: true,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  inDesktop(true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  report = () => {};
  saved = {
    opencode: { disabled: false },
    ollama: { url: null, disabled: false }, lmstudio: { url: "http://gpu:1234", disabled: false }, openrouter: { hasKey: false, keyFromEnv: false, disabled: false },
    custom: { url: null, urlFromEnv: false, hasKey: false, keyFromEnv: false, disabled: false },
  };
  vi.spyOn(desktop, "onHostStatus").mockImplementation(async cb => { report = cb; return () => { report = () => {}; }; });
  vi.spyOn(desktop, "onAgentLogin").mockResolvedValue(() => {});
  vi.spyOn(desktop, "agentLoginStatus").mockResolvedValue(null);
  vi.spyOn(desktop, "hostStatus").mockResolvedValue(host([
    claude,
    { id: "ollama", installed: true, loggedIn: true, models: ["qwen3:8b"] },
    { id: "lmstudio", installed: false },
  ]));
  vi.spyOn(desktop, "providerSettings").mockImplementation(async () => saved);
  save = vi.fn(async (change: ProviderSettingsChange) => {
    if (change.provider === "opencode") {
      saved = { ...saved, opencode: { disabled: change.disabled } };
      return host([{ id: "opencode", installed: !change.disabled, models: change.disabled ? [] : ["local/demo"] }]);
    }
    if (change.provider === "openrouter") {
      saved = { ...saved, openrouter: { ...saved.openrouter, ...(change.apiKey !== undefined && { hasKey: !!change.apiKey }), ...(typeof change.disabled === "boolean" && { disabled: change.disabled }) } };
    } else if (change.provider === "custom") {
      saved = { ...saved, custom: {
        ...saved.custom, ...(change.url !== undefined && { url: change.url ?? null, urlFromEnv: false }),
        ...(change.apiKey !== undefined && { hasKey: !!change.apiKey, keyFromEnv: false }), ...(typeof change.disabled === "boolean" && { disabled: change.disabled }),
      } };
    } else {
      saved = { ...saved, [change.provider]: { ...saved[change.provider], ...(change.url !== undefined && { url: change.url }), ...(typeof change.disabled === "boolean" && { disabled: change.disabled }) } };
    }
    return host([claude, { id: "ollama", installed: true, loggedIn: true, models: ["qwen3:8b", "gpt-oss:20b"] }, { id: "openrouter", installed: true, loggedIn: true, models: ["a/b"] }]);
  });
  vi.spyOn(desktop, "saveProviderSettings").mockImplementation(change => save(change));
  load = vi.fn(async () => {});
  useHostsStore.setState({ load });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  inDesktop(false);
  useHostsStore.setState(useHostsStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = async () => {
  await act(async () => root.render(<ProviderSettings />));
  await act(async () => {});
  // Providers that aren't set up yet wait behind Add provider.
  const add = button(container, "Add provider");
  if (add) await act(async () => add.click());
};
const listed = () => [...container.querySelectorAll("li[data-provider]")].map(r => r.getAttribute("data-provider"));
const row = (id: string) => container.querySelector<HTMLElement>(`[data-provider="${id}"]`)!;
const status = (id: string) => row(id).querySelector(".text-muted")?.textContent;
const button = (within: HTMLElement, text: string) => [...within.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
const toggle = (name: string) => container.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="Use ${name}"]`)!;
const field = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
async function typeInto(input: HTMLInputElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = (input: HTMLInputElement) => act(async () => { input.form!.requestSubmit(); });
const alert = () => container.querySelector('[role="alert"]')?.textContent;

it("offers no sign-in or setup outside the desktop app", async () => {
  inDesktop(false);
  await show();
  expect(listed()).toEqual([]);
  expect(button(container, "Configure")).toBeUndefined();
  expect(desktop.providerSettings).not.toHaveBeenCalled();
});

it("lists each connected provider once, and the rest behind Add provider", async () => {
  await act(async () => root.render(<ProviderSettings />));
  await act(async () => {});
  // Ollama is running and LM Studio has an address, so both are listed. The two never set up are only named.
  expect(listed()).toEqual(["claude", "ollama", "lmstudio"]);
  expect(container.textContent).toContain("Other providersOpenRouter or your own server");
  await act(async () => button(container, "Add provider")!.click());
  expect(listed()).toEqual(["claude", "ollama", "lmstudio", "openrouter", "custom"]);
  expect(status("ollama")).toBe("1 model ready");
  expect(status("lmstudio")).toBe("Couldn’t reach LM Studio at http://gpu:1234.");
  expect(status("openrouter")).toBe("Add your OpenRouter key to use its models.");
  expect(status("custom")).toBe("Add the address of a server or proxy that speaks Anthropic’s API.");
  for (const id of ["ollama", "lmstudio", "openrouter", "custom"]) expect(button(row(id), "Configure")?.getAttribute("aria-expanded")).toBe("false");
  // Running/configured providers have interactive on/off switches; unconfigured ones show off and disabled.
  expect([toggle("Ollama"), toggle("LM Studio"), toggle("OpenRouter"), toggle("Custom endpoint")].map(t => [t.getAttribute("aria-checked"), t.disabled]))
    .toEqual([["true", false], ["true", false], ["false", true], ["false", true]]);
  await act(async () => button(container, "Done")!.click());
  expect(listed()).toEqual(["claude", "ollama", "lmstudio"]);
});

it("lets you sign in to a disconnected provider or switch accounts right from Providers", async () => {
  vi.mocked(desktop.hostStatus).mockResolvedValue(host([
    { id: "claude", installed: true, loggedIn: true, auth: "subscription", plan: "max" },
    { id: "codex", installed: true, loggedIn: false },
    { id: "gemini", installed: false },
  ]));
  const start = vi.spyOn(desktop, "agentLoginStart").mockImplementation(async agent => ({ agent, state: "waiting", acceptsCode: agent !== "codex" }));
  await show();
  expect(listed().slice(0, 3)).toEqual(["claude", "codex", "gemini"]);
  expect(row("claude").textContent).toContain("Max subscription");
  expect(button(row(first), "Switch account")).toBeDefined();
  expect(row("codex").textContent).toContain("Not signed in");
  expect(row("codex").querySelector(".bg-warn, .text-warn")).toBeNull();
  expect(button(row("codex"), "Sign in with ChatGPT")).toBeDefined();
  expect(row("gemini").textContent).toContain("Not installed on this computer");
  expect(button(row("gemini"), "Install Gemini")).toBeDefined();
  await act(async () => button(row("codex"), "Sign in with ChatGPT")!.click());
  expect(start).toHaveBeenCalledWith("codex");
  await act(async () => button(row(first), "Switch account")!.click());
  expect(start).toHaveBeenCalledWith("claude");
});

it("offers Update all only for multiple available updates on this computer", async () => {
  await show();
  expect(button(container, "Update all")).toBeUndefined();
  await act(async () => report(host([
    updateOffers[0]!,
    { ...updateOffers[1]!, installed: false },
    { ...updateOffers[2]!, latestVersion: undefined },
    { id: "custom", installed: true, latestVersion: "2" },
  ])));
  expect(button(container, "Update all")).toBeUndefined();
  expect(button(row(first), "Update")).toBeDefined();
  expect(button(row(second), "Update")).toBeUndefined();
  expect(button(row(third), "Update")).toBeUndefined();
  await act(async () => report(host(updateOffers)));
  expect(button(container, "Update all")?.disabled).toBe(false);
});

it("updates the offered providers in order, keeps progress across refreshes and skips current providers", async () => {
  let agents: AgentAvailability[] = [updateOffers[0]!, { ...updateOffers[1]!, loggedIn: false }, { ...updateOffers[2]!, latestVersion: undefined }];
  vi.mocked(desktop.hostStatus).mockResolvedValue(host(agents));
  let finish!: (version: string) => void;
  const update = vi.spyOn(desktop, "agentUpdate").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await show();
  const all = button(container, "Update all")!;
  await act(async () => { all.click(); all.click(); });
  expect(update.mock.calls).toEqual([[first]]);
  expect(container.textContent).toContain("Updating 1 of 2");
  expect(row(second).textContent).toContain("Queued");
  expect(button(row(second), "Update")).toBeUndefined();
  const refresh = (id: string) => {
    agents = agents.map(a => a.id === id ? { ...a, version: a.latestVersion, latestVersion: undefined } : a);
    report(host(agents));
  };
  await act(async () => { refresh(first); finish("2"); });
  expect(update.mock.calls).toEqual([[first], [second]]);
  expect(container.textContent).toContain("Updating 2 of 2");
  expect(row(first).textContent).toContain("Updated to 2");
  await act(async () => { refresh(second); finish("2"); });
  expect(row(second).textContent).toContain("Updated to 2");
  expect(button(container, "Update all")).toBeUndefined();
  expect(update).toHaveBeenCalledTimes(2);
});

it("keeps individual updates independent across Settings visits and retries only the failed one", async () => {
  vi.mocked(desktop.hostStatus).mockResolvedValue(host(updateOffers));
  let finish!: (version: string) => void;
  const update = vi.spyOn(desktop, "agentUpdate")
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("Still in use"))
    .mockResolvedValueOnce("2");
  await show();
  await act(async () => button(row(first), "Update")!.click());
  await act(async () => root.render(null));
  await show();
  expect(button(row(first), "Update")).toBeUndefined();
  expect(button(row(second), "Update")?.disabled).toBe(false);
  await act(async () => button(row(second), "Update")!.click());
  expect(row(second).querySelector('[role="alert"]')?.textContent).toBe("Still in use");
  expect(row(first).textContent).toContain("Updating");
  await act(async () => button(row(second), "Update")!.click());
  expect(alert()).toBeUndefined();
  expect(row(first).textContent).toContain("Updating");
  await act(async () => finish("2"));
  expect(update.mock.calls).toEqual([[first], [second], [second]]);
});

it("updates the remaining providers in order without restarting an individual update", async () => {
  vi.mocked(desktop.hostStatus).mockResolvedValue(host(updateOffers));
  const finish = new Map<string, (version: string) => void>();
  const update = vi.spyOn(desktop, "agentUpdate").mockImplementation(id => new Promise(resolve => finish.set(id, resolve)));
  await show();
  await act(async () => button(row(first), "Update")!.click());
  await act(async () => button(container, "Update all")!.click());
  expect(update.mock.calls).toEqual([[first], [second]]);
  expect(row(third).textContent).toContain("Queued");
  await act(async () => finish.get(first)!("2"));
  expect(container.textContent).toContain("Updating 1 of 2");
  await act(async () => finish.get(second)!("2"));
  expect(container.textContent).toContain("Updating 2 of 2");
  await act(async () => finish.get(third)!("2"));
  expect(update.mock.calls).toEqual([[first], [second], [third]]);
});

it("keeps a failed update on its own row, finishes the others and allows a single retry", async () => {
  const agents = updateOffers.slice(0, 2);
  vi.mocked(desktop.hostStatus).mockResolvedValue(host(agents));
  const update = vi.spyOn(desktop, "agentUpdate")
    .mockRejectedValueOnce(new Error("Still in use"))
    .mockImplementationOnce(async () => {
      report(host([agents[0]!, { ...agents[1]!, version: "2", latestVersion: undefined }]));
      return "2";
    });
  await show();
  await act(async () => button(container, "Update all")!.click());
  expect(update.mock.calls).toEqual([[first], [second]]);
  expect(row(first).querySelector('[role="alert"]')?.textContent).toBe("Still in use");
  expect(row(second).textContent).toContain("Updated to 2");
  expect(button(container, "Update all")).toBeUndefined();
  update.mockResolvedValueOnce("2");
  await act(async () => button(row(first), "Update")!.click());
  expect(update.mock.calls).toEqual([[first], [second], [first]]);
  expect(alert()).toBeUndefined();
});

it("disables switches on local servers that aren't running and have no custom address", async () => {
  saved = { ...saved, lmstudio: { url: null, disabled: false } };
  vi.mocked(desktop.hostStatus).mockResolvedValue(host([
    claude,
    { id: "ollama", installed: false },
    { id: "lmstudio", installed: false },
  ]));
  await show();
  expect([toggle("Ollama"), toggle("LM Studio"), toggle("OpenRouter"), toggle("Custom endpoint")].map(t => [t.getAttribute("aria-checked"), t.disabled]))
    .toEqual([["false", true], ["false", true], ["false", true], ["false", true]]);
  expect(button(row("ollama"), "Configure")).toBeDefined();
  expect(button(row("lmstudio"), "Configure")).toBeDefined();
});

it("keeps its switches off until it has read the saved settings", async () => {
  vi.mocked(desktop.providerSettings).mockRejectedValue(new Error("no settings"));
  await show();
  expect(toggle("Ollama").disabled).toBe(true);
  expect(status("ollama")).toBe("1 model ready");
});

it("follows the host's live report", async () => {
  await show();
  await act(async () => report(host([claude, { id: "ollama", installed: false }])));
  expect(status("ollama")).toBe("Not running. Start Ollama on this computer.");
  expect([toggle("Ollama").getAttribute("aria-checked"), toggle("Ollama").disabled]).toEqual(["false", true]);
});

it("saves an address, shows what the host found with it, and reloads the hosts", async () => {
  await show();
  await act(async () => button(row("ollama"), "Configure")!.click());
  const address = field("Ollama address");
  expect(address.placeholder).toBe("http://127.0.0.1:11434");
  expect(row("ollama").textContent).toContain("Leave empty for http://127.0.0.1:11434.");
  // With no saved address there's no default to go back to.
  expect(button(row("ollama"), "Use default")).toBeUndefined();
  await typeInto(address, "  http://gpu:11434  ");
  await submit(address);
  expect(save).toHaveBeenCalledWith({ provider: "ollama", url: "http://gpu:11434" });
  expect(load).toHaveBeenCalledTimes(1);
  expect(container.querySelector("form")).toBeNull();
  expect(status("ollama")).toBe("2 models ready · http://gpu:11434");
  expect(status("openrouter")).toBe("Add your OpenRouter key to use its models.");
});

it("clears an address saved empty, and offers Use default for one that was set", async () => {
  await show();
  await act(async () => button(row("lmstudio"), "Configure")!.click());
  const address = field("LM Studio address");
  expect(address.value).toBe("http://gpu:1234");
  await act(async () => button(row("lmstudio"), "Use default")!.click());
  expect(save).toHaveBeenLastCalledWith({ provider: "lmstudio", url: null });
  await act(async () => button(row("lmstudio"), "Configure")!.click());
  await typeInto(field("LM Studio address"), "   ");
  await submit(field("LM Studio address"));
  expect(save).toHaveBeenLastCalledWith({ provider: "lmstudio", url: null });
});

it("adds an OpenRouter key, enables its row switch, then removes it", async () => {
  await show();
  expect([toggle("OpenRouter").getAttribute("aria-checked"), toggle("OpenRouter").disabled]).toEqual(["false", true]);
  const configure = button(row("openrouter"), "Configure")!;
  await act(async () => configure.click());
  expect(configure.getAttribute("aria-expanded")).toBe("true");
  const key = field("OpenRouter key");
  expect(key.type).toBe("password");
  expect(key.placeholder).toBe("sk-or-…");
  // Save waits for a key, and there's nothing to remove yet.
  expect(button(row("openrouter"), "Save")!.disabled).toBe(true);
  expect(button(row("openrouter"), "Remove key")).toBeUndefined();
  await typeInto(key, " sk-or-123 ");
  expect(button(row("openrouter"), "Save")!.disabled).toBe(false);
  await submit(key);
  expect(save).toHaveBeenCalledWith({ provider: "openrouter", apiKey: "sk-or-123" });
  expect(status("openrouter")).toBe("1 model. Turn on the ones you want.");
  expect([toggle("OpenRouter").getAttribute("aria-checked"), toggle("OpenRouter").disabled]).toEqual(["true", false]);
  await act(async () => button(row("openrouter"), "Configure")!.click());
  expect(field("OpenRouter key").value).toBe("");
  // Remove key asks first: the key is still saved until the editor says so.
  await act(async () => button(row("openrouter"), "Remove key")!.click());
  expect(save).toHaveBeenCalledTimes(1);
  const dialog = container.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Remove your OpenRouter key?");
  await act(async () => [...dialog.querySelectorAll("button")].find(b => b.textContent?.trim() === "Remove key")!.click());
  expect(save).toHaveBeenLastCalledWith({ provider: "openrouter", apiKey: null });
  expect(container.querySelector("dialog")).toBeNull();
  expect(button(row("openrouter"), "Configure")).toBeDefined();
  expect([toggle("OpenRouter").getAttribute("aria-checked"), toggle("OpenRouter").disabled]).toEqual(["false", true]);
});

it("sets up a custom endpoint with an address and an optional key, keeping a saved key unless one is typed", async () => {
  await show();
  expect([toggle("Custom endpoint").getAttribute("aria-checked"), toggle("Custom endpoint").disabled]).toEqual(["false", true]);
  await act(async () => button(row("custom"), "Configure")!.click());
  const address = field("Custom endpoint address");
  const key = field("Custom endpoint key");
  expect([address.type, key.type, address.placeholder, key.placeholder]).toEqual(["text", "password", "http://127.0.0.1:4000", "Key (optional)"]);
  expect(row("custom").textContent).toContain("It needs Anthropic’s /v1/messages and a model list at /v1/models.");
  expect(button(row("custom"), "Remove key")).toBeUndefined();
  await typeInto(address, " http://127.0.0.1:10100 ");
  await typeInto(key, " sk-gw-1 ");
  await submit(address);
  expect(save).toHaveBeenLastCalledWith({ provider: "custom", url: "http://127.0.0.1:10100", apiKey: "sk-gw-1" });
  expect([toggle("Custom endpoint").getAttribute("aria-checked"), toggle("Custom endpoint").disabled]).toEqual(["true", false]);
  // Opened again: the address, and the key saved but never shown.
  await act(async () => button(row("custom"), "Configure")!.click());
  expect(field("Custom endpoint address").value).toBe("http://127.0.0.1:10100");
  expect(field("Custom endpoint key").value).toBe("");
  expect(field("Custom endpoint key").placeholder).toBe("Key saved · type to replace");
  // The saved key belongs to its server: another path there keeps it, and another server needs its own.
  await typeInto(field("Custom endpoint address"), "http://127.0.0.1:10100/v2");
  expect(field("Custom endpoint key").placeholder).toBe("Key saved · type to replace");
  await typeInto(field("Custom endpoint address"), "https://gw.example");
  expect(field("Custom endpoint key").placeholder).toBe("Key (optional)");
  await submit(field("Custom endpoint address"));
  expect(save).toHaveBeenLastCalledWith({ provider: "custom", url: "https://gw.example" });
  // Remove key asks first.
  await act(async () => button(row("custom"), "Configure")!.click());
  await act(async () => button(row("custom"), "Remove key")!.click());
  const dialog = container.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Remove your custom endpoint’s key?");
  await act(async () => [...dialog.querySelectorAll("button")].find(b => b.textContent?.trim() === "Remove key")!.click());
  expect(save).toHaveBeenLastCalledWith({ provider: "custom", apiKey: null });
});

it("re-enables a legacy-disabled unconfigured OpenRouter row when a key is saved", async () => {
  saved = { ...saved, openrouter: { hasKey: false, keyFromEnv: false, disabled: true } };
  await show();
  expect(status("openrouter")).toBe("Add your OpenRouter key to use its models.");
  expect([toggle("OpenRouter").getAttribute("aria-checked"), toggle("OpenRouter").disabled]).toEqual(["false", true]);
  await act(async () => button(row("openrouter"), "Configure")!.click());
  await typeInto(field("OpenRouter key"), "sk-or-fresh");
  await submit(field("OpenRouter key"));
  expect(save).toHaveBeenCalledWith({ provider: "openrouter", apiKey: "sk-or-fresh", disabled: false });
  expect([toggle("OpenRouter").getAttribute("aria-checked"), toggle("OpenRouter").disabled]).toEqual(["true", false]);
});

it("says a custom endpoint's address and key come from the environment, and leaves them there unless changed", async () => {
  saved = { ...saved, custom: { url: "http://127.0.0.1:10100", urlFromEnv: true, hasKey: true, keyFromEnv: true, disabled: false } };
  await show();
  await act(async () => button(row("custom"), "Configure")!.click());
  expect(row("custom").textContent).toContain("Using SCARLET_CUSTOM_URL from your environment until you save an address here.");
  expect(row("custom").textContent).toContain("Using SCARLET_CUSTOM_API_KEY from your environment until you save a key here.");
  expect(button(row("custom"), "Remove key")).toBeUndefined();
  await submit(field("Custom endpoint address"));
  expect(save).toHaveBeenLastCalledWith({ provider: "custom" });
  await act(async () => button(row("custom"), "Configure")!.click());
  await typeInto(field("Custom endpoint key"), "replacement");
  await submit(field("Custom endpoint address"));
  expect(save).toHaveBeenLastCalledWith({ provider: "custom", url: "http://127.0.0.1:10100", apiKey: "replacement" });
});

it("explains when an existing custom key needs a secure address", async () => {
  const problem = "Use an https:// address to send a custom endpoint key to another computer.";
  saved = { ...saved, custom: { ...saved.custom, url: "http://gateway.example", hasKey: true, problem } };
  await show();
  expect(status("custom")).toBe(problem);
});

it("says a key comes from the environment, with no Remove for it", async () => {
  saved = { ...saved, openrouter: { hasKey: true, keyFromEnv: true, disabled: false } };
  await show();
  await act(async () => button(row("openrouter"), "Configure")!.click());
  expect(row("openrouter").textContent).toContain("Using OPENROUTER_API_KEY from your environment until you save one here.");
  expect(button(row("openrouter"), "Remove key")).toBeUndefined();
});

it("turns a provider off and back on, keeping Configure aligned on the row", async () => {
  await show();
  await act(async () => button(row("ollama"), "Configure")!.click());
  expect(container.querySelector("form")).not.toBeNull();
  await act(async () => toggle("Ollama").click());
  expect(save).toHaveBeenCalledWith({ provider: "ollama", disabled: true });
  expect(status("ollama")).toBe("Off");
  expect([toggle("Ollama").getAttribute("aria-checked"), toggle("Ollama").disabled]).toEqual(["false", false]);
  expect(container.querySelector("form")).toBeNull();
  expect(button(row("ollama"), "Configure")).toBeDefined();
  await act(async () => toggle("Ollama").click());
  expect(save).toHaveBeenLastCalledWith({ provider: "ollama", disabled: false });
  expect(button(row("ollama"), "Configure")).toBeDefined();
});

it("moves a switch at once and leaves every switch usable while the host is looked at again", async () => {
  // The setting is written at once; only looking at the host again takes a while.
  let answer!: (status: HostStatus) => void;
  const store = save.getMockImplementation()!;
  save.mockImplementationOnce(change => { void store(change); return new Promise(resolve => { answer = resolve; }); });
  saved = { ...saved, openrouter: { hasKey: true, keyFromEnv: false, disabled: false } };
  await show();
  await act(async () => toggle("Ollama")!.click());
  expect(toggle("Ollama")!.getAttribute("aria-checked")).toBe("false");
  expect(status("ollama")).toBe("Off");
  expect([toggle("Ollama")!, toggle("LM Studio")!, toggle("OpenRouter")!].map(t => t.disabled)).toEqual([false, false, false]);
  await act(async () => toggle("LM Studio")!.click());
  expect(toggle("LM Studio")!.getAttribute("aria-checked")).toBe("false");
  await act(async () => answer(host([claude])));
  expect(toggle("Ollama")!.getAttribute("aria-checked")).toBe("false");
  expect(toggle("LM Studio")!.getAttribute("aria-checked")).toBe("false");
});

it("puts a switch back when its save fails", async () => {
  saved = { ...saved, openrouter: { hasKey: true, keyFromEnv: false, disabled: false } };
  save.mockRejectedValueOnce(new Error("Could not save the settings: disk full"));
  await show();
  await act(async () => toggle("OpenRouter")!.click());
  expect(toggle("OpenRouter")!.getAttribute("aria-checked")).toBe("true");
  expect(alert()).toBe("Could not save the settings: disk full");
});

it("says Checking… and keeps everything still while a save is out", async () => {
  let answer!: (status: HostStatus) => void;
  save.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await show();
  await act(async () => button(row("ollama"), "Configure")!.click());
  await typeInto(field("Ollama address"), "http://gpu:11434");
  await submit(field("Ollama address"));
  expect(button(row("ollama"), "Checking…")!.disabled).toBe(true);
  expect(button(row("ollama"), "Cancel")!.disabled).toBe(true);
  expect(toggle("LM Studio")!.disabled).toBe(true);
  await act(async () => answer(host([claude])));
  expect(container.querySelector("form")).toBeNull();
  expect(toggle("LM Studio")!.disabled).toBe(false);
});

it("shows why a save failed and keeps what was typed", async () => {
  save.mockRejectedValueOnce(new Error("Couldn’t reach http://nowhere:1"));
  await show();
  await act(async () => button(row("ollama"), "Configure")!.click());
  await typeInto(field("Ollama address"), "http://nowhere:1");
  await submit(field("Ollama address"));
  expect(alert()).toBe("Couldn’t reach http://nowhere:1");
  expect(field("Ollama address").value).toBe("http://nowhere:1");
  expect(load).not.toHaveBeenCalled();
  // Opening another row clears the error.
  await act(async () => button(row("lmstudio"), "Configure")!.click());
  expect(alert()).toBeUndefined();
  expect(field("Ollama address")).toBeNull();
});

it("shows a failure that isn't an Error as it came", async () => {
  save.mockRejectedValueOnce("save_provider_settings failed");
  await show();
  await act(async () => toggle("LM Studio")!.click());
  expect(alert()).toBe("save_provider_settings failed");
});

it("closes the form with Cancel, Esc or its button again, but leaves Esc to an input method", async () => {
  await show();
  const configure = () => button(row("ollama"), "Configure")!;
  await act(async () => configure().click());
  await act(async () => configure().click());
  expect(container.querySelector("form")).toBeNull();

  await act(async () => configure().click());
  await act(async () => button(row("ollama"), "Cancel")!.click());
  expect(container.querySelector("form")).toBeNull();

  await act(async () => configure().click());
  const input = field("Ollama address");
  const esc = (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
    input.dispatchEvent(event);
    return event;
  };
  const outside = vi.fn();
  window.addEventListener("keydown", outside);
  try {
    await act(async () => { esc({ isComposing: true }); });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(container.querySelector("form")).not.toBeNull();
    let event!: KeyboardEvent;
    await act(async () => { event = esc(); });
    expect(event.defaultPrevented).toBe(true);
    expect(container.querySelector("form")).toBeNull();
    // Settings behind it don't hear the Esc that closed the form.
    expect(outside.mock.calls.map(([e]) => (e as KeyboardEvent).key)).toEqual(["Escape", "Enter"]);
  } finally {
    window.removeEventListener("keydown", outside);
  }
});

it("offers direct OpenCode setup and shows models when Claude Code is absent", async () => {
  vi.mocked(desktop.hostStatus).mockResolvedValue(host([{ id: "opencode", installed: true, loggedIn: true, models: ["local/demo"] }]));
  await show();
  expect(status("opencode")).toContain("1 model ready");
  expect(button(container, "Refresh models")).toBeDefined();
  expect(row("opencode").textContent).not.toContain("Claude");
});

it("distinguishes an OpenCode sign-in request from an unreadable model list", async () => {
  vi.mocked(desktop.hostStatus).mockResolvedValue(host([{ id: "opencode", installed: true, loggedIn: false }]));
  await show();
  expect(status("opencode")).toContain("opencode auth login");
  expect(toggle("OpenCode").disabled).toBe(false);
});

it("offers the OpenCode installer when the CLI is missing", async () => {
  vi.mocked(desktop.hostStatus).mockResolvedValue(host([{ id: "opencode", installed: false }]));
  await show();
  expect(button(row("opencode"), "Get OpenCode")).toBeDefined();
  expect(button(container, "Refresh models")).toBeDefined();
  expect([toggle("OpenCode").getAttribute("aria-checked"), toggle("OpenCode").disabled]).toEqual(["false", true]);
});

it("switches OpenCode off and on without Claude Code, even when the host skips discovery while off", async () => {
  vi.mocked(desktop.hostStatus).mockResolvedValue(host([{ id: "opencode", installed: true, models: ["local/demo"] }]));
  await show();
  const use = toggle("OpenCode");
  expect([use.getAttribute("aria-checked"), use.disabled]).toEqual(["true", false]);
  await act(async () => use.click());
  expect(save).toHaveBeenCalledWith({ provider: "opencode", disabled: true });
  expect(status("opencode")).toBe("Off");
  expect([use.getAttribute("aria-checked"), use.disabled]).toEqual(["false", false]);
  expect(button(row("opencode"), "Get OpenCode")).toBeUndefined();

  let finish!: () => void;
  const apply = save.getMockImplementation()!;
  save.mockImplementationOnce(change => new Promise(resolve => { finish = () => resolve(apply(change)); }));
  await act(async () => use.click());
  expect(save).toHaveBeenLastCalledWith({ provider: "opencode", disabled: false });
  expect(use.getAttribute("aria-checked")).toBe("true");
  expect(button(row("opencode"), "Get OpenCode")).toBeUndefined();
  await act(async () => finish());
  expect(status("opencode")).toContain("1 model ready");
  expect(button(container, "Refresh models")).toBeDefined();
  expect(load).toHaveBeenCalledTimes(2);
});

it("keeps OpenCode off when turning it back on fails after reopening Settings", async () => {
  saved.opencode.disabled = true;
  vi.mocked(desktop.hostStatus).mockResolvedValue(host([{ id: "opencode", installed: false }]));
  save.mockRejectedValueOnce(new Error("Could not save"));
  await show();
  expect(status("opencode")).toBe("Off");
  await act(async () => toggle("OpenCode").click());
  expect(alert()).toBe("Could not save");
  expect(status("opencode")).toBe("Off");
  expect([toggle("OpenCode").getAttribute("aria-checked"), toggle("OpenCode").disabled]).toEqual(["false", false]);
});
