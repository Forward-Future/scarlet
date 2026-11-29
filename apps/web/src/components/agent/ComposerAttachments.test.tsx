// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachedFiles, MessageAttachments } from "./ComposerAttachments";
import { QueueInChat } from "../chat/QueueInChat";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  vi.restoreAllMocks();
});

describe("chat attachment image preview modal", () => {
  it("opens a modal preview when clicking an image thumbnail in chat and isolates clicks from parent rows", async () => {
    const parentClicked = vi.fn();
    await act(async () => {
      root.render(
        <div onClick={parentClicked}>
          <MessageAttachments
            projectId="prj_demo"
            attachments={[
              { id: "att_1", name: "Screenshot 1.png", size: 1024, mime: "image/png" },
              { id: "att_2", name: "notes.txt", size: 64, mime: "text/plain" },
            ]}
          />
        </div>,
      );
    });

    const items = Array.from(container.querySelectorAll<HTMLElement>(".unit-attachments .unit-attachment"));
    expect(items).toHaveLength(2);
    expect(items[0]!.tagName).toBe("BUTTON");
    expect(items[0]!.getAttribute("aria-label")).toBe("Preview Screenshot 1.png");
    expect(items[1]!.tagName).toBe("SPAN");

    await act(async () => { items[0]!.click(); });
    const dialog = document.querySelector<HTMLDialogElement>("dialog.image-preview-dialog[open]");
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector(".image-preview-title")?.textContent).toBe("Screenshot 1.png");
    expect(dialog!.querySelector<HTMLImageElement>(".image-preview-img")?.getAttribute("src")).toContain("/attachments/att_1");
    expect(dialog!.querySelector(".image-preview-nav")).toBeNull();

    // Interactions inside the modal must not bubble up to the parent chat row.
    parentClicked.mockClear();
    await act(async () => { dialog!.querySelector(".image-preview-img")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(parentClicked).not.toHaveBeenCalled();

    // Esc (native dialog cancel) closes the modal.
    await act(async () => { dialog!.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(document.querySelector("dialog.image-preview-dialog[open]")).toBeNull();
  });

  it("steps through multiple attached images with buttons and arrow keys", async () => {
    await act(async () => {
      root.render(
        <MessageAttachments
          projectId="prj_demo"
          attachments={[
            { id: "att_a", name: "first.png", size: 100, mime: "image/png" },
            { id: "att_mid", name: "clip.mp3", size: 200, mime: "audio/mpeg" },
            { id: "att_b", name: "second.jpg", size: 300, mime: "image/jpeg" },
          ]}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(".unit-attachment.is-previewable"));
    expect(buttons).toHaveLength(2);

    await act(async () => { buttons[0]!.click(); });
    const dialog = () => document.querySelector<HTMLDialogElement>("dialog.image-preview-dialog[open]")!;
    expect(dialog().querySelector(".image-preview-title")?.textContent).toBe("first.png");
    expect(dialog().querySelector(".image-preview-count")?.textContent).toBe("1 of 2");

    const next = dialog().querySelector<HTMLButtonElement>('button[aria-label="Next image"]')!;
    const prev = dialog().querySelector<HTMLButtonElement>('button[aria-label="Previous image"]')!;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);

    await act(async () => { next.click(); });
    expect(dialog().querySelector(".image-preview-title")?.textContent).toBe("second.jpg");
    expect(dialog().querySelector(".image-preview-count")?.textContent).toBe("2 of 2");
    expect(next.disabled).toBe(true);

    // ArrowLeft moves back to the first image.
    await act(async () => {
      dialog().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(dialog().querySelector(".image-preview-title")?.textContent).toBe("first.png");
    expect(dialog().querySelector(".image-preview-count")?.textContent).toBe("1 of 2");

    await act(async () => { dialog().querySelector<HTMLButtonElement>("[data-close]")!.click(); });
    expect(document.querySelector("dialog.image-preview-dialog[open]")).toBeNull();
  });

  it("opens a modal preview when clicking a staged image in the message box", async () => {
    const onRemove = vi.fn();
    await act(async () => {
      root.render(
        <AttachedFiles
          projectId="prj_demo"
          files={[
            { key: "k1", name: "reference.png", state: "ready", mime: "image/png", previewUrl: "blob:ref-1" },
            { key: "k2", name: "brief.pdf", state: "ready", mime: "application/pdf" },
          ]}
          onRemove={onRemove}
          onOpenMarked={vi.fn()}
          onRemoveMarked={vi.fn()}
        />,
      );
    });

    const previewBtn = container.querySelector<HTMLButtonElement>(".composer-file-preview")!;
    expect(previewBtn).not.toBeNull();
    expect(previewBtn.getAttribute("aria-label")).toBe("Preview reference.png");

    await act(async () => { previewBtn.click(); });
    const dialog = document.querySelector<HTMLDialogElement>("dialog.image-preview-dialog[open]");
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector<HTMLImageElement>(".image-preview-img")?.getAttribute("src")).toBe("blob:ref-1");

    await act(async () => { dialog!.querySelector<HTMLButtonElement>("[data-close]")!.click(); });
    expect(document.querySelector("dialog.image-preview-dialog[open]")).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("shows a fallback state when an image fails to load inside the modal", async () => {
    await act(async () => {
      root.render(
        <MessageAttachments
          projectId="prj_demo"
          attachments={[{ id: "att_bad", name: "broken.png", size: 100, mime: "image/png" }]}
        />,
      );
    });

    const thumb = container.querySelector<HTMLButtonElement>(".unit-attachment.is-previewable")!;
    await act(async () => { thumb.click(); });
    const dialog = document.querySelector<HTMLDialogElement>("dialog.image-preview-dialog[open]")!;
    const img = dialog.querySelector<HTMLImageElement>(".image-preview-img")!;
    await act(async () => { img.dispatchEvent(new Event("error")); });
    expect(dialog.querySelector(".image-preview-broken")?.textContent).toContain("Couldn’t load image.");
  });

  it("opens a modal preview from a queued message thumbnail without triggering reword", async () => {
    const onReword = vi.fn();
    await act(async () => {
      root.render(
        <QueueInChat
          projectId="prj_demo"
          items={[{
            id: "tsk_q1",
            text: "Match this title card",
            attachments: [{ id: "att_q", name: "title-card.png", size: 512, mime: "image/png" }],
          }]}
          onRemove={vi.fn()}
          onReword={onReword}
        />,
      );
    });

    const thumb = container.querySelector<HTMLButtonElement>(".queue-bubble .unit-attachment.is-previewable")!;
    expect(thumb).not.toBeNull();
    await act(async () => { thumb.click(); });
    expect(onReword).not.toHaveBeenCalled();
    const dialog = document.querySelector<HTMLDialogElement>("dialog.image-preview-dialog[open]");
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector(".image-preview-title")?.textContent).toBe("title-card.png");
    await act(async () => { dialog!.querySelector<HTMLButtonElement>("[data-close]")!.click(); });
    expect(document.querySelector("dialog.image-preview-dialog[open]")).toBeNull();
  });
});
