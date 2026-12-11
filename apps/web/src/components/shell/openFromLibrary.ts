import { createContext } from "react";
import type { LoaderFunctionArgs } from "react-router-dom";
import { activeDevice } from "../../lib/client";
import { projectDevice } from "../../lib/deviceScope";
import { leaveProject } from "../../lib/realtime";
import { useProjectStore } from "../../stores/project";
import { startup } from "./BootSplash";

export const LibraryOpen = createContext<Awaited<ReturnType<typeof openFromLibrary>>>(null);

// Keep the live library on screen while opening a local card. The project store subscribes
// before reading the cut, so edits made during the handoff still reach the new workspace.
export async function openFromLibrary({ params: { id }, request }: LoaderFunctionArgs) {
  if (!id || !startup.done || activeDevice || window.location.pathname !== "/") return null;
  const target = new URL(request.url);
  const { signal } = request;
  if (signal.aborted || projectDevice(target.pathname, target.search) || useProjectStore.getState().current?.id === id) return null;

  let claimed = false;
  const cancel = () => leaveProject(id);
  signal.addEventListener("abort", cancel, { once: true });
  await new Promise<void>(resolve => {
    // The full read includes history. The editor can open as soon as the first snapshot arrives.
    const finish = () => {
      unsubscribe();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const unsubscribe = useProjectStore.subscribe(state => {
      if (state.current?.id === id || state.status === "error") finish();
    });
    signal.addEventListener("abort", finish, { once: true });
    void useProjectStore.getState().load(id).then(finish, finish);
  });
  return {
    claim(project: string) {
      if (claimed || signal.aborted || id !== project) return false;
      claimed = true;
      signal.removeEventListener("abort", cancel);
      return true;
    },
  };
}
