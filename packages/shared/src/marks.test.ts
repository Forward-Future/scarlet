import { describe, expect, it, vi } from "vitest";
import {
  EditorMarkedFrame,
  EditorMarksState,
  ScarletApiError,
  ScarletClient,
  UpdateEditorMarksRequest,
  WsEvent,
} from "./index.js";

const boxMark = { kind: "box" as const, box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } };
const pointMark = { kind: "point" as const, box: { x: 0.5, y: 0.5, w: 0, h: 0 } };
const drawMark = {
  kind: "draw" as const,
  box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
  points: [[0.1, 0.1], [0.2, 0.2], [0.3, 0.3]] as [number, number][],
};

describe("EditorMarkedFrame", () => {
  it("accepts 1 to 20 marks with version or mediaId", () => {
    expect(EditorMarkedFrame.parse({ time: 4.5, version: "ver_1", marks: [boxMark, pointMark, drawMark] })).toEqual({
      time: 4.5,
      version: "ver_1",
      marks: [boxMark, pointMark, drawMark],
    });
    expect(EditorMarkedFrame.safeParse({
      time: 0,
      mediaId: "med_1",
      marks: Array.from({ length: 20 }, () => pointMark),
    }).success).toBe(true);
  });

  it("rejects empty marks, more than 20 marks, or out-of-bounds box values", () => {
    expect(EditorMarkedFrame.safeParse({ time: 1, marks: [] }).success).toBe(false);
    expect(EditorMarkedFrame.safeParse({ time: 1, marks: Array.from({ length: 21 }, () => pointMark) }).success).toBe(false);
    expect(EditorMarkedFrame.safeParse({ time: 1, marks: [{ kind: "box", box: { x: -0.1, y: 0, w: 0.2, h: 0.2 } }] }).success).toBe(false);
  });
});

describe("EditorMarksState", () => {
  it("accepts cleared state and populated state with updatedAt", () => {
    expect(EditorMarksState.parse({ markedFrame: null, position: null, selectedRange: null })).toEqual({
      markedFrame: null,
      position: null,
      selectedRange: null,
    });

    const full = {
      markedFrame: { time: 12.25, version: "ver_2", marks: [boxMark] },
      position: { version: "ver_2", time: 12.25 },
      selectedRange: { version: "ver_2", start: 10, end: 15.5 },
      updatedAt: "2026-11-29T08:50:00.000Z",
    };
    expect(EditorMarksState.parse(full)).toEqual(full);
  });

  it("rejects missing required nullable keys or invalid updatedAt", () => {
    expect(EditorMarksState.safeParse({ markedFrame: null, position: null }).success).toBe(false);
    expect(EditorMarksState.safeParse({
      markedFrame: null,
      position: null,
      selectedRange: null,
      updatedAt: "not-a-datetime",
    }).success).toBe(false);
  });
});

describe("UpdateEditorMarksRequest", () => {
  it("supports omitted (keep), null (clear), and object (set) per field", () => {
    expect(UpdateEditorMarksRequest.parse({})).toEqual({});
    expect(UpdateEditorMarksRequest.parse({ markedFrame: null, selectedRange: null })).toEqual({
      markedFrame: null,
      selectedRange: null,
    });
    expect(UpdateEditorMarksRequest.parse({
      position: { mediaId: "med_1", time: 3.5 },
      selectedRange: { mediaId: "med_1", start: 2, end: 5 },
    })).toEqual({
      position: { mediaId: "med_1", time: 3.5 },
      selectedRange: { mediaId: "med_1", start: 2, end: 5 },
    });
  });

  it("rejects invalid nested marks", () => {
    expect(UpdateEditorMarksRequest.safeParse({ markedFrame: { time: 1, marks: [] } }).success).toBe(false);
  });
});

describe("WsEvent marks.updated", () => {
  it("parses valid marks.updated events and rejects malformed ones", () => {
    const event = {
      type: "marks.updated",
      projectId: "prj_1",
      marks: {
        markedFrame: { time: 2.5, version: "ver_1", marks: [pointMark] },
        position: { version: "ver_1", time: 2.5 },
        selectedRange: null,
        updatedAt: "2026-11-29T08:50:00Z",
      },
    };
    expect(WsEvent.parse(event)).toEqual(event);
    expect(WsEvent.safeParse({
      type: "marks.updated",
      projectId: "prj_1",
      marks: { markedFrame: { time: 2.5, marks: [] }, position: null, selectedRange: null },
    }).success).toBe(false);
  });
});

