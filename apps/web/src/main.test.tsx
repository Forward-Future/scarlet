// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const { info, loadEditor, log, render, saveEditorModel, saveShortcuts } = vi.hoisted(() => ({
  info: vi.fn(),
  loadEditor: vi.fn(),
  log: vi.fn(async () => {}),
  render: vi.fn(),
  saveEditorModel: vi.fn(async () => {}),
  saveShortcuts: vi.fn(async () => {}),
}));

vi.mock("./lib/desktop", async (original) => ({
  ...await original<typeof import("./lib/desktop")>(),
  desktop: { info, log, saveEditorModel, saveShortcuts },
}));
vi.mock("./App", () => { loadEditor(); return { App: () => null }; });
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render }) }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  document.body.innerHTML = '<div id="root"></div>';
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it("keeps the editor unloaded when a browser opens a project with a legacy launch token", async () => {
  window.history.replaceState({}, "", "/p/prj_demo#token=test-token");
  await import("./main");
  expect(document.body.textContent).toContain("desktop app");
  expect(info).not.toHaveBeenCalled();
  expect(loadEditor).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
});

/** Each page shares the same report form, including the opening screen. */
const shown = () => render.mock.calls.map(([element]) => element as ReactElement<{ children: [ReactElement, ReactElement] }>);
const startupScreen = async () => (await import("./components/shell/BootSplash")).BootSplash;

it("shows the startup screen while the native handshake is still to come, with the editor unloaded", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  info.mockReturnValueOnce(new Promise(() => {}));
  // Recovery and update controls must not pull the editor or the full release history into startup.
  const loaded = vi.fn();
  vi.doMock("./stores/auth", () => { loaded("auth"); return {}; });
  vi.doMock("./lib/changelog", () => { loaded("changelog"); return {}; });
  vi.doMock("./lib/client", () => { loaded("client"); return {}; });
  try {
    await import("./main");
    const Startup = await startupScreen();
    expect(shown().map(element => element.props.children[0].type)).toEqual([Startup]);
    expect(loadEditor).not.toHaveBeenCalled();
    expect(loaded).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock("./stores/auth");
    vi.doUnmock("./lib/changelog");
    vi.doUnmock("./lib/client");
  }
});

it("opens a report during startup, keeps its draft in the editor and works over a focused dialog", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  info.mockResolvedValueOnce({ platform: "windows" });
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await vi.importActual<typeof import("react-dom/client")>("react-dom/client");
  const root = createRoot(container);
  try {
    await import("./main");
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    const { desktop } = await import("./lib/desktop");
    const onReportProblem = vi.fn(async () => () => {});
    Object.assign(desktop, { onReportProblem });
    const press = async (target: HTMLElement, init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key: "B", shiftKey: true, bubbles: true, cancelable: true, ...init });
      await act(async () => { target.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const [startup, editor] = shown();
    await act(async () => root.render(startup));
    expect(await press(container, { ctrlKey: true, repeat: true })).toBe(true);
    // A Russian keyboard types И on the same key.
    expect(await press(container, { ctrlKey: true, key: "И", code: "KeyB", repeat: true })).toBe(true);
    expect(await press(container, { ctrlKey: true, shiftKey: false })).toBe(false);
    expect(await press(container, { ctrlKey: true, altKey: true })).toBe(false);
    expect(await press(container, { ctrlKey: true, metaKey: true })).toBe(false);
    expect(await press(container, { ctrlKey: true, isComposing: true })).toBe(false);
    expect(container.querySelector("dialog")).toBeNull();
    expect(await press(container, { ctrlKey: true })).toBe(true);
    const field = container.querySelector<HTMLTextAreaElement>("dialog[open] textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Opening took a while");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const logs = container.querySelector<HTMLInputElement>('dialog input[type="checkbox"]')!;
    await act(async () => logs.click());
    await act(async () => root.render(editor));
    expect(onReportProblem).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLInputElement>('dialog input[type="checkbox"]')?.checked).toBe(false);
    expect(container.querySelector("dialog[open] textarea")).toBe(field);
    expect(field.value).toBe("Opening took a while");
    await act(async () => container.querySelector<HTMLButtonElement>("dialog [aria-label=Close]")!.click());

    const other = document.createElement("dialog");
    const input = document.createElement("input");
    other.append(input);
    container.append(other);
    other.showModal();
    input.focus();
    const typed = vi.fn();
    input.addEventListener("keydown", typed);
    expect(await press(input, { metaKey: true, key: "b" })).toBe(true);
    expect(typed).not.toHaveBeenCalled();
    expect(container.querySelector("dialog[open] textarea")).toBeTruthy();
    expect(other.open).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("requires a successful native handshake before loading even a demo", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  info.mockRejectedValueOnce(new Error("Native bridge unavailable"));
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await import("./main");
    // The recovery screen, with the report's form beside it.
    await vi.waitFor(() => expect(render).toHaveBeenCalledWith(expect.objectContaining({
      props: { children: [
        expect.objectContaining({ props: expect.objectContaining({ title: "Scarlet couldn’t start", detail: expect.stringContaining("Native bridge unavailable") }) }),
        expect.anything(),
      ] },
    })), { timeout: 10_000 });
    expect(loadEditor).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith([expect.stringContaining("startup-failed name=Error")], "error");
  } finally {
    consoleError.mockRestore();
  }
});

