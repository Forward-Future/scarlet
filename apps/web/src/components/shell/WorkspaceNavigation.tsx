import type { ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { IS_MOCK } from "../../lib/client";
import { Icon } from "../ui/primitives";
import { ConnectionStatus } from "./StatusIndicators";
import { InstantTips } from "../ui/InstantTips";
import { UpdateButton } from "./UpdateButton";

export { Dropdown, MenuItem, MENU_ITEM_CLASS } from "./Dropdown";

export function WindowActions({ inSettings = false, updates = <UpdateButton /> }: { inSettings?: boolean; updates?: ReactNode }) {
  return <div className="window-actions flex shrink-0 items-center gap-1.5">
      {IS_MOCK && <span className="demo-tag" title="This workspace uses sample projects">Demo</span>}
      <ConnectionStatus />
      {updates}
      <InstantTips within=".window-actions" />
      {!inSettings && <NavLink to="/settings" aria-label="Settings" title="Settings" className="btn-icon"><Icon name="settings" size={16} /></NavLink>}
  </div>;
}
