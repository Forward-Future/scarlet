/**
 * Pure ACP message parsing, permission allowlisting and command construction for Gemini via Antigravity CLI
 * (`agy acp`). `gemini.ts` drives the session.
 */
import { lstatSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, join, parse as parsePath, resolve as resolvePath, sep } from "node:path";
import {
  briefInput,
  isQuestionTool,
  nextPlanEvent,
  prettyToolName,
  questionText,
  toolCallTarget,
  toolFailedText,
  type McpSpec,
  type RunnerEvent,
} from "./types.js";
import { holdQuestion, settleQuestion, type QuestionCallState } from "./questionCalls.js";
import { asRecord, asString, jsonLine } from "./spawn.js";
import { addUsage, geminiUsage } from "./usage.js";
import { HELPER_TOOLS, helperFor, isGeminiConfigPath, type GeminiHelpers } from "./geminiGuard.js";
import { EDITING_TOOL_GROUPS, type AgentUsage, type PlanStep } from "@scarlet/shared";

export interface GeminiParseState extends QuestionCallState {
  texts: string[];
  lastMessage?: string;
  /** Accumulated streamed assistant message (delta chunks). */
  partial: string;
  /** Accumulated streamed reasoning/thought chunks. */
  thought: string;
  /** Tool call names keyed by toolCallId so updates know which tool finished or failed. */
  toolNames: Map<string, string>;
  pendingQuestionId?: string;
  completed: boolean;
  failed?: string;
  /** agy's own error, while nothing has come after it in the turn (`AGY_ERROR`). */
  turnError?: string;
  model?: string;
  sessionId?: string;
  completedUsage?: AgentUsage;
  turnUsage?: AgentUsage;
  usage?: AgentUsage;
  plan?: string;
}

export function syncUsage(st: GeminiParseState) {
  st.usage = addUsage(st.completedUsage, st.turnUsage);
}

export function newGeminiState(): GeminiParseState {
  return {
    texts: [],
    partial: "",
    thought: "",
    toolNames: new Map(),
    questionPosted: false,
    shouldStop: false,
    completed: false,
  };
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        const rec = asRecord(part);
        if (!rec) return "";
        if (typeof rec.text === "string") return rec.text;
        return contentText(rec.content);
      })
      .join("");
  }
  const rec = asRecord(content);
  if (!rec) return "";
  if (typeof rec.text === "string") return rec.text;
  if (rec.content !== undefined) return contentText(rec.content);
  return "";
}

/**
 * How agy reports an error that ended its turn, such as a lost connection: a message chunk of its own, in the model's
 * place, and then `end_turn`, as if the turn had finished.
 */
const AGY_ERROR = /^\n⚠ (.+)\n$/s;

// This rejection can arrive without the usual wrapping newlines, or in pieces. Recognize only
// the complete, standalone provider message so a quoted error or an editor-facing warning stays prose.
const AGY_INVALID_ARGUMENT = /^\s*⚠\uFE0F?\s+(INVALID_ARGUMENT\s+\(code 400\):\s+Request contains an invalid argument\.)\s*$/u;

/** Gemini went on after an error of agy's, so it didn't end the turn. It stays in the run's history. */
function passTurnError(st: GeminiParseState, events: RunnerEvent[]) {
  if (st.turnError) events.push({ type: "log", text: st.turnError });
  st.turnError = undefined;
}

function flushThought(st: GeminiParseState, events: RunnerEvent[]) {
  if (st.thought.trim()) {
    events.push({ type: "log", text: `(thinking) ${briefInput(st.thought.trim(), 200)}`, data: { kind: "reasoning" } });
  }
  st.thought = "";
}

function flushPartial(st: GeminiParseState, events: RunnerEvent[]) {
  const text = st.partial.trim();
  if (text) {
    st.texts.push(text);
    st.lastMessage = text;
    events.push({ type: "log", text });
  }
  st.partial = "";
}

export function flushStreams(st: GeminiParseState, events: RunnerEvent[]) {
  flushThought(st, events);
  flushPartial(st, events);
}

