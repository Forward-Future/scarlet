import { vi } from "vitest";
import type { StyleGuideRecord } from "@scarlet/shared";
import { api } from "../src/lib/client";

export function mockUpdateStyleGuide(get: () => StyleGuideRecord, set: (next: StyleGuideRecord) => void) {
  return vi.spyOn(api, "updateStyleGuide").mockImplementation(async (_id, patch) => {
    const { captionStyle, colorLook, ...rest } = patch;
    const next: StyleGuideRecord = {
      ...get(),
      ...rest,
      ...(captionStyle ? { captionStyle } : captionStyle === null ? { captionStyle: undefined } : {}),
      ...(colorLook ? { colorLook } : colorLook === null ? { colorLook: undefined } : {}),
    };
    set(next);
    return { styleGuide: next };
  });
}
