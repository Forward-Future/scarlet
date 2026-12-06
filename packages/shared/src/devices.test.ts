import { describe, expect, it } from "vitest";
import { worstLibrarySyncState } from "./devices.js";

describe("worstLibrarySyncState", () => {
  it("defaults to synced with no states", () => {
    expect(worstLibrarySyncState([])).toBe("synced");
  });

  it("keeps the highest priority across library kinds or peers in either order", () => {
    expect(worstLibrarySyncState(["synced", "offline"])).toBe("offline");
    expect(worstLibrarySyncState(["syncing", "offline", "synced"])).toBe("syncing");
    expect(worstLibrarySyncState(["offline", "out_of_sync", "syncing"])).toBe("out_of_sync");
    expect(worstLibrarySyncState(["syncing", "out_of_sync", "offline"])).toBe("out_of_sync");
  });
});
