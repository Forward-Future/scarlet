import type { ProjectSummary } from "./api.js";

export interface DeviceIdentity {
  id: string;
  name: string;
  addresses: string[];
}

export interface DeviceProjects extends DeviceIdentity {
  online: boolean;
  projects: ProjectSummary[];
}

export interface LinkedDevicesView {
  enabled: boolean;
  device: DeviceIdentity;
  peers: DeviceIdentity[];
  nearby: DeviceIdentity[];
}

export interface ProjectMove {
  id: string;
  projectId: string;
  destination: string;
  state: "copying" | "finishing" | "done" | "failed" | "cancelled";
  copied: number;
  total: number;
  error?: string;
}

