// @vitest-environment happy-dom
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { expect, it } from "vitest";
import { remoteLibraryError } from "./RemoteLibraryVideos";

it("asks for an update only when the other computer's Scarlet has no list of its videos", () => {
  expect(remoteLibraryError(new ScarletApiError(404, "not_found", "no route for GET /api/storage/media"), "Mac Studio"))
    .toBe("Update Scarlet on Mac Studio to see its videos here.");
  expect(remoteLibraryError(new ScarletApiError(404, "not_found", "project not found"), "Mac Studio")).toBe("project not found");
});

it("uses folder wording while browsing and adds a macOS permission hint only when reported on timeout", () => {
  const timeout = new ScarletApiError(503, "video_folder_unavailable", "Timed out", { reason: "timeout" });
  const maybePermission = new ScarletApiError(503, "video_folder_unavailable", "Timed out", { reason: "timeout", mayNeedPermission: true });
  const denied = new ScarletApiError(409, "video_folder_permission", "Denied");
  expect(remoteLibraryError(timeout, "MacBook Pro")).toBe("The video folder on MacBook Pro didn’t respond in time.");
  expect(remoteLibraryError(timeout, "MacBook Pro", true)).toBe("This folder on MacBook Pro didn’t respond in time.");
  expect(remoteLibraryError(maybePermission, "MacBook Pro", true))
    .toBe("This folder on MacBook Pro didn’t respond in time. Check MacBook Pro in case macOS is waiting for permission to open it.");
  expect(remoteLibraryError(maybePermission, "MacBook Pro", true)).not.toMatch(/lock/i);
  expect(remoteLibraryError(denied, "MacBook Pro", true))
    .toBe("Scarlet needs permission to read this folder on MacBook Pro. Check folder access there.");
});