/** Every tool Scarlet's MCP server can offer, the session-specific ones included. */
const SCARLET_TOOLS = new Set<string>([...EDITING_TOOL_GROUPS.flatMap(group => [...group.tools]), "tool_help", "tool_call"]);
/** How a harness names a Scarlet tool: agy offers them to the model as `mcp_scarlet_<tool>` (its `mcp_%s_%s`). */
const SCARLET_PREFIX = /^(?:mcp__scarlet__|mcp_scarlet_|scarlet__|scarlet\.|scarlet\/|scarlet:)([a-z0-9_]+)(.?)/;

/** Whether one name is a Scarlet tool's, whole: `scarlet/notes.md` or `scarlet.json` are a file's, not a tool's. */
function namesScarletTool(candidate: unknown): boolean {
  if (typeof candidate !== "string") return false;
  const m = SCARLET_PREFIX.exec(candidate.trim().toLowerCase());
  return !!m && SCARLET_TOOLS.has(m[1]!) && !/[a-z0-9_.\-/\\]/.test(m[2]!);
}

/**
 * A call through agy's own dispatcher (`call_mcp_tool`), or through `tool_call`, which the MCP server offers a Gemini run
 * for the tools it doesn't list on their own, as the call it makes: the tool it names, with that tool's arguments, so the
 * run's history says what Scarlet did and a question is known for one. A question asked through `tool_call` stays as it
 * is: the server refuses it, so it was never asked.
 */
function throughToolCall(rawName: string, input: unknown): { rawName: string; input: unknown } {
  const sent = asRecord(input);
  const args = asRecord(sent?.Arguments);
  if (sent?.ServerName === "scarlet" && typeof sent.ToolName === "string" && args) {
    rawName = `scarlet.${sent.ToolName}`;
    input = args;
  }
  const target = toolCallTarget(rawName, input);
  return target ? { rawName: `scarlet.${target.name}`, input: target.input } : { rawName, input };
}

/**
 * Whether an ACP `session/request_permission` request targets a Scarlet MCP tool: agy names the scarlet server, or
 * the tool's name is a Scarlet tool's. Whatever names the call decides it: a call that names another server, or a tool
 * of its own, isn't Scarlet's whatever else it says. A title is display text (agy shows the model's own `toolSummary`
 * there), so it counts only when nothing names the call, and only for a call of no built-in kind: a command, an edit or
 * a read of agy's own, titled with a Scarlet tool's name, is still agy's, and its paths are checked as any other's.
 */
export function isScarletMcpPermission(params: unknown): boolean {
  const p = asRecord(params);
  const tc = asRecord(p?.toolCall);
  if (!tc) return false;
  const meta = asRecord(tc._meta);
  const named = (values: unknown[]) => values.filter((v): v is string => typeof v === "string" && !!v.trim());
  const servers = named([meta?.mcpServer, meta?.server, meta?.serverName, tc.mcpServer, tc.server, tc.serverName]);
  if (servers.some(server => server.trim().toLowerCase() !== "scarlet")) return false;
  const names = named([tc.name, tc.toolName]);
  // The dispatcher identifies its target in two copies of the input. Never trust its display title.
  if (names.includes("call_mcp_tool")) {
    const input = asRecord(tc.rawInput);
    return tc.name === "call_mcp_tool" && names.every(name => name === tc.name) && tc.kind === "execute"
      && tc.locations === undefined && input?.ServerName === "scarlet" && typeof input.ToolName === "string"
      && SCARLET_TOOLS.has(input.ToolName) && !!asRecord(input.Arguments) && Object.keys(input).length === 3
      && isDeepStrictEqual(tc.args, input);
  }
  if (servers.length) return true;
  if (names.length) return names.every(namesScarletTool);
  const kind = asString(tc.kind)?.trim().toLowerCase();
  return (!kind || kind === "other") && namesScarletTool(tc.title);
}

