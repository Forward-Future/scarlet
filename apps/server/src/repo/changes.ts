import { mayHaveFlaggedEdits } from "@scarlet/shared";
import { Change, LEFT_OUT_READING } from "@scarlet/timeline";
import { now, type Db } from "../db.js";
import { ReviewStore } from "./store.js";

export class ChangesRepo extends ReviewStore<Change> {
  constructor(db: Db) {
    super(db, "changes", Change, change => ({
      project_id: change.projectId,
      state: change.state,
      created_at: change.createdAt ?? now(),
    }));
  }

  // Only an approved edit without flags, to-dos or a legacy cut reading can skip both
  // the library's review checks and the workspace's repair and spot-check steps.
  protected override settled(change: Change): boolean {
    return change.state === "approved" && (!change.leftOut || (change.leftOut.reading ?? 1) >= LEFT_OUT_READING)
      && !mayHaveFlaggedEdits([change]);
  }

  /** `unlessSettled` is for a reader that changes none of them (`shared`). */
  override select(where = "1=1", params: unknown[] = [], orderBy = "created_at ASC", mode: "all" | "unlessSettled" = "all"): Change[] {
    const rows = this.rows(where, params, orderBy);
    if (mode === "all") return this.parseRows(rows);
    // Only inspect new or changed edits. A single open item can depend on any of the others,
    // so either the whole list is settled or we return every entry in its original order.
    if (this.historyRows(rows).every(item => typeof item === "string" || this.settled(item))) return [];
    return this.shareRows(rows);
  }

  /** Exact, validated JSON for settled edits if allowed. Return all others for the usual history checks. */
  history(projectId: string, state: Change["state"] | undefined, allowJson: boolean): (Change | string)[] {
    const rows = this.rows("project_id = ?" + (state ? " AND state = ?" : ""),
      state ? [projectId, state] : [projectId], "created_at DESC");
    return allowJson ? this.historyRows(rows) : this.parseRows(rows);
  }

  private historyRows(rows: { json: string }[]) {
    return this.mapRows<Change | string>(rows, doc => doc, (json, { settled }) => settled ? json : undefined);
  }
}
