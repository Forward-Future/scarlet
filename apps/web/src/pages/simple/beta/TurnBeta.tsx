import { memo, type ComponentProps } from "react";
import { Turn as SharedTurn, type TurnBeta } from "../Turn";
import { PassSummary, ThreadResult } from "./PassSummaryBeta";

const lists: TurnBeta = { PassSummary, ThreadResult };

/**
 * One thread's requests in the new layout (`Turn`), with its edits listed in the column of edits. It is drawn again only
 * when what it is given changes (or what it reads from the stores), not at every redraw of the workspace.
 */
export const Turn = memo(function Turn(props: Omit<ComponentProps<typeof SharedTurn>, "beta" | "laterRequests" | "pinHost"> & { pinHost: HTMLElement | null }) {
  return <SharedTurn {...props} beta={lists} />;
});
