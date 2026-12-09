// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { attachmentUrl, clearAttachmentPreviews, rememberAttachmentPreview } from "./attachmentKinds";

afterEach(() => {
  clearAttachmentPreviews("one");
  clearAttachmentPreviews("two");
  vi.restoreAllMocks();
});

it("evicts old chat pictures and frees only the closed project's remaining previews", () => {
  const release = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  for (let i = 0; i < 21; i++) rememberAttachmentPreview("one", `file-${i}`, `blob:photo-${i}`);
  expect(release).toHaveBeenCalledExactlyOnceWith("blob:photo-0");
  expect(attachmentUrl("one", "file-0")).toContain("/projects/one/attachments/file-0");
  expect(attachmentUrl("one", "file-20")).toBe("blob:photo-20");
  rememberAttachmentPreview("two", "other", "blob:other");
  clearAttachmentPreviews("one");
  expect(release).toHaveBeenCalledTimes(21);
  expect(attachmentUrl("two", "other")).toBe("blob:other");
});