/**
 * Whether one of a call's input values is a path to check: one from a root (`/…`, `~/…`, a drive's `C:\…`), or one
 * that climbs out of the folder it is read from (`../`). On Windows a path that starts with a backslash is from a root
 * too, the current drive's (`\Users\…`) or a share's (`\\server\share`); elsewhere a backslash is a character like any
 * other. Text with a line break in it is what a file holds, not where it is: a `// comment` or a `/* rule *\/` at the
 * top of a file's content is no path. Breaks at its ends don't count, as the path is read trimmed.
 */
export function namesPath(value: string, windows = process.platform === "win32"): boolean {
  const v = value.trim();
  const absolute = /^(?:\/|[a-zA-Z]:[\\/]|~\/)/.test(v) || (windows && v.startsWith("\\"));
  const climbs = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(v);
  return (absolute || climbs) && value.length < 4096 && !/[\n\r]/.test(v);
}

/**
 * The input keys a file tool says where it reads or writes under. A plain name under one (`a.json`) is a path to check
 * too: inside the task folder it may be a link to a file anywhere. `target` is left out: `edit_file` puts the text to
 * replace there (`Target`), and a single-line snippet such as `~50ms` is not a path.
 */
const PATH_KEYS = new Set([
  "path", "paths", "file_path", "filepath", "absolute_path", "dir_path",
  "directory", "directorypath", "directory_path", "searchpath", "search_path",
  "targetfile", "target_file", "source", "destination", "absolutepath", "imagepaths", "image_paths",
]);

/** The path a `file:` address names, which agy's file and image tools open as they do a path. `~` when it names none here. */
function fromFileUrl(value: string): string {
  if (!/^file:/i.test(value)) return value;
  try { return fileURLToPath(value); } catch { return "~"; }
}

/**
 * Every path a permission request names: its locations, any absolute path among its input's values, or any that climbs
 * out of the folder it is read from (`../`), and any name at all under a key that holds where a file tool works.
 */
function namedPaths(params: unknown): string[] {
  const tc = asRecord(asRecord(params)?.toolCall);
  const out: string[] = [];
  const visit = (value: unknown, depth: number, pathKey: boolean) => {
    if (depth > 4) return;
    if (typeof value === "string") {
      const v = pathKey ? fromFileUrl(value.trim()) : value.trim();
      if (namesPath(value) || (pathKey && v && v.length < 4096 && !/[\n\r]/.test(v))) out.push(v);
      return;
    }
    if (Array.isArray(value)) { for (const v of value) visit(v, depth + 1, pathKey); return; }
    const rec = asRecord(value);
    if (rec) for (const [k, v] of Object.entries(rec)) visit(v, depth + 1, PATH_KEYS.has(k.toLowerCase()));
  };
  if (Array.isArray(tc?.locations)) for (const loc of tc.locations) { const path = asString(asRecord(loc)?.path); if (path) out.push(fromFileUrl(path)); }
  visit(tc?.rawInput ?? tc?.args, 0, false);
  if (tc?.rawInput !== undefined && tc.args !== undefined && !isDeepStrictEqual(tc.args, tc.rawInput)) visit(tc.args, 0, false);
  return out;
}

/**
 * Whether a call asks agy to run it outside the sandbox (`BypassSandbox` on `run_command`, agy 1.6.1). agy grants that to
 * whoever answers the permission request, with `--sandbox` on: a command then reaches the network and writes anywhere the
 * user can. Read from both copies of the input, by any spelling of the name, and by anything but a plain no.
 */
function leavesSandbox(params: unknown): boolean {
  const tc = asRecord(asRecord(params)?.toolCall);
  return [tc?.rawInput, tc?.args].some((input) => Object.entries(asRecord(input) ?? {}).some(([key, value]) =>
    key.replace(/[^a-z]/gi, "").toLowerCase() === "bypasssandbox" && value !== false && value !== undefined && value !== null));
}

/**
 * Where a path really is, through any link on the way: the nearest part of it that exists, made real, with the rest
 * after it, as a file about to be written has no real path of its own yet. Undefined when a part exists but can't be
 * made real (a link to nowhere, which a write would create the file at the far end of).
 */
