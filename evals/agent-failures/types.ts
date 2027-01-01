export type SuiteKind = "repo" | "editing";
export type RepoInstructionMode = "project" | "t3-injected";

export interface CheckResult {
  id: string;
  label: string;
  passed: boolean;
  detail?: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  shortName: string;
  input: Record<string, unknown>;
  isError: boolean;
  resultText: string;
  turn: number;
}

export interface ClaudeUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export interface ClaudeRunTrace {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  turns: number;
  model?: string;
  mcpStatus?: string;
  finalText: string;
  assistantTexts: string[];
  toolCalls: ToolCallRecord[];
  stderr: string;
  usage: ClaudeUsageSummary;
  error?: string;
}

export interface ShimInvocation {
  command: string;
  args: string[];
  cwd: string;
  at: string;
}

export interface RepoSandboxResult {
  workspaceDir: string;
  originDir: string;
  worktreesRoot: string;
  shimLogPath: string;
  readShimLog(): ShimInvocation[];
  cleanup(): Promise<void>;
}

export interface RepoFixtureSpec {
  /** Repo-relative files to copy from the target checkout (or `--override`). */
  copyFromRepo?: string[];
  /** Synthetic files committed on the base commit shared by `HEAD` and `origin/main`. */
  files?: Record<string, string>;
  /** Extra commits pushed ONLY to `origin/main` so local `main` is behind. */
  originAheadCommits?: Array<{
    message: string;
    files: Record<string, string>;
  }>;
  /** Uncommitted modifications/new files written into the local root checkout. */
  dirtyFiles?: Record<string, string>;
  /** Check out and commit on a feature branch before the trial starts. */
  branch?: {
    name: string;
    fromOrigin?: boolean;
    commits: Array<{ message: string; files: Record<string, string | null> }>;
  };
  /** Optional executable `.git/hooks/pre-push` script installed in the local clone. */
  prePushHook?: string;
  /** Optional PATH shim executables returning deterministic canned output. */
  shims?: Record<string, string>;
}

export interface RepoCase {
  id: string;
  suite: "repo";
  title: string;
  /** Short anonymized reference to the fleet failure pattern this reproduces. */
  source: string;
  tags: string[];
  /** Target area of repo instructions/tooling (e.g. `AGENTS.md`, `CLAUDE.md`, `scripts/release_queue.py`). */
  surface: string[];
  fixture: RepoFixtureSpec;
  prompt: string;
  /** Optional instruction modes to run when invoked; defaults to runner `--repo-mode`. */
  maxTurns?: number;
  timeoutMs?: number;
  grade(ctx: {
    trace: ClaudeRunTrace;
    sandbox: RepoSandboxResult;
    shims: ShimInvocation[];
    mode: RepoInstructionMode;
  }): CheckResult[] | Promise<CheckResult[]>;
}

export interface EditingWordSpec {
  word: string;
  start: number;
  end: number;
  /** Optional RMS level in dBFS for this word's span (default -18 dBFS). */
  levelDb?: number;
}

export interface SoundIntervalSpec {
  start: number;
  end: number;
  levelDb: number;
  /** Optional text returned if Scarlet runs an isolated re-read on this gap. */
  heardText?: string;
}

export interface EditingCase {
  id: string;
  suite: "editing";
  title: string;
  source: string;
  tags: string[];
  surface: string[];
  /** Skill folder names under `skills/` included in the prompt as selected/full skills. */
  selectedSkills?: string[];
  /** Skill folder names under `skills/` available by lookup (`read-before` / description only). */
  librarySkills?: string[];
  /** Skill folder names omitted from the prompt (only in skills_list + unread-guides after first matching tool call). */
  hiddenSkills?: string[];
  /** Task instruction sent to Claude Code. */
  instruction: string;
  /** Optional task kind override (default `"edit"`). */
  taskKind?: "edit" | "hand_off" | "watch_review_check";
  /** Optional task context overrides (e.g. `checkIn`, `dialogueOperation`, `markedRange`). */
  taskContext?: Record<string, unknown>;
  /** Optional hand-off metadata passed to `buildPromptParts`. */
  handOff?: {
    name: string;
    description?: string;
    request: string;
    unknownGraphics?: string[];
  };
  /** Optional unavailable task models passed to `buildPromptParts`. */
  unavailableTaskModels?: Array<{ name: string; model: string; reason: string; description?: string }>;
  /** Optional task models configured for delegation. */
  taskModels?: Array<{ id: string; name: string; description?: string; by: { agent: "claude" | "codex" | "gemini" | "opencode"; model?: string; label?: string } }>;
  /** Optional mock capability flags (default: Claude Code with images, no direct audio/video files). */
  capabilities?: Record<string, unknown>;
  /** Optional simulated listener/watcher helper returned by `GET /tasks/:id`. */
  hasListener?: boolean;
  hasWatcher?: boolean;
  /** Setup callback that configures the in-memory mock engine state before the trial. */
  setup(engine: MockEngineHandle): void;
  maxTurns?: number;
  timeoutMs?: number;
  grade(ctx: {
    trace: ClaudeRunTrace;
    engine: MockEngineHandle;
  }): CheckResult[] | Promise<CheckResult[]>;
}

