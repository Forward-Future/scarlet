// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { ScarletApiError } from "@scarlet/shared";
import { api } from "./client";
import { expandDroppedPaths } from "./expandMediaPaths";

afterEach(() => { vi.restoreAllMocks(); });

const stills = Array.from({ length: 1500 }, (_, i) => `/timelapse/${i}.jpg`);

it("adds every file of a drop larger than the engine takes at once, in order", async () => {
  const expand = vi.spyOn(api, "expandMediaPaths").mockImplementation(async paths => {
    if (paths.length > 1000) throw new ScarletApiError(400, "validation_error", "request validation failed");
    return { files: [...paths], folders: 0, emptyFolders: [] };
  });
  expect((await expandDroppedPaths(stills)).files).toEqual(stills);
  expect(expand.mock.calls.map(([paths]) => paths.length)).toEqual([1000, 500]);
});

it("keeps what a later part of a long drop says of its folders", async () => {
  const shoot = { path: "/Shoot", name: "Shoot" }, docs = { path: "/docs", name: "docs" };
  vi.spyOn(api, "expandMediaPaths").mockImplementation(async paths => paths.includes("/Shoot")
    // The folder also holds a file dropped by itself, which stays where it was dropped.
    ? { files: ["/Shoot/take.mp4", stills[0]!], folders: 2, emptyFolders: [docs], limitedFolders: [shoot],
      fileFolders: { "/Shoot/take.mp4": "Shoot", [stills[0]!]: "Shoot/timelapse" } }
    : { files: [...paths], folders: 0, emptyFolders: [] });
  expect(await expandDroppedPaths([...stills.slice(0, 1000), "/Shoot", "/docs"])).toEqual({
    files: [...stills.slice(0, 1000), "/Shoot/take.mp4"], folders: 2, emptyFolders: [docs], limitedFolders: [shoot],
    fileFolders: { "/Shoot/take.mp4": "Shoot" },
  });
});

it("says why when a later part of a long drop can't be read", async () => {
  vi.spyOn(api, "expandMediaPaths").mockImplementation(async paths => {
    if (paths.length < 1000) throw new ScarletApiError(403, "forbidden", "These files can’t be read.");
    return { files: [...paths], folders: 0, emptyFolders: [] };
  });
  await expect(expandDroppedPaths(stills)).rejects.toThrow("These files can’t be read.");
});
