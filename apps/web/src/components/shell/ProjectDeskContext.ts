import { createContext, type ReactNode } from "react";

export type RailStatus = { id: string; need: number; working: boolean };

/** The workspace also runs without tabs in standalone reviews. */
export const ProjectDeskContext = createContext<{
  singleProjectMenu?: ReactNode;
  expandGrid?: () => void;
  returnToGrid?: () => void;
  leavingForLibrary: () => void;
  reportStatus: (status: RailStatus) => void;
} | null>(null);
