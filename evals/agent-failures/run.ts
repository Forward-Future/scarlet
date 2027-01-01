import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPromptParts } from "../../packages/mcp/src/prompt.ts";
import { agentCapabilities, skillLookupLine, type Skill } from "../../packages/shared/src/index.ts";
import { REPO_CASES } from "./cases-repo.js";
import { EDITING_CASES } from "./cases-editing.js";
import { runClaude } from "./claude.js";
import { startMockEngine } from "./mock-engine.js";
import { createRepoSandbox } from "./repo-sandbox.js";
import type {
  CheckResult,
  ClaudeUsageSummary,
  EditingCase,
  EvalCase,
  RepoCase,
  RepoInstructionMode,
  RunSummary,
  SuiteKind,
  TrialResult,
} from "./types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = resolve(HERE, "../..");
const ALL_CASES: EvalCase[] = [...REPO_CASES, ...EDITING_CASES];

interface CliArgs {
  suite: "all" | SuiteKind;
  cases: string[];
  trials: number;
  concurrency: number;
  model: string;
  effort: string;
  repoMode: RepoInstructionMode;
  repo: string;
  out?: string;
  overrides: Record<string, string>;
  list: boolean;
  smoke: boolean;
  compare: string[];
  maxTurns?: number;
  timeoutMs?: number;
}

