// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { Task } from "@scarlet/shared";
import { handedOffModel, workingModel } from "./workingModel";

const hosts = [{ online: true, agents: [
  { id: "gemini", modelLabels: { "gemini-3-pro": "Gemini 3 Pro", "gemini-4-neon": "Gemini 4 Neon" } },
  { id: "codex", modelLabels: { "gpt-6-astra-audio": "GPT-6 Astra Audio" } },
  { id: "claude", modelLabels: { "claude-opus-4-5": "Claude Opus 4.5" } },
] }] as unknown as Parameters<typeof workingModel>[3];
const request = { id: "t1", agent: "claude", model: "claude-opus-4-5", state: "running" } as Task;
const handOff = (state: Task["state"]) => ({ kind: "hand_off", agent: "gemini", model: "gemini-3-pro", state,
  context: { checksTaskId: "t1", handOff: { typeId: "b-roll", name: "B-roll", brief: "Find B-roll" } } }) as unknown as Task;
const hearing = (state: Task["state"]) => ({ kind: "listen_check", agent: "codex", model: "gpt-6-astra-audio", state,
  context: { checksTaskId: "t1", listenCheck: { mediaId: "m1", from: 0, to: 10, question: "Check" } } }) as unknown as Task;
const vision = (state: Task["state"]) => ({ kind: "listen_check", agent: "gemini", model: "gemini-4-neon", state,
  context: { checksTaskId: "t1", watchCheck: { version: "v1", from: 0, to: 60, question: "Check" } } }) as unknown as Task;

describe("workingModel", () => {
  it("names the Task models choice while a request has handed its work off", () => {
    expect(workingModel(request, [request], [handOff("running")], hosts)).toBe("B-roll · Gemini 3 Pro");
  });
  it("names the Hearing or Vision model while a helper check is running", () => {
    expect(workingModel(request, [request], [hearing("running")], hosts)).toBe("Hearing · GPT-6 Astra Audio");
    expect(workingModel(request, [request], [vision("running")], hosts)).toBe("Vision · Gemini 4 Neon");
  });
  it("names Image generation while an image_generate helper task is running", () => {
    const imgHosts = [{ online: true, agents: [{ id: "gemini", modelLabels: { "helper-a": "Helper A" } }] }] as unknown as Parameters<typeof workingModel>[3];
    const imageGen = { kind: "image_generate", agent: "gemini", model: "helper-a", state: "running",
      context: { checksTaskId: "t1", imageGenerate: { jobId: "img_1", prompt: "Icon" } } } as unknown as Task;
    expect(workingModel(request, [request], [imageGen], imgHosts)).toBe("Image generation · Nano Banana");
    expect(handedOffModel(request, [imageGen], imgHosts)).toBeUndefined();
  });
  it("names the request's own model otherwise, and nothing while it isn't at work", () => {
    expect(workingModel(request, [request], [handOff("done"), hearing("done")], hosts)).toBe("Claude Opus 4.5");
    expect(workingModel({ id: "t1", state: "queued" }, [request], [handOff("running")], hosts)).toBeUndefined();
  });
  it("returns only the short model name when actively handed off to a task model", () => {
    expect(handedOffModel(request, [handOff("running")], hosts)).toBe("Gemini 3 Pro");
    expect(handedOffModel(request, [hearing("running")], hosts)).toBeUndefined();
    expect(handedOffModel(request, [handOff("done")], hosts)).toBeUndefined();
    expect(handedOffModel({ id: "t1", state: "queued" }, [handOff("running")], hosts)).toBeUndefined();
  });
});
