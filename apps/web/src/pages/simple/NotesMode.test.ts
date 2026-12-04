// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { buildDb } from "../../lib/mock/fixtures";
import { notesByFile } from "./NotesMode";

it("groups open raw notes by file and orders ties as written without changing the project list", () => {
  const base = { ...buildDb().notes[0]!, state: "open" as const, mediaId: "camera", time: 5 };
  const first = { ...base, id: "first" };
  const early = { ...base, id: "early", time: 1 };
  const tied = { ...base, id: "tied" };
  const audio = { ...base, id: "audio", mediaId: "mic" };
  const notes = Object.freeze([first, audio, tied, early,
    { ...base, id: "closed", state: "resolved" as const }, { ...base, id: "timeline", mediaId: undefined }]);
  expect(notesByFile(notes)).toEqual(new Map([["camera", [early, first, tied]], ["mic", [audio]]]));
});
