import { useUiStore } from "../stores/ui";
import { Workspace } from "./simple/Workspace";
import { InstantTips } from "../components/ui/InstantTips";

/**
 * The simple workspace: uses the default three-column layout, or switches live to the classic two-column layout
 * when "Classic workspace layout" is turned on in Settings. Each layout is a fresh mount of the one workspace.
 */
export function SimpleWorkspace() {
  const newLayout = useUiStore(s => s.newLayout);
  // Every button in the workspace names itself the moment the pointer rests on it, as the card's do: the header's, the
  // player's, the lists' and the timeline's. What a drag is held by (a cut's or a range's edge), a word of the
  // transcript and a link's address say how or where, not a name, and keep the system's slower hover.
  return <>
    <Workspace key={newLayout ? "default" : "classic"} beta={newLayout} />
    <InstantTips within="body" except="[data-cut-handle], [data-range-handle], [data-w], .said-link" />
  </>;
}
