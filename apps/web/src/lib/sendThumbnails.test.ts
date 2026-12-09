// @vitest-environment happy-dom
import type { FileSend } from "@scarlet/shared";
import { afterEach, expect, it, vi } from "vitest";
import * as client from "./client";
import { sendItemCanPreview, sendItemFrameUrl, sendPosterUrls } from "./sendThumbnails";

afterEach(() => {
  vi.restoreAllMocks();
});

it("identifies visual local items and skips audio files and links", () => {
  expect(sendItemCanPreview("2026-12-03 10-20-31.mp4")).toBe(true);
  expect(sendItemCanPreview("CLIP.MOV")).toBe(true);
  expect(sendItemCanPreview("cover.png")).toBe(true);
  expect(sendItemCanPreview("voice.wav")).toBe(false);
  expect(sendItemCanPreview("music.MP3")).toBe(false);
  expect(sendItemCanPreview("https://example.com/video.mp4")).toBe(false);
  expect(sendItemCanPreview("")).toBe(false);
});

it("builds local send thumbnail URLs using fileUrl or url + token fallback", () => {
  vi.spyOn(client, "localApi").mockReturnValue({
    fileUrl: (path: string, params?: Record<string, unknown>) => `local:${path}?w=${params?.w}`,
  } as never);
  expect(sendItemFrameUrl("send_1", 2, 640)).toBe("local:/devices/sends/send_1/items/2/frame?w=640");

  vi.spyOn(client, "localApi").mockReturnValue({
    url: (path: string) => `http://127.0.0.1:4000/api${path}`,
    token: "tok",
  } as never);
  expect(sendItemFrameUrl("send_1", 0, 480)).toBe("http://127.0.0.1:4000/api/devices/sends/send_1/items/0/frame?token=tok&w=480");
});

it("orders video send thumbnails ahead of stills, skips audio and links, and handles sends without items", () => {
  vi.spyOn(client, "localApi").mockReturnValue({
    fileUrl: (path: string, params?: Record<string, unknown>) => `${path}?w=${params?.w}`,
  } as never);
  const sends: FileSend[] = [
    {
      id: "s1", projectId: "p1", destination: "d1", state: "sending", name: "voice.wav", file: 1, files: 4, sent: 10, total: 100,
      items: [
        { name: "voice.wav", size: 10, sent: 10, state: "sending" },
        { name: "thumb.jpg", size: 20, sent: 0, state: "queued" },
        { name: "https://example.com/a.mp4", size: 0, sent: 0, state: "queued" },
        { name: "interview.mp4", size: 70, sent: 0, state: "queued" },
      ],
    },
    {
      id: "s2", projectId: "p1", destination: "d1", state: "paused", name: "broll.mov", file: 2, files: 2, sent: 5, total: 50,
    },
  ];
  expect(sendPosterUrls(sends, 480)).toEqual([
    "/devices/sends/s1/items/3/frame?w=480",
    "/devices/sends/s2/items/1/frame?w=480",
    "/devices/sends/s1/items/1/frame?w=480",
  ]);
  expect(sendPosterUrls(undefined)).toEqual([]);
  expect(sendPosterUrls([{ ...sends[0]!, source: "studio" }])).toEqual([]);
});