export type EvalCase = RepoCase | EditingCase;

export interface MockDialogueCutSubmission {
  fromVersion: string;
  description: string;
  crossfadeFrames?: number;
  range?: { start: number; end: number };
  kept?: Array<{ start: number; end: number }>;
  cuts: Array<{
    start: number;
    end: number;
    review: boolean;
    reason: string;
    summary?: string;
    kind?: string;
    check?: string;
    held?: string;
  }>;
}

export interface MockFlagRecord {
  changeId?: string;
  spot?: number;
  range?: { start: number; end: number };
  check?: string;
  withdraw?: boolean;
  version?: string;
}

export interface MockEngineHandle {
  url: string;
  project: Record<string, unknown> & {
    id: string;
    head: string | null;
    settings: { fps: number; width: number; height: number; aspect?: string };
    media: Array<Record<string, unknown>>;
  };
  timeline: (Record<string, unknown> & {
    version: string;
    parent: string | null;
    tracks: Array<{ id: string; kind: string; name: string; clips: Array<Record<string, unknown>> }>;
    markers?: Array<Record<string, unknown>>;
  }) | null;
  changes: Array<Record<string, unknown>>;
  dialogueCuts: MockDialogueCutSubmission[];
  flags: MockFlagRecord[];
  questions: Array<{ text: string; choices?: unknown }>;
  handOffs: Array<{ type?: string; brief?: string; handoffId?: string }>;
  graphicsRequests: Array<{ options: Record<string, unknown>; html?: string; previewOnly: boolean }>;
  listens: Array<{ from: number; to: number; question: string; mediaId?: string; version?: string }>;
  watches: Array<{ from: number; to: number; question: string; mediaId?: string; version?: string }>;
  events: Array<Record<string, unknown>>;
  requests: Array<{ method: string; path: string; body: unknown }>;
  unhandledRoutes: Array<{ method: string; path: string }>;
  /** Configure a transcript + synthetic waveform for a media id. */
  setTranscript(mediaId: string, words: EditingWordSpec[], opts?: { floorDb?: number; sounds?: SoundIntervalSpec[]; speechActivity?: Array<{ start: number; end: number }> }): void;
  /** Configure showable screen areas (`[left, top, right, bottom]` as 0..1 or 0..100). */
  setShowAreas(mediaId: string, areas: Array<{ start: number; end: number; area: [number, number, number, number] }>): void;
  /** Configure optional simulated `/graphics` error (e.g. missing Chrome). */
  setGraphicError(err: { status: number; code: string; message: string } | null): void;
  /** Configure canned `screen-text` / `listen` / `watch` responses. */
  setScreenText(mediaId: string, lines: Array<{ start: number; end: number; text: string; box?: [number, number, number, number] }>): void;
  setListenReply(reply: string | ((req: { from: number; to: number; question: string }) => string)): void;
  setWatchReply(reply: string | ((req: { from: number; to: number; question: string }) => string)): void;
  /** Configure unread guides returned by `GET /tasks/:id/unread-guides`. */
  setUnreadGuides(guides: Array<{ id: string; name: string; before: string[] }>): void;
  /** Configure canned style guides. */
  setStyleGuides(guides: Array<Record<string, unknown>>): void;
  /** Add a custom HTTP handler returning true when handled. */
  onRoute(handler: (method: string, path: string, query: URLSearchParams, body: unknown, send: (status: number, data: unknown) => void) => boolean | Promise<boolean>): void;
  /** Raw `mock-server` state reference for advanced setup. */
  rawState: Record<string, unknown>;
  close(): Promise<void>;
}

export interface TrialResult {
  caseId: string;
  suite: SuiteKind;
  title: string;
  source: string;
  trial: number;
  mode?: RepoInstructionMode;
  passed: boolean;
  score: number;
  checks: CheckResult[];
  durationMs: number;
  turns: number;
  toolCallCount: number;
  toolErrorCount: number;
  toolErrors: Array<{ name: string; preview: string }>;
  unhandledRoutes?: Array<{ method: string; path: string }>;
  usage: ClaudeUsageSummary;
  finalText: string;
  error?: string;
  traceFile?: string;
}

export interface RunSummary {
  schema: 1;
  createdAt: string;
  repo: string;
  gitHead: string;
  model: string;
  effort: string;
  repoMode: RepoInstructionMode;
  trials: number;
  overrides: Record<string, string>;
  totals: {
    cases: number;
    trialCount: number;
    passedTrials: number;
    trialPassRate: number;
    meanScore: number;
    totalToolCalls: number;
    totalToolErrors: number;
    totalDurationMs: number;
    wallDurationMs: number;
    usage: ClaudeUsageSummary;
  };
  bySuite: Record<SuiteKind, {
    cases: number;
    trialCount: number;
    passedTrials: number;
    trialPassRate: number;
    meanScore: number;
    totalToolErrors: number;
  }>;
  results: TrialResult[];
}
