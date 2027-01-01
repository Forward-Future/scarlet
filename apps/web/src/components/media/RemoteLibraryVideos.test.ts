// @vitest-environment happy-dom
import { ScarletApiError } from "@scarlet/shared/clientTransport";
import { expect, it } from "vitest";
import { remoteImportError, remoteLibraryError } from "./RemoteLibraryVideos";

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

it("names the computer that needs FFmpeg when an import there can’t open the video", () => {
  const video = { id: "v1", source: "folder" as const, importId: "i1", name: "Interview.mp4" };
  const said = (message: string) => remoteImportError(new ScarletApiError(400, "probe_failed", `ffprobe could not read the file: ${message}`), "Mac Studio", video).message;
  const named = "Install FFmpeg on Mac Studio in Settings > Media, then restart Scarlet there and try again.";
  expect(said("failed to start ffprobe: spawn ffprobe ENOENT. Click Install FFmpeg on the Projects screen or in Settings > Media. Then restart Scarlet and retry.")).toBe(named);
  expect(said("failed to start ffprobe: spawn ffprobe ENOENT. Install the FFmpeg package from your system’s package manager. Then restart Scarlet and retry.")).toBe(named);
  expect(said("The copy of FFprobe Scarlet found is too old to open videos (it’s from before 2016). Click Install FFmpeg on the Projects screen or in Settings > Media. Then restart Scarlet and try again.")).toBe(named);
  // Any other trouble with the file is said as that computer said it.
  expect(said("Interview.mp4: moov atom not found")).toBe("ffprobe could not read the file: Interview.mp4: moov atom not found");
});