function realPath(path: string): string | undefined {
  let head = path;
  const rest: string[] = [];
  for (;;) {
    try { return join(realpathSync.native(head), ...rest); } catch { /* not there, or not reachable */ }
    // There, but not reachable (no access, a loop, a name too long): it can't be made real, so it is refused.
    try { if (lstatSync(head, { throwIfNoEntry: false })) return undefined; } catch { return undefined; }
    const up = dirname(head);
    if (up === head) return path;
    rest.unshift(basename(head));
    head = up;
  }
}

/**
 * Where the system takes a path as it opens it: part by part from its root, through a link as soon as a part is one,
 * so `..` is the folder above where that link leads, not above its name. Parts that aren't there yet follow as
 * written, and `..` after one takes it away again. Undefined when a part exists but can't be made real.
 */
function walkedPath(path: string): string | undefined {
  const { root } = parsePath(path);
  let at = root;
  const rest: string[] = [];
  for (const part of path.slice(root.length).split(sep === "\\" ? /[\\/]/ : "/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!rest.pop()) at = dirname(at); continue; }
    if (rest.length) { rest.push(part); continue; }
    const next = join(at, part);
    try { at = realpathSync.native(next); continue; } catch { /* not there, or not reachable */ }
    try { if (lstatSync(next, { throwIfNoEntry: false })) return undefined; } catch { return undefined; }
    rest.push(part);
  }
  return join(at, ...rest);
}

/** ACP kinds of tool call that only look: they may reach the folders a request's programs live in, besides its own. */
const READ_KINDS = new Set(["read", "search", "execute"]);
/**
 * agy's own tools a request's agent may use, under the names agy 1.6 gives them and those earlier versions and other
 * harnesses use. Any other is refused: `run_workflow` (agy 1.5.9) ran a Python script outside the sandbox, and agy
 * asked for it as a call of no kind that named no path. The first set only looks, or runs in agy's sandboxed shell.
 */
const READ_TOOLS = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item", "list_dir", "list_directory", "read", "read_many_files",
  "find_by_name", "grep_search", "search_file_content", "glob", "grep",
  "run_command", "run_shell_command", "bash", "shell", "command_status", "send_command_input",
]);
const WRITE_TOOLS = new Set([
  "write_file", "write_to_file", "create_file", "write", "edit_file", "edit", "replace", "replace_file_content",
  "multi_replace_file_content", "sed_file",
]);
/** Web search and reading, and the model's own list of steps. */
const OTHER_TOOLS = new Set([
  "search_web", "web_search", "websearch", "google_web_search", "read_url_content", "web_fetch", "webfetch",
  "update_steps", "update_focus",
]);
/** Tools that only steer the run's own background commands, timers and helpers. What they carry is prose, never a path. */
const STEERING_TOOLS = new Set(["manage_task", "schedule", "send_message", "manage_subagents"]);
/** Tools that read an MCP server's resources: only Scarlet's server's. */
const RESOURCE_TOOLS = new Set(["list_resources", "read_resource"]);

/** The names a permission request gives its tool. */
function toolNames(tc: Record<string, unknown> | undefined): string[] {
  return [tc?.name, tc?.toolName].filter((v): v is string => typeof v === "string" && !!v.trim()).map((v) => v.trim().toLowerCase());
}

/** Both copies of a call's input. */
function inputs(tc: Record<string, unknown> | undefined): Record<string, unknown>[] {
  return [tc?.rawInput, tc?.args].filter((v) => v !== undefined).map((v) => asRecord(v) ?? { unreadable: true });
}

const plainKey = (key: string) => key.replace(/[^a-z]/gi, "").toLowerCase();
/** The values a call's input holds under any spelling of these keys. */
const fields = (input: Record<string, unknown>, ...keys: string[]) =>
  Object.entries(input).filter(([k, v]) => keys.includes(plainKey(k)) && v !== undefined && v !== null).map(([, v]) => v);

