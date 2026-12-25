import { describe, expect, it } from "vitest";
import { REVIEW_TASK_ID } from "./taskModels.js";
import type { AgentHost } from "./agents.js";
import {
  blockingSelectedModelIssues,
  formatComputerProvidersLine,
  inspectSelectedModels,
  summarizeComputerProviders,
} from "./modelStatus.js";

function studioHost(overrides?: Partial<AgentHost>): AgentHost {
  return {
    id: "hst_studio",
    userId: "usr_local",
    name: "Mac Studio (desktop)",
    platform: "darwin",
    online: true,
    agents: [
      {
        id: "claude",
        installed: true,
        loggedIn: true,
        model: "claude-opus-4-6",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        modelLabels: { "claude-opus-4-6": "Claude Opus 4.6" },
      },
      {
        id: "codex",
        installed: true,
        loggedIn: true,
        model: "gpt-5.4",
        models: ["gpt-5.4"],
      },
      {
        id: "gemini",
        installed: true,
        loggedIn: false,
        models: [],
      },
    ],
    ...overrides,
  };
}

describe("summarizeComputerProviders", () => {
  it("distinguishes signed-in, signed-out, and not-installed providers on a scanned online host", () => {
    const summary = summarizeComputerProviders([
      studioHost({
        agents: [
          { id: "claude", installed: true, loggedIn: true, models: ["claude-opus-4-6"] },
          { id: "codex", installed: false, loggedIn: false, models: [] },
          { id: "gemini", installed: true, loggedIn: false, models: [] },
        ],
      }),
    ]);
    expect(summary.hasScannedOnlineHost).toBe(true);
    expect(summary.signedInProviders.map((p) => p.id)).toEqual(["claude"]);
    expect(summary.signedOutProviders.map((p) => p.id)).toEqual(["gemini"]);
    expect(summary.providers.find((p) => p.id === "codex")?.status).toBe("not_installed");
    expect(formatComputerProvidersLine(summary.providers)).toEqual({
      signedInText: "Claude Code",
      signedOutText: "Gemini signed out",
      hasWarning: true,
    });
  });

  it("reports hasScannedOnlineHost=false when online hosts have not scanned agents yet", () => {
    const summary = summarizeComputerProviders([studioHost({ agents: [] })]);
    expect(summary.hasScannedOnlineHost).toBe(false);
  });
});

