// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentHost } from "@scarlet/shared";
import { useHostsStore } from "../../stores/hosts";
import { RemoteProvidersView } from "./RemoteProvidersView";

let root: Root;
let el: HTMLDivElement;

const STUDIO_HOST: AgentHost = {
  id: "hst_studio",
  userId: "usr_local",
  name: "Mac Studio (desktop)",
  platform: "darwin",
  lastSeenAt: "2026-12-06T00:00:00Z",
  online: true,
  agents: [
    {
      id: "claude",
      installed: true,
      loggedIn: true,
      model: "claude-opus-4-6",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      modelLabels: { "claude-opus-4-6": "Claude Opus 4.6", "claude-sonnet-4-6": "Claude Sonnet 4.6" },
    },
    {
      id: "codex",
      installed: true,
      loggedIn: true,
      model: "gpt-5.4",
      models: ["gpt-5.4"],
      modelLabels: { "gpt-5.4": "GPT-5.4" },
    },
    {
      id: "gemini",
      installed: true,
      loggedIn: false,
      models: [],
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  useHostsStore.setState({
    hosts: [STUDIO_HOST],
    status: "ready",
    error: null,
    modelSettings: {
      watching: "gemini:gemini-4-neon",
      listening: "auto",
      taskModels: [
        { id: "motion-graphics", name: "Motion graphics", description: "Titles", model: "gemini:gemini-4-neon" },
      ],
    },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  useHostsStore.setState({ hosts: [], status: "idle", error: null, modelSettings: null });
  vi.restoreAllMocks();
});

describe("RemoteProvidersView", () => {
  it("shows Mac Studio provider statuses and affected Vision / Hearing / Editing task models", async () => {
    await act(async () => {
      root.render(<RemoteProvidersView computerName="Mac Studio" device={{ name: "Mac Studio", kind: "desktop" }} />);
    });

    const text = el.textContent ?? "";
    expect(text).toContain("Running on Mac Studio");
    expect(text).toContain("Claude Code");
    expect(text).toContain("Codex");
    expect(text).toContain("Gemini");
    expect(text).toContain("Signed out on Mac Studio");
    expect(text).toContain("Affects: Vision (gemini-4-neon), Motion graphics (gemini-4-neon), Hearing");
    expect(text).toContain("gemini-4-neon · Signed out");
    expect(el.querySelector('[data-remote-provider="gemini"]')?.getAttribute("data-provider-status")).toBe("signed_out");
    expect(el.querySelector('[data-remote-provider="claude"]')?.getAttribute("data-provider-status")).toBe("signed_in");
  });

  it("refreshes the linked computer's hosts when Refresh is clicked", async () => {
    const loadSpy = vi.spyOn(useHostsStore.getState(), "load").mockResolvedValue();
    await act(async () => {
      root.render(<RemoteProvidersView computerName="Mac Studio" />);
    });

    const btn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Refresh"));
    expect(btn).toBeTruthy();
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
  });
});
