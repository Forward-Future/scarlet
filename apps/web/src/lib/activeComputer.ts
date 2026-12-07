import type { DeviceIdentity } from "@scarlet/shared";
import { activeDevice } from "./client";
import { showsThisComputer } from "./computerApi";
import { rememberedDevice } from "./deviceScope";
import { useDeviceList } from "./linkedDevices";

/**
 * Identity of the linked computer currently being edited, when the workspace is targeting another computer.
 * Returns `{ remote: false }` when editing on this computer or viewing local Settings.
 */
export function useActiveComputer(): { remote: boolean; device?: DeviceIdentity; name?: string } {
  const remote = Boolean(activeDevice) && !showsThisComputer();
  const { view } = useDeviceList();
  if (!remote) return { remote: false };
  const peer = view?.peers.find((p) => p.id === activeDevice) ?? rememberedDevice(activeDevice);
  const name = peer?.name || "other computer";
  return { remote: true, device: peer, name };
}