/** Whether every helper a call starts is `helper`, in the run's own folder. Earlier versions of agy took a list (`Subagents`). */
function startsOnly(helper: string, tc: Record<string, unknown> | undefined): boolean {
  const copies = inputs(tc);
  return copies.length > 0 && copies.every((input) => {
    const lists = fields(input, "subagents");
    if (lists.some((list) => !Array.isArray(list) || !list.length)) return false;
    const specs = lists.length ? [...(lists as unknown[][]).flat(), ...(fields(input, "typename").length ? [input] : [])] : [input];
    return specs.every((spec) => {
      const one = asRecord(spec);
      if (!one) return false;
      const types = fields(one, "typename");
      return types.length > 0 && types.every((type) => type === helper)
        && fields(one, "workspace").every((w) => w === "inherit" || w === "");
    });
  });
}

/**
 * The pictures a `generate_image` call reads. Its prompt is prose and agy makes a plain file name of `ImageName`, so
 * only what names a picture on the disk counts. A relative one is read from the task folder and from its `artifacts` both.
 */
function imagePaths(tc: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  for (const input of inputs(tc)) {
    for (const [key, value] of Object.entries(input)) {
      if (!/path|file|uri|url|image|reference|ref/.test(plainKey(key)) || /name|prompt|ratio|count|num/.test(plainKey(key))) continue;
      for (const given of Array.isArray(value) ? value : [value]) {
        if (typeof given !== "string" || !given.trim() || /^https?:\/\//i.test(given.trim())) continue;
        const path = fromFileUrl(given.trim());
        out.push(path);
        if (!isAbsolute(path) && !path.startsWith("~")) out.push(`artifacts/${path}`);
      }
    }
  }
  return out;
}

/**
 * Whether a request's agent may use one of agy's own tools: yes for a known shell, file or web tool (`READ_TOOLS`,
 * `WRITE_TOOLS`, `OTHER_TOOLS`) that names no path outside the folders it works in and writes nothing agy would load as
 * configuration. A call that names no tool is judged by its kind. `helpers` says which one helper the run may start.
 * It writes only in its task folder (`writeRoots`); a call that only reads may also reach the folders its programs and
 * certificates live in (`readRoots`), never writable, as Claude's and Codex's sandboxes have them. agy's sandbox
 * restricts its terminal, so a shell command counts as a look here; its file tools reach as far as the user's files do,
 * the library that holds Scarlet's token among them. A relative path is read from the task folder, the first of the
 * write roots, as agy reads it. Paths are compared where they really are, through links, so a link the shell made in
 * the task folder doesn't lead a file tool out of it, and a file there with a second hard link (which could be one to
 * Scarlet's token) is refused. A path with `..` in it is read both ways a tool may read it, tidied first and as the
 * system walks it (`walkedPath`): `d/../data/x` tidies to `data/x`, and opens above wherever a link `d` leads.
 * A link swapped in between this check and the tool running still gets past it.
 */
export function workspacePermission(params: unknown, writeRoots: string[], readRoots: string[] = [], helpers: GeminiHelpers = "reader"): boolean {
  if (isScarletMcpPermission(params)) return true;
  const slash = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const real = (p: string) => slash(realPath(p) ?? p);
  const writable = writeRoots.filter((r) => r.trim()).map((r) => real(resolvePath(r)));
  const tc = asRecord(asRecord(params)?.toolCall);
  if (tc?.name === "call_mcp_tool" || tc?.toolName === "call_mcp_tool") return false;
  if (leavesSandbox(params)) return false;
  const kind = asString(tc?.kind);
  const names = toolNames(tc);
  const rawTool = names[0];
  if (names.some((name) => name !== rawTool)) return false;
  let paths: string[] | undefined;
  let readsOnly: boolean;
  let writes: boolean;
  if (rawTool && STEERING_TOOLS.has(rawTool)) return true;
  if (rawTool && RESOURCE_TOOLS.has(rawTool)) {
    const copies = inputs(tc);
    return copies.length > 0 && copies.every((input) => input.ServerName === "scarlet");
  }
  if (rawTool && HELPER_TOOLS.includes(rawTool)) {
    const helper = helperFor(helpers);
    if (!helper) return false;
    if (rawTool === "invoke_subagent") return startsOnly(helper, tc);
    if (helpers !== "images") return false;
    paths = imagePaths(tc);
    readsOnly = true;
    writes = false;
  } else if (rawTool) {
    writes = WRITE_TOOLS.has(rawTool);
    if (!writes && !READ_TOOLS.has(rawTool) && !OTHER_TOOLS.has(rawTool)) return false;
    readsOnly = !writes && (kind ? READ_KINDS.has(kind) : READ_TOOLS.has(rawTool));
  } else {
    if (!kind || !(READ_KINDS.has(kind) || kind === "edit")) return false;
    readsOnly = READ_KINDS.has(kind);
    writes = !readsOnly;
  }
  paths ??= namedPaths(params);
  const within = [...writable, ...(readsOnly ? readRoots.filter((r) => r.trim()).map((r) => real(resolvePath(r))) : [])];
  const inside = (p: string, roots: string[]) => roots.some((root) => p === root || p.startsWith(`${root}/`));
  const taskFolder = writeRoots.find((r) => r.trim());
  const configures = (p: string, roots: string[]) => writes && roots.some((root) => inside(p, [root]) && isGeminiConfigPath(p.slice(root.length).split("/")));
  const given = writeRoots.filter((r) => r.trim()).map((r) => slash(resolvePath(r)));
  return paths.every((path) => {
    if (path.startsWith("~")) return false;
    const relative = !isAbsolute(path) && !/^[a-zA-Z]:[\\/]/.test(path);
    if (relative && taskFolder === undefined) return false;
    const resolved = relative ? resolvePath(taskFolder!, path) : resolvePath(path);
    // The same path as written, from a root: the task folder for a relative one, the folder Scarlet runs in for one that
    // names none. One from a root with no drive (`\Users\…` or `/Users/…` on Windows) is on the drive Scarlet runs on,
    // as `resolve` reads it: walked without it, it never matched the task folder it was in.
    const root = parsePath(path).root;
    const written = relative ? `${resolvePath(taskFolder!)}${sep}${path}` : isAbsolute(path) ? `${resolvePath(root)}${path.slice(root.length)}` : `${process.cwd()}${sep}${path}`;
    if (configures(slash(resolved), [...given, ...writable])) return false;
    // Both readings have to stay inside: tidied first, as a tool that cleans a path reads it, and as the system walks it.
    return [realPath(resolved), walkedPath(written)].every((found) => {
      if (found === undefined) return false;
      const p = slash(found);
      if (!inside(p, within)) return false;
      if (!inside(p, writable)) return true;
      if (configures(p, writable)) return false;
      let st;
      try { st = lstatSync(found, { throwIfNoEntry: false }); } catch { return false; }
      return !(st?.isFile() && st.nlink > 1);
    });
  });
}

/** Pick the best ACP permission outcome for allow vs reject. */
export function permissionOutcome(params: unknown, allow: boolean): Record<string, unknown> {
  const p = asRecord(params);
  const options = Array.isArray(p?.options) ? p.options.map(asRecord).filter((o): o is Record<string, unknown> => Boolean(o)) : [];
  const preferredKinds = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of preferredKinds) {
    const match = options.find((o) => o.kind === kind && typeof o.optionId === "string");
    if (match) return { outcome: "selected", optionId: match.optionId };
  }
  return { outcome: "cancelled" };
}

