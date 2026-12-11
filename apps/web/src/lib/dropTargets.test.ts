// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { startAppLog, stopAppLog } from "./appLog";
import { desktop } from "./desktop";
import { useInterfaceZoom } from "../stores/interfaceZoom";
import { dropTargets, isFileDragActive, listenForFileDrops, pastedWordsWithPicture, subscribeFileDrag } from "./dropTargets";

afterEach(() => { stopAppLog(); vi.restoreAllMocks(); document.body.replaceChildren(); useInterfaceZoom.setState({ percent: 100 }); });

it.each(["macos", "linux", "windows"] as const)("gives a native drop on %s to the visible target in CSS coordinates", (platform) => {
  type Drop = Parameters<Parameters<typeof desktop.onDropFiles>[0]>[0];
  const lines: string[] = [];
  startAppLog(batch => lines.push(...batch));
  let fire!: (event: Drop) => void;
  vi.spyOn(desktop, "onDropFiles").mockImplementation(handler => { fire = handler; return Promise.resolve(() => {}); });
  document.body.innerHTML = `<div data-file-drop id="card"><p id="row">Interview</p>
    <dialog open id="rename"><input /><div data-file-drop id="inner"></div></dialog></div>`;
  const card = { highlight: vi.fn(), drop: vi.fn() }, inner = { highlight: vi.fn(), drop: vi.fn() };
  dropTargets.set(document.querySelector("#card")!, card);
  dropTargets.set(document.querySelector("#inner")!, inner);
  const under = vi.spyOn(document, "elementFromPoint");
  vi.spyOn(window, "devicePixelRatio", "get").mockReturnValue(2);
  const stop = listenForFileDrops(platform);
  const drop = (selector: string) => {
    under.mockReturnValue(document.querySelector(selector));
    fire({ type: "drop", paths: ["/footage/a.mov"], position: { x: 10, y: 10 } } as Drop);
  };
  // On the project's row: its zone takes the files.
  drop("#row");
  const cssPoint = platform === "windows" ? 5 : 10;
  expect(under).toHaveBeenCalledWith(cssPoint, cssPoint);
  expect(card.drop).toHaveBeenCalledTimes(1);
  // On the Rename dialog that row opened, or the dimmed page around it: nothing imports into the project.
  drop("#rename input");
  drop("#rename");
  expect(card.drop).toHaveBeenCalledTimes(1);
  // A zone inside the dialog still works.
  useInterfaceZoom.setState({ percent: 120 });
  drop("#inner");
  const zoomedPoint = platform === "windows" ? 5 : 10 / 1.2;
  expect(under).toHaveBeenLastCalledWith(zoomedPoint, zoomedPoint);
  expect(inner.drop).toHaveBeenCalledWith(["/footage/a.mov"]);
  stopAppLog();
  expect(lines).toEqual(["accepted", "no-target", "no-target", "accepted"].map(outcome =>
    expect.stringContaining(`file-drop count=1 outcome=${outcome}`)));
  expect(lines.join("\n")).not.toContain("/footage/");
  stop();
});

it("tracks window-wide native drag state across enter, leave, drop, and cleanup", () => {
  type Drop = Parameters<Parameters<typeof desktop.onDropFiles>[0]>[0];
  let fire!: (event: Drop) => void;
  vi.spyOn(desktop, "onDropFiles").mockImplementation(handler => { fire = handler; return Promise.resolve(() => {}); });
  vi.spyOn(document, "elementFromPoint").mockReturnValue(null);
  const changes: boolean[] = [];
  const off = subscribeFileDrag(() => changes.push(isFileDragActive()));
  const stop = listenForFileDrops("macos");
  expect(isFileDragActive()).toBe(false);
  fire({ type: "enter", paths: ["/a.png"], position: { x: 1, y: 1 } } as Drop);
  expect(isFileDragActive()).toBe(true);
  fire({ type: "over", position: { x: 2, y: 2 } } as Drop);
  expect(isFileDragActive()).toBe(true);
  fire({ type: "leave" } as Drop);
  expect(isFileDragActive()).toBe(false);
  fire({ type: "enter", paths: ["/a.png"], position: { x: 1, y: 1 } } as Drop);
  fire({ type: "drop", paths: ["/a.png"], position: { x: 1, y: 1 } } as Drop);
  expect(isFileDragActive()).toBe(false);
  fire({ type: "enter", paths: ["/a.png"], position: { x: 1, y: 1 } } as Drop);
  stop();
  expect(isFileDragActive()).toBe(false);
  expect(changes).toEqual([true, false, true, false, true, false]);
  off();
});

it("reads a paste as words only when every file beside the text is a picture", () => {
  const png = new File(["p"], "image.png", { type: "image/png" });
  const pdf = new File(["p"], "notes.pdf", { type: "application/pdf" });
  const paste = (files: File[], text: string) => ({ files: files as unknown as FileList, getData: (type: string) => type === "text/plain" ? text : "" });
  expect([
    pastedWordsWithPicture(paste([png], "Q3\t1,200")),
    pastedWordsWithPicture(paste([png], "")),
    // A file copied in a file manager can bring its path as text: it is still a file.
    pastedWordsWithPicture(paste([pdf], "/home/me/notes.pdf")),
    pastedWordsWithPicture(paste([], "words")),
    pastedWordsWithPicture(null),
  ]).toEqual([true, false, false, false, false]);
});
