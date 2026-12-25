import { useMemo, type RefObject } from "react";
import { useLoaderData, type LoaderFunctionArgs, type ShouldRevalidateFunctionArgs } from "react-router-dom";
import type { ScarletApi } from "../lib/api";
import { localApi } from "../lib/client";
import { computerApi } from "../lib/computerApi";
import { useAuthStore } from "../stores/auth";

// Start the read alongside the editor code. A quick read opens the full editor in
// one paint. A slow one gets its normal loading UI and Back button after 150 ms,
// with the same request still in flight. Retry always makes a fresh request.
function editorNavigation<T>(param: string, read: (client: ScarletApi, id: string) => Promise<T>) {
  async function loader({ params }: LoaderFunctionArgs) {
    const id = params[param];
    if (!id || useAuthStore.getState().status !== "ready") return null;
    // Settings always belongs to this computer, even before a linked project unmounts.
    const client = localApi();
    const request = read(client, id);
    let result: T | undefined;
    let timer: number | undefined;
    try {
      await Promise.race([
        request.then(value => { result = value; }, () => { /* The editor shows the error and Retry. */ }),
        new Promise<void>(resolve => { timer = window.setTimeout(resolve, 150); }),
      ]);
    } finally {
      window.clearTimeout(timer);
    }
    return { param, id, request, current: () => client === computerApi(), result: () => result };
  }

  function useRead() {
    const prepared = useLoaderData() as Awaited<ReturnType<typeof loader>> | undefined;
    return (id: string, attempt: number, show: (data: T) => void, fail: (e: unknown) => void) => {
      const initial = !attempt && prepared?.param === param && prepared.id === id && prepared.current() ? prepared : null;
      const result = initial?.result();
      if (result) return show(result);
      let stale = false;
      void (initial?.request ?? read(computerApi(), id)).then(
        value => { if (!stale) show(value); },
        error => { if (!stale) fail(error); },
      );
      return () => { stale = true; };
    };
  }

  const shouldRevalidate = ({ currentParams, nextParams }: ShouldRevalidateFunctionArgs) => currentParams[param] !== nextParams[param];
  return { route: { loader, shouldRevalidate }, useRead };
}

export const skillNavigation = editorNavigation("skillId", (client, id) => client.skill(id));
export const styleNavigation = editorNavigation("styleGuideId", (client, id) => client.styleGuide(id));
export const learnNavigation = editorNavigation("learnId", (client, id) => client.learnSession(id));

/** Pick the record an editor page shows: on a new page only the one created here, else whichever of store or fetch is newer. */
export function useLatestEditorRecord<T extends { id: string; updatedAt?: string }>(
  isNew: boolean,
  stored: T | undefined,
  loaded: T | null,
  createdHere: RefObject<string | undefined>,
): T | null {
  return useMemo(() => {
    if (isNew) return loaded && loaded.id === createdHere.current ? loaded : null;
    if (stored && loaded) return (stored.updatedAt ?? "") >= (loaded.updatedAt ?? "") ? stored : loaded;
    return stored ?? loaded;
  }, [isNew, stored, loaded, createdHere]);
}