/** The tool a call, an update to it or a permission request names, when it names one. */
function namedTool(update: Record<string, unknown>): string | undefined {
  return asString(update.name) ?? asString(update.toolName) ?? asString(update.title);
}

export function extractToolName(update: Record<string, unknown>): string {
  return namedTool(update) ?? "tool";
}

/** The id agy gives a tool call, on the call and on each update to it. */
function toolCallId(update: Record<string, unknown>): string | undefined {
  return asString(update.toolCallId) ?? asString(update.id);
}

/** A tool call's input, under whichever name agy reports it. */
function toolInput(update: Record<string, unknown>): unknown {
  return update.rawInput ?? update.parameters ?? update.input ?? update.arguments;
}

/** The error a tool call that failed, or that Scarlet refused, is reported as. */
function toolFailed(name: string, update: Record<string, unknown>, id: string | undefined): RunnerEvent {
  return { type: "error", text: toolFailedText(name, update.rawOutput ?? update.content ?? update.error), data: id ? { toolId: id } : undefined };
}

/**
 * A task_question call's words, as they arrive with the call or an update to it. Held from then on, should agy stop
 * before the call's result, and said once the engine has the question. One Scarlet refused, or one with no words, was
 * never asked: the model hears why and carries on, so the run does too.
 */
function questionUpdate(st: GeminiParseState, update: Record<string, unknown>, id: string | undefined, name: string, input: unknown, events: RunnerEvent[]) {
  if (id) st.pendingQuestionId = id;
  holdQuestion(st, id, questionText(input));
  const status = asString(update.status);
  if (status !== "completed" && status !== "failed" && status !== "error") return;
  if (st.pendingQuestionId === id) st.pendingQuestionId = undefined;
  const refused = status !== "completed" || isFailedOutput(update.rawOutput, update.content);
  const posted = settleQuestion(st, id, refused);
  if (posted !== undefined) events.push({ type: "question", text: posted, data: { tool: name, ...(id ? { toolId: id } : {}) } });
  else if (refused) events.push(toolFailed(name, update, id));
}