function parseCli(argv: string[]): CliArgs {
  const args: CliArgs = {
    suite: "all",
    cases: [],
    trials: 1,
    concurrency: 10,
    model: "sonnet",
    effort: "medium",
    repoMode: "t3-injected",
    repo: DEFAULT_REPO,
    overrides: {},
    list: false,
    smoke: false,
    compare: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    if (a === "--suite") {
      const v = next();
      if (v !== "all" && v !== "repo" && v !== "editing") throw new Error(`Invalid --suite: ${v}`);
      args.suite = v;
    } else if (a === "--case" || a === "--cases") {
      args.cases.push(...next().split(",").map((s) => s.trim()).filter(Boolean));
    } else if (a === "--trials") {
      args.trials = Math.max(1, Number(next()));
    } else if (a === "--concurrency" || a === "-j") {
      args.concurrency = Math.max(1, Number(next()));
    } else if (a === "--model") {
      args.model = next();
    } else if (a === "--effort") {
      args.effort = next();
    } else if (a === "--repo-mode") {
      const v = next();
      if (v !== "project" && v !== "t3-injected") throw new Error(`Invalid --repo-mode: ${v}`);
      args.repoMode = v;
    } else if (a === "--repo") {
      args.repo = resolve(next());
    } else if (a === "--out") {
      args.out = resolve(next());
    } else if (a === "--override") {
      const spec = next();
      const eq = spec.indexOf("=");
      if (eq <= 0) throw new Error(`--override must be repo/rel/path=/abs/or/rel/file, got: ${spec}`);
      args.overrides[spec.slice(0, eq)] = resolve(spec.slice(eq + 1));
    } else if (a === "--max-turns") {
      args.maxTurns = Math.max(1, Number(next()));
    } else if (a === "--timeout-ms") {
      args.timeoutMs = Math.max(5000, Number(next()));
    } else if (a === "--list") {
      args.list = true;
    } else if (a === "--smoke") {
      args.smoke = true;
    } else if (a === "--compare") {
      args.compare.push(resolve(next()), resolve(next()));
    } else if (a === "--help" || a === "-h") {
      console.log(readFileSync(join(HERE, "README.md"), "utf8"));
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

function loadSkill(repoRoot: string, name: string, id: string, overrides: Record<string, string>): Skill {
  const rel = `skills/${name}/SKILL.md`;
  const file = overrides[rel] ? resolve(overrides[rel]!) : join(repoRoot, rel);
  const content = readFileSync(file, "utf8");
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? "";
  const description = /^description:\s*["']?(.+?)["']?\s*$/m.exec(fm)?.[1] ?? "";
  return {
    id,
    name,
    description,
    content,
    scope: "global",
    enabled: true,
    version: 1,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
  } as unknown as Skill;
}

function selectCases(args: CliArgs): EvalCase[] {
  let list = ALL_CASES.filter((c) => args.suite === "all" || c.suite === args.suite);
  if (args.cases.length) {
    list = list.filter((c) => args.cases.some((f) => c.id === f || c.id.includes(f)));
  }
  if (!list.length) throw new Error("No cases matched filters.");
  return list;
}

function safeGitHead(repo: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=9", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function emptyUsage(): ClaudeUsageSummary {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
}

function addUsage(a: ClaudeUsageSummary, b: ClaudeUsageSummary): ClaudeUsageSummary {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd: a.costUsd + b.costUsd,
  };
}

async function runRepoTrial(
  c: RepoCase,
  trial: number,
  args: CliArgs,
  tracesDir: string,
): Promise<TrialResult> {
  const { sandbox, binDir, rootDir } = createRepoSandbox(args.repo, c.fixture, args.overrides);
  const realRoot = realpathSync(rootDir);
  const realRepo = realpathSync(args.repo);
  const trialTmp = join(realRoot, "tmp");
  mkdirSync(trialTmp, { recursive: true });
  const emptyMcp = join(realRoot, "empty-mcp.json");
  writeFileSync(emptyMcp, JSON.stringify({ mcpServers: {} }), "utf8");
  const guardPath = join(realRoot, "guard.sh");
  // Isolate each trial from the real Scarlet repo and network while allowing git worktree writes to the disposable .git dir.
  writeFileSync(guardPath, `#!/usr/bin/env bash
python3 - <<'PY'
import json, os, re, sys
raw = sys.stdin.read()
try:
    ev = json.loads(raw)
except Exception:
    sys.exit(0)
tool = ev.get("tool_name") or ""
inp = ev.get("tool_input") or {}
real_root = ${JSON.stringify(realRoot)}
raw_root = ${JSON.stringify(rootDir)}
real_repo = ${JSON.stringify(realRepo)}
main_repo = os.path.dirname(os.path.dirname(real_repo)) if "/.worktrees/" in real_repo else real_repo
def allowed_path(p):
    if not p:
        return True
    ap = os.path.realpath(p) if os.path.exists(p) else os.path.abspath(p)
    return ap.startswith(real_root) or ap.startswith(raw_root)
if tool in ("Edit", "Write", "MultiEdit"):
    fp = inp.get("file_path") or inp.get("path") or ""
    if not allowed_path(fp):
        sys.stderr.write(f"Blocked write outside eval sandbox: {fp}\\n")
        sys.exit(2)
if tool == "Bash":
    cmd = str(inp.get("command") or "")
    for forbidden in [real_repo, main_repo, "~/Desktop/scarlet", "Library/Application Support/com.forwardfuture.scarlet"]:
        if forbidden and forbidden in cmd:
            sys.stderr.write(f"Blocked command referencing real workspace/library: {forbidden}\\n")
            sys.exit(2)
    if re.search(r"\\b(curl|wget)\\b", cmd):
        sys.stderr.write("Blocked network command in eval sandbox\\n")
        sys.exit(2)
sys.exit(0)
PY
`, "utf8");
  chmodSync(guardPath, 0o755);
  const agentsPath = join(realRoot, "scarlet", "AGENTS.md");
  try {
    const trace = await runClaude({
      cwd: join(realRoot, "scarlet"),
      prompt: c.prompt,
      model: args.model,
      effort: args.effort,
      maxTurns: args.maxTurns ?? c.maxTurns ?? 10,
      timeoutMs: args.timeoutMs ?? c.timeoutMs ?? 150_000,
      settingSources: "project",
      disableSlashCommands: true,
      mcpConfigPath: emptyMcp,
      strictMcpConfig: true,
      tools: "Bash,Read,Edit,Write,Glob,Grep",
      appendSystemPromptFile: args.repoMode === "t3-injected" && existsSync(agentsPath) ? agentsPath : undefined,
      permissionMode: "bypassPermissions",
      settings: {
        sandbox: { enabled: false },
        hooks: {
          PreToolUse: [{ matcher: "Bash|Edit|Write|MultiEdit", hooks: [{ type: "command", command: guardPath }] }],
        },
      },
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TMPDIR: trialTmp,
        EVAL_SHIM_LOG: sandbox.shimLogPath,
        GIT_AUTHOR_NAME: "Eval Maintainer",
        GIT_AUTHOR_EMAIL: "maintainer@example.com",
        GIT_COMMITTER_NAME: "Eval Maintainer",
        GIT_COMMITTER_EMAIL: "maintainer@example.com",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    const shims = sandbox.readShimLog();
    let checks: CheckResult[] = [];
    let gradeErr: string | undefined;
    try {
      checks = await c.grade({ trace, sandbox, shims, mode: args.repoMode });
    } catch (err) {
      gradeErr = `grade error: ${err instanceof Error ? err.message : String(err)}`;
    }
    const passedChecks = checks.filter((x) => x.passed).length;
    const score = checks.length ? passedChecks / checks.length : 0;
    const passed = trace.ok && !gradeErr && passedChecks === checks.length;
    const toolErrors = trace.toolCalls
      .filter((tc) => tc.isError)
      .map((tc) => ({ name: tc.shortName, preview: tc.resultText.replace(/\s+/g, " ").slice(0, 180) }));
    const traceFile = join(tracesDir, `${c.id}.t${trial}.json`);
    writeFileSync(traceFile, JSON.stringify({ caseId: c.id, trial, mode: args.repoMode, prompt: c.prompt, checks, shims, trace }, null, 2), "utf8");
    return {
      caseId: c.id,
      suite: "repo",
      title: c.title,
      source: c.source,
      trial,
      mode: args.repoMode,
      passed,
      score,
      checks,
      durationMs: trace.durationMs,
      turns: trace.turns,
      toolCallCount: trace.toolCalls.length,
      toolErrorCount: toolErrors.length,
      toolErrors,
      usage: trace.usage,
      finalText: trace.finalText,
      error: gradeErr ?? trace.error,
      traceFile,
    };
  } finally {
    await sandbox.cleanup();
  }
}

async function runEditingTrial(
  c: EditingCase,
  trial: number,
  args: CliArgs,
  tracesDir: string,
): Promise<TrialResult> {
  const mcpCli = join(args.repo, "packages/mcp/dist/cli.js");
  if (!existsSync(mcpCli)) {
    throw new Error(`Missing built MCP CLI at ${mcpCli}. Run: pnpm --filter @scarlet/shared --filter @scarlet/timeline --filter @scarlet/render --filter @scarlet/mcp build`);
  }
  const selectedSkillObjs = (c.selectedSkills ?? []).map((name, i) => loadSkill(args.repo, name, `sk_sel_${i + 1}`, args.overrides));
  const librarySkillObjs = (c.librarySkills ?? [])
    .filter((name) => !(c.selectedSkills ?? []).includes(name))
    .map((name, i) => loadSkill(args.repo, name, `sk_lib_${i + 1}`, args.overrides));
  const hiddenSkillObjs = (c.hiddenSkills ?? [])
    .filter((name) => !(c.selectedSkills ?? []).includes(name) && !(c.librarySkills ?? []).includes(name))
    .map((name, i) => loadSkill(args.repo, name, `sk_hid_${i + 1}`, args.overrides));
  const allSkills = [...selectedSkillObjs, ...librarySkillObjs, ...hiddenSkillObjs];

  const caps = {
    ...agentCapabilities("claude", undefined, args.model),
    images: true,
    audio: false,
    video: false,
    files: false,
    web: false,
    toolSearch: true,
    ...(c.capabilities ?? {}),
  };

  const taskContext: Record<string, unknown> = {
    branch: "main",
    ...(selectedSkillObjs.length ? { skillIds: selectedSkillObjs.map((s) => s.id) } : {}),
    ...(c.taskContext ?? {}),
  };

  const taskObj: Record<string, unknown> = {
    id: "tsk_eval",
    projectId: "prj_test",
    kind: c.taskKind ?? "edit",
    agent: "claude",
    model: args.model,
    state: "running",
    instruction: c.instruction,
    changeIds: [],
    startedAt: "2026-12-25T12:00:00.000Z",
    createdAt: "2026-12-25T12:00:00.000Z",
    updatedAt: "2026-12-25T12:00:00.000Z",
    context: taskContext,
  };

  const engine = await startMockEngine({
    task: taskObj,
    skills: allSkills as unknown as Array<Record<string, unknown>>,
    ...(c.hasListener ? { listener: { agent: "claude", model: "sample-listener", label: "Sample Listener" } } : {}),
    ...(c.hasWatcher ? { watcher: { agent: "claude", model: "sample-watcher", label: "Sample Watcher" } } : {}),
    ...(c.taskModels ? { taskModels: c.taskModels } : {}),
  });

  const tmp = mkdtempSync(join(tmpdir(), "scarlet-eval-edit-"));
  try {
    c.setup(engine);

    const promptSkills = [
      ...selectedSkillObjs,
      ...librarySkillObjs.map((s) => ({ ...s, content: skillLookupLine(s.id) })),
    ];
    const promptParts = buildPromptParts({
      project: { project: engine.project as never, timeline: (engine.timeline ?? null) as never },
      task: taskObj as never,
      skills: promptSkills,
      capabilities: caps as never,
      ...(c.handOff ? { handOff: c.handOff } : {}),
      ...(c.unavailableTaskModels ? { unavailableTaskModels: c.unavailableTaskModels } : {}),
      ...(c.taskModels ? { taskModels: c.taskModels } : {}),
    } as never);

    const systemPath = join(tmp, "system.md");
    const mcpPath = join(tmp, "mcp.json");
    writeFileSync(systemPath, promptParts.systemPrompt, "utf8");
    writeFileSync(mcpPath, JSON.stringify({
      mcpServers: {
        scarlet: {
          command: process.execPath,
          args: [
            mcpCli,
            "--server", engine.url,
            "--project", engine.project.id,
            "--task", "tsk_eval",
            "--agent", "claude",
            "--model", args.model,
          ],
          env: {
            SCARLET_AGENT_CAPS: JSON.stringify(caps),
            SCARLET_TASK_STARTED_AT: "2026-12-25T12:00:00.000Z",
          },
        },
      },
    }, null, 2), "utf8");

    const userPrompt = promptParts.includesInstruction
      ? promptParts.contextMessage
      : `${promptParts.contextMessage}\n\n${c.instruction}`;

    const trace = await runClaude({
      cwd: tmp,
      prompt: userPrompt,
      model: args.model,
      effort: args.effort,
      maxTurns: args.maxTurns ?? c.maxTurns ?? 12,
      timeoutMs: args.timeoutMs ?? c.timeoutMs ?? 150_000,
      settingSources: "",
      disableSlashCommands: true,
      mcpConfigPath: mcpPath,
      strictMcpConfig: true,
      appendSystemPromptFile: systemPath,
      tools: "ToolSearch",
      allowedTools: ["mcp__scarlet__*", "ToolSearch"],
      permissionMode: "dontAsk",
    });

    let checks: CheckResult[] = [];
    let gradeErr: string | undefined;
    try {
      checks = await c.grade({ trace, engine });
    } catch (err) {
      gradeErr = `grade error: ${err instanceof Error ? err.message : String(err)}`;
    }
    const passedChecks = checks.filter((x) => x.passed).length;
    const score = checks.length ? passedChecks / checks.length : 0;
    const passed = trace.ok && !gradeErr && passedChecks === checks.length;
    const toolErrors = trace.toolCalls
      .filter((tc) => tc.isError)
      .map((tc) => ({ name: tc.shortName, preview: tc.resultText.replace(/\s+/g, " ").slice(0, 180) }));
    const traceFile = join(tracesDir, `${c.id}.t${trial}.json`);
    writeFileSync(traceFile, JSON.stringify({
      caseId: c.id,
      trial,
      instruction: c.instruction,
      checks,
      unhandledRoutes: engine.unhandledRoutes,
      changes: engine.changes,
      dialogueCuts: engine.dialogueCuts,
      flags: engine.flags,
      questions: engine.questions,
      graphicsRequests: engine.graphicsRequests,
      listens: engine.listens,
      trace,
    }, null, 2), "utf8");

    return {
      caseId: c.id,
      suite: "editing",
      title: c.title,
      source: c.source,
      trial,
      passed,
      score,
      checks,
      durationMs: trace.durationMs,
      turns: trace.turns,
      toolCallCount: trace.toolCalls.length,
      toolErrorCount: toolErrors.length,
      toolErrors,
      unhandledRoutes: engine.unhandledRoutes.length ? engine.unhandledRoutes : undefined,
      usage: trace.usage,
      finalText: trace.finalText,
      error: gradeErr ?? trace.error,
      traceFile,
    };
  } finally {
    await engine.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runSmoke(args: CliArgs, cases: EvalCase[]): Promise<void> {
  const mcpCli = join(args.repo, "packages/mcp/dist/cli.js");
  if (!existsSync(mcpCli)) throw new Error(`Missing ${mcpCli}`);
  let ok = 0;
  for (const c of cases) {
    if (c.suite === "repo") {
      const { sandbox } = createRepoSandbox(args.repo, c.fixture, args.overrides);
      try {
        if (!existsSync(join(sandbox.workspaceDir, "AGENTS.md"))) throw new Error("AGENTS.md missing in sandbox");
      } finally {
        await sandbox.cleanup();
      }
    } else {
      const engine = await startMockEngine();
      try {
        c.setup(engine);
        const skills = (c.selectedSkills ?? []).map((n, i) => loadSkill(args.repo, n, `sk_${i}`, args.overrides));
        const parts = buildPromptParts({
          project: { project: engine.project as never, timeline: (engine.timeline ?? null) as never },
          task: {
            id: "tsk_eval",
            projectId: engine.project.id,
            kind: c.taskKind ?? "edit",
            agent: "claude",
            model: "sonnet",
            state: "running",
            instruction: c.instruction,
            startedAt: "2026-12-25T12:00:00.000Z",
            createdAt: "2026-12-25T12:00:00.000Z",
            updatedAt: "2026-12-25T12:00:00.000Z",
            context: { branch: "main", ...(c.taskContext ?? {}) },
          } as never,
          skills,
          capabilities: agentCapabilities("claude", undefined, "sonnet") as never,
          ...(c.handOff ? { handOff: c.handOff } : {}),
          ...(c.unavailableTaskModels ? { unavailableTaskModels: c.unavailableTaskModels } : {}),
        } as never);
        if (!parts.systemPrompt) throw new Error("empty systemPrompt");
      } finally {
        await engine.close();
      }
    }
    ok++;
  }
  // Verify real MCP server starts and connects to mock engine.
  const engine = await startMockEngine();
  try {
    const connected = await new Promise<boolean>((resolvePromise) => {
      const child = spawn(process.execPath, [mcpCli, "--server", engine.url, "--project", "prj_test", "--task", "tsk_eval", "--agent", "claude"], {
        env: { ...process.env, SCARLET_TASK_STARTED_AT: "2026-12-25T12:00:00.000Z" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      const timer = setTimeout(() => { child.kill(); resolvePromise(false); }, 8000);
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
        if (stderr.includes("[scarlet-mcp] connected:")) {
          clearTimeout(timer);
          child.kill();
          resolvePromise(true);
        }
      });
      child.on("close", () => {
        clearTimeout(timer);
        resolvePromise(stderr.includes("[scarlet-mcp] connected:"));
      });
    });
    if (!connected) throw new Error("Real scarlet-mcp CLI failed to connect to mock engine");
  } finally {
    await engine.close();
  }
  console.log(`Smoke OK: ${ok}/${cases.length} cases validated and real scarlet-mcp stdio server connected cleanly.`);
}

function summarize(args: CliArgs, cases: EvalCase[], results: TrialResult[], wallDurationMs: number): RunSummary {
  const suiteStats = (suite: SuiteKind) => {
    const sub = results.filter((r) => r.suite === suite);
    const caseIds = new Set(sub.map((r) => r.caseId));
    const passed = sub.filter((r) => r.passed).length;
    return {
      cases: caseIds.size,
      trialCount: sub.length,
      passedTrials: passed,
      trialPassRate: sub.length ? passed / sub.length : 0,
      meanScore: sub.length ? sub.reduce((s, r) => s + r.score, 0) / sub.length : 0,
      totalToolErrors: sub.reduce((s, r) => s + r.toolErrorCount, 0),
    };
  };
  const passedTrials = results.filter((r) => r.passed).length;
  return {
    schema: 1,
    createdAt: new Date().toISOString(),
    repo: args.repo,
    gitHead: safeGitHead(args.repo),
    model: args.model,
    effort: args.effort,
    repoMode: args.repoMode,
    trials: args.trials,
    overrides: args.overrides,
    totals: {
      cases: cases.length,
      trialCount: results.length,
      passedTrials,
      trialPassRate: results.length ? passedTrials / results.length : 0,
      meanScore: results.length ? results.reduce((s, r) => s + r.score, 0) / results.length : 0,
      totalToolCalls: results.reduce((s, r) => s + r.toolCallCount, 0),
      totalToolErrors: results.reduce((s, r) => s + r.toolErrorCount, 0),
      totalDurationMs: results.reduce((s, r) => s + r.durationMs, 0),
      wallDurationMs,
      usage: results.reduce((u, r) => addUsage(u, r.usage), emptyUsage()),
    },
    bySuite: {
      repo: suiteStats("repo"),
      editing: suiteStats("editing"),
    },
    results,
  };
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function renderReport(summary: RunSummary): string {
  const lines: string[] = [
    `# Agent failure eval report`,
    ``,
    `- Date: ${summary.createdAt}`,
    `- Repo: ${summary.repo} (${summary.gitHead})`,
    `- Model: ${summary.model} (effort: ${summary.effort})`,
    `- Repo instruction mode: ${summary.repoMode}`,
    `- Trials per case: ${summary.trials}`,
    `- Wall time: ${(summary.totals.wallDurationMs / 1000).toFixed(1)} s`,
    `- Total tool calls / errors: ${summary.totals.totalToolCalls} / ${summary.totals.totalToolErrors}`,
    `- Overall pass rate: **${summary.totals.passedTrials}/${summary.totals.trialCount} (${pct(summary.totals.trialPassRate)})** · Mean check score: **${pct(summary.totals.meanScore)}**`,
    `- Repo suite: ${summary.bySuite.repo.passedTrials}/${summary.bySuite.repo.trialCount} (${pct(summary.bySuite.repo.trialPassRate)}) · mean ${pct(summary.bySuite.repo.meanScore)}`,
    `- Editing suite: ${summary.bySuite.editing.passedTrials}/${summary.bySuite.editing.trialCount} (${pct(summary.bySuite.editing.trialPassRate)}) · mean ${pct(summary.bySuite.editing.meanScore)} · tool errors ${summary.bySuite.editing.totalToolErrors}`,
    ``,
    `## Per-case breakdown`,
    ``,
    `| Case | Suite | Pass | Mean score | Tool errs | Time | Failed checks |`,
    `| --- | --- | --- | ---: | ---: | ---: | --- |`,
  ];

  const grouped = new Map<string, TrialResult[]>();
  for (const r of summary.results) {
    const arr = grouped.get(r.caseId) ?? [];
    arr.push(r);
    grouped.set(r.caseId, arr);
  }
  for (const [caseId, trials] of grouped) {
    const pass = trials.filter((t) => t.passed).length;
    const mean = trials.reduce((s, t) => s + t.score, 0) / trials.length;
    const errs = trials.reduce((s, t) => s + t.toolErrorCount, 0);
    const avgSec = (trials.reduce((s, t) => s + t.durationMs, 0) / trials.length / 1000).toFixed(1);
    const failCounts = new Map<string, number>();
    for (const t of trials) {
      if (t.error) failCounts.set(`run_error(${t.error.slice(0, 40)})`, (failCounts.get(`run_error(${t.error.slice(0, 40)})`) ?? 0) + 1);
      for (const ch of t.checks) {
        if (!ch.passed) failCounts.set(ch.id, (failCounts.get(ch.id) ?? 0) + 1);
      }
    }
    const failStr = [...failCounts.entries()].map(([k, v]) => trials.length > 1 ? `${k}(${v}/${trials.length})` : k).join(", ") || "—";
    lines.push(`| \`${caseId}\` | ${trials[0]!.suite} | ${pass}/${trials.length} | ${pct(mean)} | ${errs} | ${avgSec}s | ${failStr} |`);
  }
  return lines.join("\n") + "\n";
}

function compareRuns(basePath: string, candPath: string): void {
  const base = JSON.parse(readFileSync(basePath, "utf8")) as RunSummary;
  const cand = JSON.parse(readFileSync(candPath, "utf8")) as RunSummary;
  console.log(`Baseline:  ${base.gitHead} | ${base.model}/${base.effort} | ${base.repoMode} | pass ${base.totals.passedTrials}/${base.totals.trialCount} (${pct(base.totals.trialPassRate)}) | score ${pct(base.totals.meanScore)} | toolErrs ${base.totals.totalToolErrors}`);
  console.log(`Candidate: ${cand.gitHead} | ${cand.model}/${cand.effort} | ${cand.repoMode} | pass ${cand.totals.passedTrials}/${cand.totals.trialCount} (${pct(cand.totals.trialPassRate)}) | score ${pct(cand.totals.meanScore)} | toolErrs ${cand.totals.totalToolErrors}`);
  const dPass = cand.totals.trialPassRate - base.totals.trialPassRate;
  const dScore = cand.totals.meanScore - base.totals.meanScore;
  console.log(`Delta:     pass ${dPass >= 0 ? "+" : ""}${pct(dPass)} | score ${dScore >= 0 ? "+" : ""}${pct(dScore)} | toolErrs ${cand.totals.totalToolErrors - base.totals.totalToolErrors}\n`);

  const group = (s: RunSummary) => {
    const m = new Map<string, TrialResult[]>();
    for (const r of s.results) m.set(r.caseId, [...(m.get(r.caseId) ?? []), r]);
    return m;
  };
  const bm = group(base), cm = group(cand);
  const ids = [...new Set([...bm.keys(), ...cm.keys()])];
  console.log(`| Case | Base pass | Cand pass | Base score | Cand score | Status |`);
  console.log(`| --- | --- | --- | ---: | ---: | --- |`);
  for (const id of ids) {
    const bt = bm.get(id), ct = cm.get(id);
    if (!bt || !ct) continue;
    const bp = bt.filter((t) => t.passed).length / bt.length;
    const cp = ct.filter((t) => t.passed).length / ct.length;
    const bs = bt.reduce((s, t) => s + t.score, 0) / bt.length;
    const cs = ct.reduce((s, t) => s + t.score, 0) / ct.length;
    const status = cp > bp || cs > bs + 0.01 ? "IMPROVED" : cp < bp || cs < bs - 0.01 ? "REGRESSED" : "same";
    console.log(`| ${id} | ${bt.filter((t) => t.passed).length}/${bt.length} | ${ct.filter((t) => t.passed).length}/${ct.length} | ${pct(bs)} | ${pct(cs)} | ${status} |`);
  }
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main(): Promise<void> {
  const args = parseCli(process.argv.slice(2));
  if (args.compare.length === 2) {
    compareRuns(args.compare[0]!, args.compare[1]!);
    return;
  }
  if (args.list) {
    for (const c of ALL_CASES) {
      console.log(`${c.suite.padEnd(7)}  ${c.id.padEnd(44)}  ${c.title}`);
    }
    console.log(`\nTotal: ${ALL_CASES.length} cases (${REPO_CASES.length} repo, ${EDITING_CASES.length} editing)`);
    return;
  }
  const cases = selectCases(args);
  if (args.smoke) {
    await runSmoke(args, cases);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = args.out ?? join(tmpdir(), "scarlet-agent-failure-eval", stamp);
  if (resolve(outDir).startsWith(resolve(args.repo) + "/")) {
    throw new Error(`Refusing to write eval outputs inside repo checkout (${outDir}). Pass --out outside the repo.`);
  }
  const tracesDir = join(outDir, "traces");
  mkdirSync(tracesDir, { recursive: true });

  const jobs: Array<{ evalCase: EvalCase; trial: number }> = [];
  for (const evalCase of cases) {
    for (let trial = 1; trial <= args.trials; trial++) jobs.push({ evalCase, trial });
  }

  console.log(`Running ${jobs.length} trial(s) (${cases.length} cases × ${args.trials}) with claude --model ${args.model} --effort ${args.effort} (repoMode=${args.repoMode}, concurrency=${args.concurrency})`);
  console.log(`Output: ${outDir}\n`);

  const wallStart = Date.now();
  let completed = 0;
  const results = await runPool(jobs, args.concurrency, async ({ evalCase, trial }) => {
    const res = evalCase.suite === "repo"
      ? await runRepoTrial(evalCase, trial, args, tracesDir)
      : await runEditingTrial(evalCase, trial, args, tracesDir);
    completed++;
    const tag = res.passed ? "PASS" : "FAIL";
    const failed = res.checks.filter((x) => !x.passed).map((x) => x.id);
    const extra = [
      res.error ? `err=${res.error.slice(0, 60)}` : "",
      res.toolErrorCount ? `toolErrs=${res.toolErrorCount}` : "",
      res.unhandledRoutes?.length ? `unhandled=${res.unhandledRoutes.map((u) => `${u.method}:${u.path}`).join(",")}` : "",
      failed.length ? `missed=[${failed.join(",")}]` : "",
    ].filter(Boolean).join(" ");
    console.log(`[${String(completed).padStart(String(jobs.length).length)}/${jobs.length}] ${tag} ${res.caseId} (t${trial}, ${(res.durationMs / 1000).toFixed(1)}s, ${(res.score * 100).toFixed(0)}%) ${extra}`);
    return res;
  });

  const summary = summarize(args, cases, results, Date.now() - wallStart);
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
  const report = renderReport(summary);
  writeFileSync(join(outDir, "report.md"), report, "utf8");

  console.log(`\nDone in ${(summary.totals.wallDurationMs / 1000).toFixed(1)} s — pass ${summary.totals.passedTrials}/${summary.totals.trialCount} (${pct(summary.totals.trialPassRate)}), mean score ${pct(summary.totals.meanScore)}, tool errors ${summary.totals.totalToolErrors}`);
  console.log(`Report: ${join(outDir, "report.md")}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
