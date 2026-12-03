import { computerKindFromName, type ComputerKind, type DeviceIdentity } from "@scarlet/shared";
import { Icon, type IconName } from "./primitives";

const icons = {
  desktop: { name: "monitor", label: "Desktop" },
  laptop: { name: "laptop", label: "Laptop" },
  "mac-mini": { name: "mac-mini", label: "Mac mini" },
  "mac-studio": { name: "mac-studio", label: "Mac Studio" },
  server: { name: "server", label: "Server" },
} satisfies Record<ComputerKind, { name: IconName; label: string }>;

type Computer = Pick<DeviceIdentity, "name" | "kind">;

export function ComputerIcon({ device, size = 14 }: { device: Computer; size?: number }) {
  const kind = device.kind ?? computerKindFromName(device.name);
  const icon = kind && icons[kind];
  return <span className="computer-icon" title={icon?.label ?? "Computer"} aria-hidden="true">
    <Icon name={icon?.name ?? "monitor"} size={size} />
  </span>;
}

export function computerChoice(value: string, device: Computer, label = device.name) {
  return { value, label, icon: <ComputerIcon device={device} /> };
}