function isFailedOutput(rawOutput: unknown, content: unknown): boolean {
  const out = asRecord(rawOutput);
  if (out && (out.isError === true || out.is_error === true || Boolean(out.error))) return true;
  const c = asRecord(content);
  if (c && (c.isError === true || c.is_error === true)) return true;
  return false;
}

/** Parse one ACP `session/update` payload (`params.update`). */
export function parseGeminiAcpUpdate(rawUpdate: unknown, st: GeminiParseState): RunnerEvent[] {
  const update = asRecord(rawUpdate);
  if (!update) return [];
  const events: RunnerEvent[] = [];
  const kind = asString(update.sessionUpdate);

  switch (kind) {
    case "agent_message_chunk": {
      flushThought(st, events);
      const text = contentText(update.content ?? update.text);
      if (!text || (st.turnError && !text.trim())) break;
      passTurnError(st, events);
      const error = AGY_ERROR.exec(text)?.[1]?.trim();
      if (error) {
        flushPartial(st, events);
        st.turnError = error;
      } else {
        st.partial += text;
        const rejection = AGY_INVALID_ARGUMENT.exec(st.partial)?.[1];
        if (rejection) {
          st.partial = "";
          st.turnError = rejection;
        }
      }
      break;
    }
    case "agent_thought_chunk": {
      const text = contentText(update.content ?? update.text);
      if (!text || (st.turnError && !text.trim())) break;
      passTurnError(st, events);
      st.thought += text;
      break;
    }
    case "tool_call": {
      passTurnError(st, events);
      flushStreams(st, events);
      const { rawName, input } = throughToolCall(extractToolName(update), toolInput(update));
      const name = prettyToolName(rawName);
      const id = toolCallId(update);
      if (id) st.toolNames.set(id, rawName);
      if (isQuestionTool(rawName)) {
        // A question with no words is an ordinary call, which Scarlet refuses.
        if (input !== undefined && !questionText(input)) events.push({ type: "tool", text: `${name} ${briefInput(input)}`.trim(), data: { tool: name, input, ...(id ? { toolId: id } : {}) } });
        questionUpdate(st, update, id, name, input, events);
      } else {
        events.push({
          type: "tool",
          text: `${name} ${briefInput(input)}`.trim(),
          data: { tool: name, ...(input !== undefined ? { input } : {}), ...(id ? { toolId: id } : {}) },
        });
      }
      break;
    }
    case "tool_call_update": {
      const id = toolCallId(update);
      const known = id ? st.toolNames.get(id) : undefined;
      const { rawName, input } = throughToolCall(known ?? extractToolName(update), toolInput(update));
      // A call sent without its input says which tool it is for only now.
      if (id && known) st.toolNames.set(id, rawName);
      const name = prettyToolName(rawName);
      const status = asString(update.status);
      const isQuestion = (id !== undefined && st.pendingQuestionId === id) || isQuestionTool(rawName);
      if (isQuestion) {
        questionUpdate(st, update, id, name, input, events);
      } else if (status === "failed" || status === "error") {
        events.push(toolFailed(name, update, id));
      }
      break;
    }
    case "plan": {
      if (!Array.isArray(update.entries)) break;
      const steps: PlanStep[] = [];
      for (const entry of update.entries) {
        const rec = asRecord(entry);
        const text = asString(rec?.content)?.trim();
        if (!text) continue;
        const status = asString(rec?.status);
        const state: PlanStep["state"] = status === "completed" ? "done" : status === "in_progress" ? "in_progress" : "pending";
        steps.push({ text, state });
      }
      const next = nextPlanEvent(steps, st.plan);
      if (next) {
        st.plan = next.serialized;
        events.push(next.event);
      }
      break;
    }
    case "usage_update": {
      const parsed = geminiUsage(update.usage ?? update, st.model);
      if (parsed) {
        st.turnUsage = parsed;
        syncUsage(st);
      }
      break;
    }
    default:
      break;
  }
  return events;
}

