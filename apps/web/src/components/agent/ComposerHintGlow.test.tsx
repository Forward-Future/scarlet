// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerHintGlow } from "./ComposerHintGlow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockCanvasContext() {
  const clearRect = vi.fn();
  const drawImage = vi.fn();
  const putImageData = vi.fn();
  const setTransform = vi.fn();
  const createImageData = vi.fn((w: number, h: number) => ({
    width: w,
    height: h,
    data: new Uint8ClampedArray(w * h * 4),
  }));
  const ctx = {
    clearRect,
    drawImage,
    putImageData,
    setTransform,
    createImageData,
    globalAlpha: 1,
  };
  return { ctx, clearRect, drawImage, putImageData, setTransform };
}

describe("ComposerHintGlow", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("clears the full canvas every frame, stamps the glow along the box edge, and stops cleanly on unmount", () => {
    const { ctx, clearRect, drawImage, putImageData } = mockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 364, height: 66, top: 0, left: 0, right: 364, bottom: 66, x: 0, y: 0, toJSON: () => ({}),
    });
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);

    let nextId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    });

    act(() => root.render(<ComposerHintGlow />));
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(1);

    const [firstId, firstCb] = [...frames.entries()][0]!;
    frames.delete(firstId);
    firstCb(1000);

    expect(clearRect).toHaveBeenCalledWith(0, 0, 364, 66);
    expect(drawImage.mock.calls.length).toBeGreaterThan(20);
    expect(frames.size).toBe(1);

    const [pendingId] = [...frames.keys()];
    act(() => root.unmount());
    expect(cancelSpy).toHaveBeenCalledWith(pendingId);
  });

  it("skips animation frames when reduced motion is enabled", () => {
    const { ctx, drawImage } = mockCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");

    act(() => root.render(<ComposerHintGlow />));
    expect(rafSpy).not.toHaveBeenCalled();
    expect(drawImage).not.toHaveBeenCalled();
  });
});
