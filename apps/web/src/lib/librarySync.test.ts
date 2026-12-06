import { describe, expect, it } from "vitest";
import type { LibrarySyncState, LinkedDevicesView, PeerLibrarySync } from "@scarlet/shared";
import { describeLibrarySync } from "./librarySync";

function peerSync(overrides: Partial<PeerLibrarySync> & { id: string; name: string }): PeerLibrarySync {
  const base: LibrarySyncState = overrides.state ?? "synced";
  return {
    state: base,
    kinds: { style: base, skill: base, transition: base, lut: base },
    pending: { style: [], skill: [], transition: [], lut: [] },
    ...overrides,
  };
}

function devicesWith(peers: Array<{ id: string; name: string; online: boolean }>, syncPeers: PeerLibrarySync[]): LinkedDevicesView {
  return {
    state: "on",
    device: { id: "self", name: "Matthew’s MacBook Pro", kind: "laptop" },
    peers,
    librarySync: {
      state: syncPeers[0]?.state ?? "synced",
      kinds: syncPeers[0]?.kinds ?? { style: "synced", skill: "synced", transition: "synced", lut: "synced" },
      syncing: syncPeers.some(p => p.state === "syncing"),
      peers: syncPeers,
    },
  };
}

describe("describeLibrarySync", () => {
  it("returns null on single-computer or signed-out setups", () => {
    expect(describeLibrarySync({ devices: null })).toBeNull();
    expect(describeLibrarySync({
      devices: { state: "off", device: { id: "a", name: "MacBook" }, peers: [] },
    })).toBeNull();
    expect(describeLibrarySync({
      devices: { state: "on", device: { id: "a", name: "MacBook" }, peers: [] },
    })).toBeNull();
    expect(describeLibrarySync({
      devices: { state: "on", device: { id: "a", name: "MacBook" }, peers: [{ id: "b", name: "Studio", online: true }] },
    })).toBeNull();
  });

  it("reports calm monochrome Synced with exact peer names or remote-host wording", () => {
    const view = devicesWith(
      [{ id: "studio", name: "Matthew’s Mac Studio", online: true }],
      [peerSync({ id: "studio", name: "Matthew’s Mac Studio" })],
    );
    expect(describeLibrarySync({ devices: view, kinds: ["style"] })).toEqual({
      state: "synced",
      tone: "neutral",
      label: "Synced",
      title: "Synced with Matthew’s Mac Studio",
    });
    expect(describeLibrarySync({
      devices: view,
      kinds: ["style"],
      itemId: "sg_1",
      peerId: "studio",
      remoteHost: true,
      clickHint: "click to open",
    })).toEqual({
      state: "synced",
      tone: "neutral",
      label: "Synced",
      title: "Same version as on this computer — click to open",
    });
  });

  it("checks item-level pending lists so an unaffected item still reads Synced", () => {
    const view = devicesWith(
      [{ id: "studio", name: "Matthew’s Mac Studio", online: true }],
      [peerSync({
        id: "studio",
        name: "Matthew’s Mac Studio",
        state: "syncing",
        kinds: { style: "syncing", skill: "synced", transition: "synced", lut: "synced" },
        pending: { style: ["sg_other"], skill: [], transition: [], lut: [] },
      })],
    );
    expect(describeLibrarySync({ devices: view, kinds: ["style"], itemId: "sg_clean" })?.state).toBe("synced");
    expect(describeLibrarySync({ devices: view, kinds: ["style"], itemId: "sg_other" })).toMatchObject({
      state: "syncing",
      tone: "busy",
      label: "Syncing…",
    });
  });

  it("distinguishes calm Offline (no unsynced edits) from amber Out of sync", () => {
    const offlineClean = devicesWith(
      [{ id: "studio", name: "Matthew’s Mac Studio", online: false }],
      [peerSync({ id: "studio", name: "Matthew’s Mac Studio", state: "offline" })],
    );
    expect(describeLibrarySync({ devices: offlineClean, kinds: ["style"] })).toEqual({
      state: "offline",
      tone: "neutral",
      label: "Offline",
      title: "Matthew’s Mac Studio is offline — changes sync when back online",
    });

    const offlineDirty = devicesWith(
      [{ id: "studio", name: "Matthew’s Mac Studio", online: false }],
      [peerSync({
        id: "studio",
        name: "Matthew’s Mac Studio",
        state: "out_of_sync",
        kinds: { style: "out_of_sync", skill: "offline", transition: "offline", lut: "offline" },
        pending: { style: ["sg_1"], skill: [], transition: [], lut: [] },
      })],
    );
    expect(describeLibrarySync({ devices: offlineDirty, kinds: ["style"], itemId: "sg_1" })).toEqual({
      state: "out_of_sync",
      tone: "warn",
      label: "Out of sync",
      title: "Matthew’s Mac Studio is offline — changes will sync when back online",
    });
  });
});
