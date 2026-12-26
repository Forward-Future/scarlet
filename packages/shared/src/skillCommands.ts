/** Skill slash-command parsing and dialogue shortcut resolution. */
import { ownWords } from "./replyQuote.js";
import type { Skill } from "./skills.js";
import type { Task } from "./tasks.js";

/**
 * What a request is, known when it is sent: a dialogue pass, or a request about one staged cut of a pass. It sets what
 * the chat shows while Scarlet works. A pass shows the stages Scarlet measures and a request about one cut its own two;
 * any other request has no kind, and shows the plan its agent lays out.
 */
export type RunKind = "pass" | "cut";

/** Punctuation may wrap a command. Require a word boundary after it all, so /clip.mov and /path/to/file stay paths. */
export function skillCommands(draft: string) {
  return Array.from(ownWords(draft).matchAll(/(?:^|[\s([{"'“‘])(\/([a-z0-9][a-z0-9-]*)?)(?=[.,;:!?…)\]}"'”’]*(?:\s|$))/gi), match => {
    const end = match.index + match[0].length;
    return { start: end - match[1]!.length, end, name: (match[2] ?? "").toLowerCase() };
  });
}

type DialogueOperation = NonNullable<Task["context"]["dialogueOperation"]>;

/**
 * Scarlet's own commands. Each starts one of the engine's operations whether or not any skill guides it, so deleting,
 * renaming or rewriting a skill never takes the operation away, and a skill another editor writes from scratch works
 * the same as the one Scarlet ships. A skill attaches to a command in its own words: going by the command's name, or
 * naming it under `runs:` in its header, it is that command's guide, and calling it in its text (`/name`, or
 * `extends:`) its own command starts the same operation. Code knows a skill only by what its file says, never by its name: this list is the engine's, and the one
 * place a command's name is written.
 */
export const BUILT_IN_COMMANDS: ReadonlyArray<{ name: string; operation: Exclude<DialogueOperation, "none">; description: string }> = [
  { name: "dialogue-pass", operation: "first-cut", description: "Make a first dialogue cut of the edit, or of the selected passage." },
  { name: "tighten-pauses-here", operation: "local-pauses", description: "Tighten only pauses in the selected passage or around the playhead." },
];

const builtIn = (name: string) => BUILT_IN_COMMANDS.find(command => command.name === name);

/** The built-in command that starts an operation. */
export function builtInCommand(operation: Exclude<DialogueOperation, "none">) {
  return BUILT_IN_COMMANDS.find(command => command.operation === operation)!;
}

/** A list in a skill's header (`key: a, b`, or `[a, b]`), as command names. */
function headerList(content: string, key: string): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  const value = front && new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(front[1]!)?.[1]?.trim().replace(/^\[|\]$/g, "");
  return (value ?? "").split(",").map(name => name.trim().replace(/^["']|["']$/g, "").replace(/^\//, "").toLowerCase()).filter(Boolean);
}

/** An explicit command can opt into an editing task's model for the whole request. Unlike runs,
 * this is never inherited from a guide or a skill used on an earlier edit. */
export function skillLeadTasks(skill: Pick<Skill, "content">): string[] {
  return headerList(skill.content, "lead-task");
}

/** The built-in commands a skill guides, from `runs:` in its header. */
export function skillRuns(skill: Pick<Skill, "content">): string[] {
  return headerList(skill.content, "runs").filter(name => builtIn(name));
}

/**
 * Everything a skill's header says it guides under `runs:`: Scarlet's built-in commands, and the kinds of work the
 * editor gives other models in Settings → Models, by their id (`runs: motion-graphics`). A hand-off of that kind carries
 * the skill in full, whatever the skill is called.
 */
export function skillGuides(skill: Pick<Skill, "content">): string[] {
  return headerList(skill.content, "runs");
}

/**
 * What a guide says it is to be read before, from `read-before:` in its header: Scarlet's tools, and steps, effects and
 * settings of an edit (`graphic_render, splitJoin, denoise`). A run that starts such work with only the guide's
 * description, or without it, is told once that the guide is there (`unreadGuideNote` in packages/mcp).
 */
export function skillReadBefore(skill: Pick<Skill, "content">): string[] {
  return headerList(skill.content, "read-before");
}

/** Work already covered when this guide is present, without suggesting it on unrelated requests. */
export function skillCovers(skill: Pick<Skill, "content">): string[] {
  return [...skillReadBefore(skill), ...headerList(skill.content, "covers")];
}

/**
 * The guides a skill calls only for what the editor may ask for beside it, such as captions or a hook, from
 * `on-request:` in its header. A prompt carries those as a description to read from, and the rest in full.
 */
export function skillOnRequest(skill: Pick<Skill, "content">): string[] {
  return headerList(skill.content, "on-request");
}

/** A guide in the editor's library whose text a run doesn't have, and what the guide says it is to be read before. */
export interface UnreadGuide { id: string; name: string; before: string[] }

/** The enabled skills that guide a built-in command. */
export function commandGuides(command: string, library: readonly Skill[]): Skill[] {
  return library.filter(skill => skill.enabled && skillRuns(skill).includes(command));
}

/** The enabled skills a name calls: the one it means (`calledSkill`), else the skills that guide the built-in command by it. */
export function guidesFor(name: string, library: readonly Skill[]): Skill[] {
  const named = calledSkill(name, library);
  return named ? [named] : builtIn(name) ? commandGuides(name, library) : [];
}

/**
 * The enabled skill that a name called in another skill's text means: the one that goes by it, else the stock skill the
 * editor gave another name, which the workflows Scarlet ships still call by its first. What guides a built-in command
 * is said in each skill's own header (`commandGuides`).
 */
export function calledSkill(name: string, library: readonly Skill[]): Skill | undefined {
  return library.find(skill => skill.enabled && skill.name === name)
    ?? (builtIn(name) ? undefined : library.find(skill => skill.enabled && skill.bundledName === name));
}

/**
 * What a prompt carries of a workflow it leaves to be read when it applies (rule 17), in place of its text, after its
 * name and description.
 */
export function skillLookupLine(id: string): string {
  return `Read this workflow when it applies using skills_list with skillId "${id}".`;
}

/** A skill a prompt carries only as its name, description and the line that says how to read it. */
export function skillLeftToRead(skill: Pick<Skill, "id" | "content">): boolean {
  return skill.content === skillLookupLine(skill.id);
}

/** Explicit inheritance is unconditional. A call in the body can apply to just one part of the job. */
export function skillInherits(skill: Pick<Skill, "content">): string[] {
  return headerList(skill.content, "extends");
}

/**
 * The guides a skill builds on, in the order it names them. It names one by calling it in its text, `/name`, at the
 * place it applies, with what it changes written beside the call; or in its header, `extends: name`, several with
 * commas between them. An editor's own style ("cut my joins tighter, frame my demos my way") then runs with the guides
 * it adds to, and their later improvements reach it, instead of a copy of each guide drifting apart from it. A name is
 * a guide when the library has a skill by it, or a built-in command, which the caller checks.
 */
export function skillExtends(skill: Pick<Skill, "content"> & Partial<Pick<Skill, "name">>): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(skill.content);
  const header = skillInherits(skill);
  const body = skill.content.slice(front?.[0].length ?? 0);
  const called = skillCommands(body).map(command => command.name).filter(Boolean);
  const own = skill.name ?? (front && /^name:[ \t]*(.*)$/m.exec(front[1]!)?.[1]?.trim());
  return [...new Set([...header, ...called])].filter(name => name !== own);
}

/**
 * The operation a skill's own command starts: the command it guides, else the one a guide or command it builds on
 * starts, followed through the library.
 */
export function skillOperation(skill: Skill, library: readonly Skill[], seen = new Set<string>()): DialogueOperation | undefined {
  seen.add(skill.id);
  const own = skillRuns(skill)[0];
  if (own) return builtIn(own)!.operation;
  // An optional call can supply advice later. It cannot set the scope of this request.
  const optional = skillOnRequest(skill);
  for (const base of skillExtends(skill)) {
    if (optional.includes(base)) continue;
    const guide = calledSkill(base, library);
    const operation = (guide && !seen.has(guide.id) && skillOperation(guide, library, seen)) || builtIn(base)?.operation;
    if (operation) return operation;
  }
}

/**
 * The operation a command starts. Scarlet's own command names are reserved: typed, one always starts its operation,
 * with whatever skill guides it (one by the same name, or one whose header `runs:` it) or none. Any other name is a
 * skill's, switched on, and starts what that skill's header and calls say.
 */
export function dialogueShortcut(name: string, library: readonly Skill[]): DialogueOperation | undefined {
  const command = builtIn(name);
  if (command) return command.operation;
  const entry = library.find(skill => skill.name === name);
  return entry?.enabled ? skillOperation(entry, library) : undefined;
}

/** Resolve the last explicit product shortcut against the library at the time the editor sent it. */
export function dialogueCommand(text: string, library: readonly Skill[] = []): DialogueOperation | undefined {
  let chosen: DialogueOperation | undefined;
  for (const { name } of skillCommands(text)) chosen = dialogueShortcut(name, library) ?? chosen;
  return chosen;
}

/** Older tasks can lack a recorded operation. Their message and subsequent editor answers identify the shortcut. */
export function taskDialogueOperation(task: Pick<Task, "context" | "instruction">, answers: readonly string[] = [], library: readonly Skill[] = []): DialogueOperation {
  if (task.context.dialogueOperation !== undefined) return task.context.dialogueOperation;
  let chosen = dialogueCommand(task.context.message ?? task.instruction, library) ?? "none";
  for (const answer of answers) chosen = dialogueCommand(answer, library) ?? chosen;
  return chosen;
}

export function taskRunKind(task: Pick<Task, "context" | "instruction">): RunKind | undefined {
  if (task.context.cutIndex !== undefined) return "cut";
  if (task.context.editIndex === undefined && taskDialogueOperation(task) !== "none") return "pass";
}
