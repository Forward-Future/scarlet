// @vitest-environment happy-dom
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { expect, it } from "vitest";
import { remoteLibraryError } from "./RemoteLibraryVideos";

it("asks for an update only when the other computer's Scarlet has no list of its videos", () => {
  expect(remoteLibraryError(new ScarletApiError(404, "not_found", "no route for GET /api/storage/media"), "Mac Studio"))
    .toBe("Update Scarlet on Mac Studio to see its videos here.");
  expect(remoteLibraryError(new ScarletApiError(404, "not_found", "project not found"), "Mac Studio")).toBe("project not found");
});
