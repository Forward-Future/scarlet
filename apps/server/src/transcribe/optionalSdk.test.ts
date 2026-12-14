import { expect, it, vi } from "vitest";

const load = vi.hoisted(() => vi.fn(() => ({})));
vi.mock("@elevenlabs/elevenlabs-js", load);

it("does not initialize the ElevenLabs SDK to register recording and dictation support", async () => {
  await Promise.all([import("./elevenlabs.js"), import("./liveDictation.js")]);
  expect(load).not.toHaveBeenCalled();
});
