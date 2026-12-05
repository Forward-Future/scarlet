import { useEffect } from "react";
import { ComputerUpdates } from "./ComputerUpdates";
import { useAppUpdate } from "../../lib/appUpdate";
import { useLocalUpdateCheck } from "../../lib/localUpdateCheck";
import { useOtherComputersUpdate } from "../../lib/otherComputersUpdate";

/** About keeps the same update controls as the dialog visible on the page. */
export function UpdateSettings() {
  const local = useAppUpdate();
  const others = useOtherComputersUpdate();
  const check = useLocalUpdateCheck(local);
  useEffect(() => local.clearRefusal, [local.clearRefusal]);
  return <div className="about-updates">
    <ComputerUpdates local={local} others={others} check={check} />
  </div>;
}
