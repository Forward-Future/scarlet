/**
 * Unified workspace state and edit-management contracts: lets Scarlet inspect and control
 * Needs review, Working, Done, mixes, tasks, and app/project state using the
 * exact same definitions as the Scarlet workspace UI.
 */
import { z } from "zod/v3";
import { Id, ProjectSettings, Seconds, TimeRange } from "@scarlet/timeline";

export const WorkspaceEditSection = z.enum(["needs_review", "safe_edits", "working", "done"]);
export type WorkspaceEditSection = z.infer<typeof WorkspaceEditSection>;

export const WorkspaceEditItemType = z.enum([
  "applied_edit",
  "staged_call",
  "pending_change",
  "todo_marker",
  "question",
]);
export type WorkspaceEditItemType = z.infer<typeof WorkspaceEditItemType>;

export const WorkspaceEditItem = z.object({
  section: WorkspaceEditSection,
  itemType: WorkspaceEditItemType,
  branch: z.string(),
  threadId: z.string(),
  threadTitle: z.string(),
  changeId: Id.optional(),
  spot: z.number().int().nonnegative().optional(),
  cutIndex: z.number().int().nonnegative().optional(),
  callNumber: z.number().int().positive().optional(),
  taskId: Id.optional(),
  label: z.string(),
  kind: z.string().optional(),
  range: TimeRange.optional(),
  at: Seconds.optional(),
  removed: TimeRange.optional(),
  beforeVersion: Id.optional(),
  check: z.string().optional(),
  reason: z.string().optional(),
  summary: z.string().optional(),
  todo: z.string().optional(),
  status: z.string(),
  version: z.number().int().positive().optional(),
  recheck: z.string().optional(),
  reviewRef: z.object({ changeId: Id, spot: z.number().int().nonnegative() }).optional(),
  question: z.string().optional(),
  questionChoices: z.array(z.string()).optional(),
  handedOff: z.object({
    name: z.string(),
    agent: z.string().optional(),
    model: z.string().optional(),
  }).optional(),
  canUnkeep: z.boolean().optional(),
  notCheckedYet: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type WorkspaceEditItem = z.infer<typeof WorkspaceEditItem>;

export const WorkspaceTaskItem = z.object({
  id: Id,
  kind: z.string(),
  state: z.string(),
  branch: z.string(),
  threadId: z.string(),
  instruction: z.string(),
  message: z.string().optional(),
  agent: z.string(),
  model: z.string().optional(),
  createdAt: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  question: z.string().optional(),
  questionChoices: z.array(z.string()).optional(),
  changeIds: z.array(Id),
  target: z.object({
    changeId: Id.optional(),
    editIndex: z.number().int().nonnegative().optional(),
    cutIndex: z.number().int().nonnegative().optional(),
    time: Seconds.optional(),
    end: Seconds.optional(),
    mediaId: Id.optional(),
  }).optional(),
  waitReason: z.enum([
    "question",
    "active_run",
    "ahead",
    "review",
    "paused",
    "needs_transcripts",
    "held_for_rewording",
    "files",
    "reconnecting",
  ]).optional(),
  waitDetail: z.string().optional(),
  canStartNow: z.boolean().optional(),
  needsTranscripts: z.array(Id).optional(),
  continueWhenReady: z.boolean().optional(),
  interrupted: z.boolean().optional(),
  parentTaskId: Id.optional(),
  handOffName: z.string().optional(),
});
export type WorkspaceTaskItem = z.infer<typeof WorkspaceTaskItem>;

export const WorkspaceEditCounts = z.object({
  needsReview: z.number().int().nonnegative(),
  /** Legacy subset of Done. Never add this to the section totals. */
  safeEdits: z.number().int().nonnegative(),
  working: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
});
export type WorkspaceEditCounts = z.infer<typeof WorkspaceEditCounts>;

export const WorkspaceMixSummary = z.object({
  name: z.string(),
  head: Id.nullable(),
  isCurrent: z.boolean(),
  isActiveInUi: z.boolean(),
  duration: Seconds,
  settings: ProjectSettings,
  taskState: z.enum(["queued", "claimed", "running", "waiting_for_user"]).optional(),
  counts: WorkspaceEditCounts.extend({
    queuedTasks: z.number().int().nonnegative(),
    runningTasks: z.number().int().nonnegative(),
    waitingQuestions: z.number().int().nonnegative(),
  }),
});
export type WorkspaceMixSummary = z.infer<typeof WorkspaceMixSummary>;

export const WorkspaceStateSummary = z.object({
  currentBranch: z.string(),
  activeBranchInUi: z.string(),
  editingPaused: z.boolean(),
  mediaPaused: z.boolean(),
  archived: z.boolean(),
  counts: WorkspaceEditCounts,
  tasks: z.object({
    running: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    waitingForAnswer: z.number().int().nonnegative(),
    handOffs: z.number().int().nonnegative(),
    transcribing: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  mixes: z.array(WorkspaceMixSummary),
  openNotes: z.number().int().nonnegative(),
  fileNotes: z.number().int().nonnegative(),
  pendingLearnings: z.number().int().nonnegative(),
  activeExports: z.number().int().nonnegative(),
  activeYoutubeUploads: z.number().int().nonnegative(),
  mediaProcessing: z.object({
    total: z.number().int().nonnegative(),
    ready: z.number().int().nonnegative(),
    ingesting: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    transcribing: z.number().int().nonnegative(),
  }),
});
export type WorkspaceStateSummary = z.infer<typeof WorkspaceStateSummary>;

export const WorkspaceStateResponse = z.object({
  projectId: Id,
  projectName: z.string(),
  branch: z.string(),
  head: Id.nullable(),
  summary: WorkspaceStateSummary,
  edits: z.object({
    total: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(),
    counts: WorkspaceEditCounts,
    items: z.array(WorkspaceEditItem),
  }).optional(),
  tasks: z.array(WorkspaceTaskItem).optional(),
  handOffs: z.array(WorkspaceTaskItem).optional(),
});
export type WorkspaceStateResponse = z.infer<typeof WorkspaceStateResponse>;

const EditRefInput = z.object({
  changeId: Id,
  spot: z.number().int().nonnegative(),
  threadId: Id.optional(),
});

export const EditActionRequest = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("keep"),
    branch: z.string().trim().min(1).max(80).optional(),
    edits: z.array(EditRefInput).min(1).max(500).optional(),
    allSafe: z.boolean().optional(),
    threadId: Id.optional(),
  }),
  z.object({
    action: z.literal("unkeep"),
    branch: z.string().trim().min(1).max(80).optional(),
    edits: z.array(EditRefInput).min(1).max(500),
  }),
  z.object({
    action: z.literal("reject_edit"),
    branch: z.string().trim().min(1).max(80).optional(),
    edits: z.array(EditRefInput).min(1).max(500),
  }),
  z.object({
    action: z.literal("adjust_cut"),
    branch: z.string().trim().min(1).max(80).optional(),
    changeId: Id,
    spot: z.number().int().nonnegative(),
    threadId: Id.optional(),
    removed: TimeRange,
  }),
  z.object({
    action: z.literal("adjust_edit"),
    branch: z.string().trim().min(1).max(80).optional(),
    changeId: Id,
    spot: z.number().int().nonnegative(),
    threadId: Id.optional(),
    nextRange: TimeRange,
  }),
  z.object({
    action: z.literal("approve_change"),
    branch: z.string().trim().min(1).max(80).optional(),
    changeId: Id,
    spots: z.array(z.number().int().nonnegative()).optional(),
    restoredCuts: z.array(z.number().int().nonnegative()).optional(),
  }),
  z.object({
    action: z.literal("reject_change"),
    changeId: Id,
    reason: z.string().max(500).optional(),
  }),
  z.object({
    action: z.literal("unapprove_change"),
    changeId: Id,
  }),
  z.object({
    action: z.literal("reopen_change"),
    changeId: Id,
  }),
  z.object({
    action: z.literal("decide_calls"),
    branch: z.string().trim().min(1).max(80).optional(),
    changeId: Id,
    choices: z.array(z.object({
      index: z.number().int().nonnegative(),
      choice: z.enum(["cut", "keep"]),
    })).min(1).max(2000),
    apply: z.boolean().optional(),
    applyWhenDone: z.boolean().optional(),
  }),
]);
export type EditActionRequest = z.infer<typeof EditActionRequest>;

export interface EditActionResponse {
  action: EditActionRequest["action"];
  branch?: string;
  head?: string | null;
  keptCount?: number;
  unkeptCount?: number;
  changeId?: string;
  outcome?: string;
  reason?: string;
  needsManualEdit?: boolean;
  details?: string;
  applied?: boolean;
  remainingCalls?: number;
}
