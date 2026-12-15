import { expect, it } from "vitest";
import { candidates } from "./serverCandidates.js";

const account = "editor@example.com";
const linux = { ID: "a", HostName: "spark", OS: "linux", UserID: 7, TailscaleIPs: ["100.70.0.1"], Online: true };
const network = {
  BackendState: "Running", Self: { UserID: 7 }, User: { 7: { LoginName: account } },
  Peer: { a: linux, b: { ...linux, ID: "b", HostName: "dgx-station", Online: false, TailscaleIPs: ["100.70.0.2"] } },
};

it("finds both Linux machines and preserves offline status", () => {
  expect(candidates(network, account)).toEqual([
    { id: "b", name: "dgx-station", online: false, ip: "100.70.0.2", keys: [] },
    { id: "a", name: "spark", online: true, ip: "100.70.0.1", keys: [] },
  ]);
  expect(() => candidates(network, "other")).toThrow(/same account/);
});

it.each([{ UserID: 9 }, { Tags: ["tag:server"] }, { ShareeNode: true }, { AltSharerUserID: 8 },
  { HostName: "scarlet-spark" }, { OS: "windows" }, { Expired: true }, { KeyExpiry: "2020-01-01" },
  { TailscaleIPs: ["127.0.0.1", "100.128.1.1"] }])("excludes ineligible peers %o", change => {
  expect(candidates({ ...network, Peer: { a: { ...linux, ...change } } }, account)).toEqual([]);
});