it("opens Add details from the screen a failed start leaves, after its report is sent", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  info.mockRejectedValueOnce(new Error("Native bridge unavailable"));
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const container = document.createElement("div");
  document.body.append(container);
  // The window's root is a stand-in here, so what main asked it to show is drawn by a real one.
  const { createRoot } = await vi.importActual<typeof import("react-dom/client")>("react-dom/client");
  const root = createRoot(container);
  try {
    await import("./main");
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    const { desktop } = await import("./lib/desktop");
    Object.assign(desktop, {
      sendProblemReport: vi.fn(async () => ({ id: "rep_1", reference: "AAAA-BBBB" })),
      onReportProblem: vi.fn(async () => () => {}),
    });
    await act(async () => root.render(shown().at(-1) as ReactElement));
    const press = (text: string) => act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === text)!.click());
    expect(container.textContent).toContain("Scarlet couldn’t start");
    await press("Report a problem");
    expect(container.textContent).toContain("Report sent");
    await press("Add details");
    const form = container.querySelector("dialog[open]");
    expect(form?.textContent).toContain("What were you doing when it happened?");
    expect(form?.textContent).toContain("Report AAAA-BBBB · sent");
    // The shortcut must not replace a note in progress with a new report.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "B", ctrlKey: true, shiftKey: true }));
    });
    expect(container.querySelector("dialog[open]")?.textContent).toContain("Report AAAA-BBBB · sent");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    consoleError.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("keeps the editor unloaded on unsupported native platforms", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  info.mockResolvedValueOnce({ platform: "android" });
  await import("./main");
  await vi.waitFor(() => expect(render).toHaveBeenLastCalledWith(expect.stringContaining("desktop app")), { timeout: 10_000 });
  expect(loadEditor).not.toHaveBeenCalled();
});

it.each(["macos", "windows", "linux"])("opens the editor inside the %s app", async (platform) => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  info.mockResolvedValueOnce({ platform });
  await import("./main");
  // The startup screen first, then the editor in its place.
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2), { timeout: 10_000 });
  const Startup = await startupScreen();
  expect(shown().map(element => element.props.children[0].type === Startup)).toEqual([true, false]);
  // A failed start shows two screens too, the startup screen and then the recovery one. Only it logs an error.
  expect(log).not.toHaveBeenCalledWith(expect.anything(), "error");
});

it("loads this installation's custom model lists from the native bridge", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  const { useHostsStore } = await import("./stores/hosts");
  info.mockResolvedValueOnce({ platform: "windows", customOpenaiModels: ["local-test"], customClaudeModels: ["claude-early-test"] });
  await import("./main");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2), { timeout: 10_000 });
  expect(log).not.toHaveBeenCalledWith(expect.anything(), "error");
  expect(useHostsStore.getState().customOpenaiModels).toEqual(["local-test"]);
  expect(useHostsStore.getState().customClaudeModels).toEqual(["claude-early-test"]);
});

it("restores the desktop model ahead of a different WebView's old pick and the engine default", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  localStorage.setItem("scarlet.agent", JSON.stringify({ agent: "claude", model: "opus" }));
  const editorModel = { agent: "codex", model: "local-test", effort: "high", serviceTier: "priority" };
  info.mockResolvedValueOnce({ platform: "macos", editorModel });
  await import("./main");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2), { timeout: 10_000 });
  const { useUiStore } = await import("./stores/ui");
  expect(useUiStore.getState().agent).toEqual(editorModel);
  useUiStore.getState().setDefaultAgent("gemini");
  expect(useUiStore.getState().agent).toEqual(editorModel);
  expect(saveEditorModel).not.toHaveBeenCalled();
});

it("migrates a previous WebView pick, including its legacy speed setting", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  localStorage.setItem("scarlet.agent", JSON.stringify({ agent: "codex", model: "gpt-6.1-sol", effort: "high", fast: true }));
  info.mockResolvedValueOnce({ platform: "windows", editorModel: null });
  await import("./main");
  await vi.waitFor(() => expect(saveEditorModel).toHaveBeenCalledExactlyOnceWith({
    agent: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: "fast",
  }), { timeout: 10_000 });
  const { useUiStore } = await import("./stores/ui");
  expect(useUiStore.getState().agent).toMatchObject({ agent: "codex", model: "gpt-6.1-sol", serviceTier: "fast" });
});

it("restores keyboard shortcuts from the desktop app ahead of this WebView's copy", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  localStorage.setItem("scarlet.shortcuts.v1", JSON.stringify({ preset: "jkl", overrides: {} }));
  info.mockResolvedValueOnce({ platform: "macos", shortcuts: { preset: "default", overrides: { keep: "G" }, customPresets: [] } });
  await import("./main");
  await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2), { timeout: 10_000 });
  const { useShortcutsStore } = await import("./stores/shortcuts");
  expect(useShortcutsStore.getState()).toMatchObject({ preset: "default", bindings: { keep: "G" } });
  expect(saveShortcuts).not.toHaveBeenCalled();
});

it("hands shortcuts saved by an earlier version to the desktop app", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  localStorage.setItem("scarlet.shortcuts.v1", JSON.stringify({ preset: "jkl", overrides: { keep: "G" } }));
  info.mockResolvedValueOnce({ platform: "macos", shortcuts: null });
  await import("./main");
  await vi.waitFor(() => expect(saveShortcuts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ preset: "jkl", overrides: { keep: "G" } })), { timeout: 10_000 });
});
