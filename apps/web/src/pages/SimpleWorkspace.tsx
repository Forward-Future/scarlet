import { Workspace } from "./simple/Workspace";
import { InstantTips } from "../components/ui/InstantTips";

/** The workspace: chat, edits column, and player with its timeline. */
export function SimpleWorkspace() {
  // Every button in the workspace names itself the moment the pointer rests on it, as the card's do: the header's, the
  // player's, the lists' and the timeline's. What a drag is held by (a cut's or a range's edge), a word of the
  // transcript and a link's address say how or where, not a name, and keep the system's slower hover. A cut's edge that
  // can't be dragged says why at once, as a button does.
  return <>
    <Workspace />
    <InstantTips within="body" except="[data-cut-handle]:not([data-cut-locked]), [data-range-handle], [data-w], .said-link, .header-notice > button" />
  </>;
}
