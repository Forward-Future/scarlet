import { activeDevice } from "../../lib/client";
import { useDeviceList, useFileSends } from "../../lib/linkedDevices";
import { useProjectStore } from "../../stores/project";

/** A copied project can have the same ID on both computers. Match its home as well. */
export function useProjectTransfers() {
  const projectId = useProjectStore(s => s.current?.id);
  const { view: devices } = useDeviceList();
  const sends = useFileSends(!!activeDevice || !!devices?.peers.length)
    .filter(s => s.projectId === projectId && (s.source && !s.remote ? !activeDevice : s.destination === activeDevice));
  return { devices, sends };
}