describe("inspectSelectedModels", () => {
  it("leaves an offline reviewer to the automatic check without blocking the edit", () => {
    const report = inspectSelectedModels({
      hosts: [studioHost()],
      main: { agent: "claude" },
      settings: { taskModels: [{ id: REVIEW_TASK_ID, name: "Review", description: "", model: "gemini:reviewer" }] },
    });
    expect(report.explicitHelperIssues).toEqual([]);
  });

  it("flags explicitly selected Vision and Editing task models when Gemini is signed out on a linked computer", () => {
    const report = inspectSelectedModels({
      hosts: [studioHost()],
      main: { agent: "claude", model: "claude-opus-4-6" },
      settings: {
        watching: "gemini:gemini-4-neon",
        listening: "auto",
        taskModels: [
          { id: "motion-graphics", name: "Motion graphics", description: "Titles", model: "gemini:gemini-4-neon" },
        ],
      },
      computerName: "Mac Studio",
    });

    expect(report.mainIssue).toBeUndefined();
    expect(report.explicitHelperIssues).toHaveLength(2);
    expect(report.explicitHelperIssues.find((i) => i.role === "vision")).toMatchObject({
      agent: "gemini",
      model: "gemini-4-neon",
      explicit: true,
      reason: "signed_out",
      message: "Gemini is signed out on Mac Studio, so Vision (gemini-4-neon) can’t run.",
      shortStatus: "Signed out on Mac Studio",
    });
    expect(report.explicitHelperIssues.find((i) => i.role === "task")).toMatchObject({
      roleLabel: "Motion graphics",
      agent: "gemini",
      explicit: true,
      reason: "signed_out",
      message: "Gemini is signed out on Mac Studio, so Motion graphics (gemini-4-neon) can’t run.",
    });
    // Hearing is "auto" and Gemini is signed out -> surfaced as an active auto warning, not a blocking explicit error.
    expect(report.autoHelperWarnings).toHaveLength(1);
    expect(report.autoHelperWarnings[0]).toMatchObject({
      role: "hearing",
      explicit: false,
      reason: "signed_out",
      message: "Gemini is signed out on Mac Studio, so Hearing isn’t available.",
    });
    // Only the explicit Vision issue blocks silent submission (not auto Hearing or unrelated Motion graphics).
    expect(blockingSelectedModelIssues(report).map((i) => i.role)).toEqual(["vision"]);
  });

  it("flags an unavailable main model with the exact provider and computer name", () => {
    const report = inspectSelectedModels({
      hosts: [studioHost()],
      main: { agent: "gemini", model: "gemini-4-neon" },
      settings: { watching: "auto", listening: "auto", taskModels: [] },
      computerName: "Mac Studio",
    });
    expect(report.mainIssue).toMatchObject({
      role: "main",
      agent: "gemini",
      reason: "signed_out",
      message: "Gemini is signed out on Mac Studio.",
    });
    expect(blockingSelectedModelIssues(report).map((i) => i.role)).toEqual(["main"]);
  });

  it("stays silent when no online host has scanned yet", () => {
    const report = inspectSelectedModels({
      hosts: [studioHost({ agents: [] })],
      main: { agent: "claude", model: "claude-opus-4-6" },
      settings: { watching: "gemini:gemini-4-neon", listening: "auto", taskModels: [] },
      computerName: "Mac Studio",
    });
    expect(report.hasScannedOnlineHost).toBe(false);
    expect(report.explicitHelperIssues).toEqual([]);
    expect(blockingSelectedModelIssues(report)).toEqual([]);
  });

  it("does not flag Vision or Hearing as active issues when the main model watches and hears itself", () => {
    const report = inspectSelectedModels({
      hosts: [
        studioHost({
          agents: [
            { id: "gemini", installed: true, loggedIn: true, model: "gemini-4-neon", models: ["gemini-4-neon"] },
          ],
        }),
      ],
      main: { agent: "gemini", model: "gemini-4-neon" },
      settings: { watching: "gemini:gemini-4-carbon", listening: "gemini:gemini-4-carbon", taskModels: [] },
      computerName: "Mac Studio",
    });
    expect(report.mainIssue).toBeUndefined();
    expect(report.activeHelperIssues).toEqual([]);
    expect(blockingSelectedModelIssues(report)).toEqual([]);
  });

  it("checks imageGeneration without blocking ordinary edit submission", () => {
    const signedOutReport = inspectSelectedModels({
      hosts: [
        studioHost({
          agents: [
            { id: "claude", installed: true, loggedIn: true, model: "editor-a", models: ["editor-a"] },
            { id: "gemini", installed: true, loggedIn: false, models: [] },
          ],
        }),
      ],
      main: { agent: "claude", model: "editor-a" },
      settings: { watching: "off", listening: "off", imageGeneration: "auto", taskModels: [] },
      computerName: "Mac Studio",
    });
    expect(signedOutReport.autoHelperWarnings).toContainEqual(expect.objectContaining({
      role: "imageGeneration",
      agent: "gemini",
      reason: "signed_out",
      explicit: false,
    }));
    expect(signedOutReport.activeHelperIssues).toEqual([]);
    expect(blockingSelectedModelIssues(signedOutReport)).toEqual([]);

    const explicitReport = inspectSelectedModels({
      hosts: [
        studioHost({
          agents: [
            { id: "claude", installed: true, loggedIn: true, model: "editor-a", models: ["editor-a"] },
            { id: "gemini", installed: true, loggedIn: false, models: [] },
          ],
        }),
      ],
      main: { agent: "claude", model: "editor-a" },
      settings: { watching: "off", listening: "off", imageGeneration: "gemini:helper-a", taskModels: [] },
      computerName: "Mac Studio",
    });
    expect(explicitReport.explicitHelperIssues).toContainEqual(expect.objectContaining({
      role: "imageGeneration",
      agent: "gemini",
      model: "helper-a",
      modelLabel: "Nano Banana",
      reason: "signed_out",
      explicit: true,
    }));
    expect(blockingSelectedModelIssues(explicitReport)).toEqual([]);

    const offReport = inspectSelectedModels({
      hosts: [
        studioHost({
          agents: [
            { id: "claude", installed: true, loggedIn: true, model: "editor-a", models: ["editor-a"] },
            { id: "gemini", installed: true, loggedIn: false, models: [] },
          ],
        }),
      ],
      main: { agent: "claude", model: "editor-a" },
      settings: { watching: "off", listening: "off", imageGeneration: "off", taskModels: [] },
      computerName: "Mac Studio",
    });
    expect(offReport.autoHelperWarnings).toEqual([]);
    expect(offReport.explicitHelperIssues).toEqual([]);
  });

  it("generates images with a signed-in Codex, and names Gemini first when both are signed out", () => {
    const report = (codexSignedIn: boolean) => inspectSelectedModels({
      hosts: [
        studioHost({
          agents: [
            { id: "claude", installed: true, loggedIn: true, model: "editor-a", models: ["editor-a"] },
            { id: "codex", installed: true, loggedIn: codexSignedIn, models: codexSignedIn ? ["runner-a"] : [] },
            { id: "gemini", installed: true, loggedIn: false, models: [] },
          ],
        }),
      ],
      main: { agent: "claude", model: "editor-a" },
      settings: { watching: "off", listening: "off", imageGeneration: "auto", taskModels: [] },
      computerName: "Mac Studio",
    });
    expect(report(true).autoHelperWarnings.filter(i => i.role === "imageGeneration")).toEqual([]);
    expect(report(false).autoHelperWarnings.filter(i => i.role === "imageGeneration")).toEqual([
      expect.objectContaining({ agent: "gemini", reason: "signed_out" }),
    ]);
  });
});
