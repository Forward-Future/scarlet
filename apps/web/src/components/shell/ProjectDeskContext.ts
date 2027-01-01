import { createContext, type ReactNode } from "react";
import type { ProjectTabCache } from "../../stores/projectTabCache";

export type RailStatus = { id: string; need: number; working: boolean };

/** The workspace also runs without tabs in standalone reviews. */
export const ProjectDeskContext = createContext<{
  cache?: ProjectTabCache;
  singleProjectMenu?: ReactNode;
  playerToolsHost?: HTMLDivElement | null;
  expandGrid?: () => void;
  returnToGrid?: () => void;
  leavingForLibrary: () => void;
  reportStatus: (status: RailStatus) => void;
} | null>(null);

/** The menu `singleProjectMenu` stands for. It changes with every tab, so only the place it is drawn follows it. */
export const ProjectMenuContext = createContext<ReactNode>(null);
