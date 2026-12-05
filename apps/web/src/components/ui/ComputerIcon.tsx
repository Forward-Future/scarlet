import { computerKindFromName, type ComputerKind, type DeviceIdentity } from "@scarlet/shared";
import { Icon, type IconName } from "./primitives";

const icons = {
  desktop: { name: "desktop-pc", label: "Desktop" },
  laptop: { name: "laptop", label: "Laptop" },
  "all-in-one": { name: "all-in-one", label: "All-in-one desktop" },
  "mac-mini": { name: "mac-mini", label: "Mac mini" },
  "mac-studio": { name: "mac-studio", label: "Mac Studio" },
  "mac-pro": { name: "mac-pro", label: "Mac Pro" },
  server: { name: "server", label: "Server" },
} satisfies Record<ComputerKind, { name: IconName; label: string }>;

type Computer = Pick<DeviceIdentity, "name" | "kind">;

export function ConnectedDot() {
  return <span className="computer-connected" role="img" aria-label="Connected" title="Connected" />;
}

export function ComputerIcon({ device, size = 14, connected }: { device: Computer; size?: number; connected?: boolean }) {
  const kind = device.kind ?? computerKindFromName(device.name);
  const icon = kind && icons[kind];
  return <span className="computer-icon" title={icon?.label ?? "Computer"}>
    {connected && <ConnectedDot />}
    <Icon name={icon?.name ?? "computer-chip"} size={size} />
  </span>;
}

export function computerChoice(value: string, device: Computer, { label = device.name, connected = false } = {}) {
  return {
    value,
    label,
    icon: <ComputerIcon device={device} />,
    ...(connected && { status: <ConnectedDot /> }),
  };
}
