// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Task } from "@scarlet/shared";
import { useProjectStore, type ProjectData } from "../stores/project";
import { useWorkingModel } from "./workingModel";

const oldProject = useProjectStore.getState();
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => { useProjectStore.setState(oldProject, true); vi.unstubAllGlobals(); });

it("names the model a request switches to, and isn't drawn again for another task's progress", async () => {
  const request = { id: "t1", kind: "edit", agent: "claude", model: "first", state: "running" } as Task;
  const words = (fraction: number) => ({ id: "words", kind: "transcribe", agent: "claude", state: "running", progress: { stage: "transcribing", fraction } }) as Task;
  const tasks = (...list: Task[]) => act(async () => useProjectStore.setState({ current: { id: "p", tasks: list } as unknown as ProjectData }));
  let draws = 0, asked = request;
  const Row = () => { draws++; return useWorkingModel()(asked) ?? "nothing"; };
  const container = document.createElement("div"), root = createRoot(container);
  await tasks(request, words(0));
  await act(async () => root.render(<Row />));
  expect(container.textContent).toBe("first");
  const before = draws;
  for (let i = 1; i <= 10; i++) await tasks({ ...request }, words(i / 10));
  expect(draws).toBe(before);
  await tasks({ ...request, model: "second" }, words(1));
  expect(container.textContent).toBe("second");
  await tasks({ ...request, state: "done" }, words(1));
  expect(container.textContent).toBe("nothing");
  asked = { ...request, id: "t2", model: "third" };
  await tasks({ ...request, state: "done" }, asked, words(1));
  expect(container.textContent).toBe("third");
  await act(async () => root.unmount());
});