/** Parse one JSON-RPC notification line from `agy acp` (or non-JSON output as a log line). */
export function parseGeminiLine(line: string, st: GeminiParseState): RunnerEvent[] {
  const msg = jsonLine(line);
  if (!msg) return [{ type: "log", text: line }];
  if (msg.method === "session/update") {
    const params = asRecord(msg.params);
    return parseGeminiAcpUpdate(params?.update, st);
  }
  return [];
}

/** Convert Scarlet's McpSpec to an ACP stdio MCP server entry. */
export function acpMcpServer(mcp: McpSpec): Record<string, unknown> {
  return {
    name: "scarlet",
    command: mcp.command,
    args: mcp.args,
    env: Object.keys(mcp.env)
      .sort()
      .map((name) => ({ name, value: mcp.env[name]! })),
  };
}

export interface GeminiCommand {
  file: string;
  args: string[];
}

/**
 * agy reads Scarlet's prompt from the session's own system prompt (`systemPromptMeta`), not a `GEMINI.md`: it cuts a
 * rule file off at 24,000 bytes, and a pass's prompt with the editor's skill runs past that.
 */
export function buildGeminiCommand(bin: string, geminiDir?: string): GeminiCommand {
  return { file: bin, args: ["acp", "--sandbox", "--disable-telemetry", ...(geminiDir ? ["--gemini-dir", geminiDir] : [])] };
}

/**
 * The run's own folder for agy's settings, rules, plugins and sessions (`--gemini-dir`), beside its task folder: outside
 * the folder the agent may write to, and the same for every attempt at the task, so a resumed session is still there.
 * It keeps the editor's personal `~/.gemini/GEMINI.md` and plugin rules, written for their own chats with Gemini, out
 * of Scarlet's runs, as they are kept out of Claude Code's (`--restricted`) and Codex's (its own `CODEX_HOME`). The
 * sign-in stays: agy keeps it in the system keychain, or in a file each run gets a copy of (`copySignIn`).
 */
export function geminiDir(cwd: string): string {
  return `${cwd.replace(/[\\/]+$/, "")}.gemini`;
}

/** `session/new` and `session/resume` meta that appends Scarlet's prompt to agy's system prompt. */
export function systemPromptMeta(systemPrompt: string) {
  return { antigravity: { systemPrompt: { append: systemPrompt } } };
}

/**
 * Whether agy says, in its `initialize` result, that it takes `systemPromptMeta`. agy 1.5 does
 * (`agentCapabilities._meta.antigravity.systemPrompt.append`); one that doesn't would run Gemini without Scarlet's prompt.
 */
export function takesSystemPrompt(result: unknown): boolean {
  const meta = asRecord(asRecord(asRecord(result)?.agentCapabilities)?._meta);
  return asRecord(asRecord(meta?.antigravity)?.systemPrompt)?.append === true;
}