describe("ScarletClient editor marks", () => {
  const makeClient = (reply: (url: string, init: RequestInit) => Response) => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({
        method: init.method ?? "GET",
        path: url.replace("http://127.0.0.1:4000/api", ""),
        body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
      });
      return reply(url, init);
    }) as typeof fetch;
    return {
      calls,
      client: new ScarletClient({ baseUrl: "http://127.0.0.1:4000", token: "secret", fetch: fetchImpl }),
    };
  };

  it("gets and sets editor marks with encoded projectId", async () => {
    const state: EditorMarksState = {
      markedFrame: { time: 8, version: "ver_1", marks: [boxMark] },
      position: { version: "ver_1", time: 8 },
      selectedRange: { version: "ver_1", start: 6, end: 10 },
      updatedAt: "2026-11-29T08:51:00.000Z",
    };
    const { calls, client } = makeClient(() =>
      new Response(JSON.stringify(state), { status: 200, headers: { "Content-Type": "application/json" } }));

    expect(await client.editorMarks("proj 1")).toEqual(state);
    expect(await client.setEditorMarks("proj 1", { markedFrame: null })).toEqual(state);
    expect(calls).toEqual([
      { method: "GET", path: "/projects/proj%201/marks", body: undefined },
      { method: "POST", path: "/projects/proj%201/marks", body: { markedFrame: null } },
    ]);
  });

  it("fetches annotated marked frame image bytes and mimeType, with optional width", async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const { calls, client } = makeClient(() =>
      new Response(pngBytes, { status: 200, headers: { "Content-Type": "image/png" } }));

    const result = await client.editorMarkedFrameImage("prj_1", { width: 640 });
    expect(result).toEqual({ mimeType: "image/png", data: pngBytes });
    expect(calls[0]).toEqual({ method: "GET", path: "/projects/prj_1/marks/image?width=640", body: undefined });
  });

  it("strips parameters from image Content-Type and handles image/jpeg", async () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const { calls, client } = makeClient(() =>
      new Response(jpegBytes, { status: 200, headers: { "Content-Type": "image/jpeg; charset=binary" } }));

    const result = await client.editorMarkedFrameImage("prj_1");
    expect(result).toEqual({ mimeType: "image/jpeg", data: jpegBytes });
    expect(calls[0]).toEqual({ method: "GET", path: "/projects/prj_1/marks/image", body: undefined });
  });

  it("returns null on 204 or 404 for editorMarkedFrameImage, and rethrows other errors", async () => {
    const empty = makeClient(() => new Response(null, { status: 204 })).client;
    expect(await empty.editorMarkedFrameImage("prj_1")).toBeNull();

    const missing = makeClient(() =>
      new Response(JSON.stringify({ error: { code: "not_found", message: "no marked frame" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })).client;
    expect(await missing.editorMarkedFrameImage("prj_1")).toBeNull();

    const broken = makeClient(() =>
      new Response(JSON.stringify({ error: { code: "internal_error", message: "render crashed" } }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })).client;
    await expect(broken.editorMarkedFrameImage("prj_1")).rejects.toMatchObject({
      name: "ScarletApiError",
      status: 500,
      code: "internal_error",
      message: "render crashed",
    });
    await expect(broken.editorMarkedFrameImage("prj_1")).rejects.toBeInstanceOf(ScarletApiError);
  });

  it("rejects invalid project IDs before sending a request", async () => {
    const fetchSpy = vi.fn();
    const client = new ScarletClient({ baseUrl: "http://127.0.0.1:4000", token: "secret", fetch: fetchSpy as unknown as typeof fetch });
    expect(() => client.editorMarks("a/b")).toThrow("Invalid resource ID");
    expect(() => client.setEditorMarks("..", {})).toThrow("Invalid resource ID");
    await expect(client.editorMarkedFrameImage("p?x")).rejects.toThrow("Invalid resource ID");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
