import { create } from "zustand";
import { BUILT_IN_COMMANDS, commandGuides, dialogueShortcut, skillCommands, type Skill, type UpsertSkillRequest } from "@scarlet/shared";
import { errorMessage } from "../lib/client";
import { computerApi, sameComputer } from "../lib/computerApi";
import { changedDuringLoad } from "./changedDuringLoad";

interface SkillsState {
  skills: Skill[];
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  load(): Promise<void>;
  apply(skill: Skill): void;
  create(body: UpsertSkillRequest): Promise<Skill>;
  update(id: string, body: Partial<UpsertSkillRequest>): Promise<Skill>;
  remove(id: string): Promise<void>;
}

/** Why Skills needs the editor: a skill whose same lines were changed on two of their computers, or by them and Learn. */
export function useSkillConflict(): string | undefined {
  const skill = useSkillsStore(s => s.skills.find(skill => skill.conflicts?.length));
  if (!skill) return undefined;
  return skill.conflicts![0]!.learnSessionId ? `“${skill.name}” was also changed in Learn` : `“${skill.name}” was changed on two computers`;
}

export type SkillCommand = Skill & { alias?: true };

export function sortSkillCommands<T extends Pick<Skill, "name" | "favorite">>(skills: T[]): T[] {
  return skills.sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || a.name.localeCompare(b.name));
}

export function enabledSkills(library: Skill[]): SkillCommand[] {
  const commands: SkillCommand[] = library.filter(skill => skill.enabled);
  // Scarlet's own commands are listed through the skill that guides them (the first by name when several do), under
  // the command's name, unless a skill already goes by it. One with no guide still runs when typed.
  for (const command of BUILT_IN_COMMANDS) {
    if (library.some(skill => skill.name === command.name)) continue;
    const guide = commandGuides(command.name, library).sort((a, b) => a.name.localeCompare(b.name))[0];
    if (guide) commands.push({ ...guide, name: command.name, favorite: undefined, alias: true, description: command.description });
  }
  return sortSkillCommands(commands);
}

export { skillCommands };

/** A pasted command may be sent before the picker finishes loading. */
export async function commandSkillIds(draft: string): Promise<string[] | undefined> {
  const names = new Set(skillCommands(draft).map(command => command.name).filter(Boolean));
  if (!names.size) return;
  const library = useSkillsStore.getState();
  if (library.status !== "ready") await library.load();
  const { skills, error } = useSkillsStore.getState();
  if (error) throw new Error(error);
  const available = enabledSkills(skills);
  const ids = new Set<string>();
  for (const name of names) {
    const skill = available.find(s => s.name === name);
    if (skill) ids.add(skill.id);
    else if (!dialogueShortcut(name, skills)) throw new Error(`No enabled skill named /${name}.`);
  }
  return ids.size ? [...ids] : undefined;
}

let loading: { job: Promise<void>; current(): boolean } | undefined;
/** Skills saved, reported or removed while a read of the library was on its way: newer than that read. */
const changes = changedDuringLoad<Skill>();

export const useSkillsStore = create<SkillsState>((set, get) => ({
  skills: [],
  status: "idle",
  error: null,
  load() {
    if (loading?.current()) return loading.job;
    set({ status: "loading", error: null });
    const read = changes.begin();
    const current = sameComputer();
    const job = computerApi().skills()
      .then(({ skills }) => { if (current()) set({ skills: read.merge(skills).sort((a, b) => a.name.localeCompare(b.name)), status: "ready", error: null }); })
      .catch(err => { if (current()) set({ status: "error", error: errorMessage(err) }); })
      .finally(() => { if (loading?.job === job) loading = undefined; read.end(); });
    loading = { job, current };
    return job;
  },
  apply(skill) {
    changes.set(skill.id, skill);
    const rest = get().skills.filter((s) => s.id !== skill.id);
    set({ skills: [...rest, skill].sort((a, b) => a.name.localeCompare(b.name)) });
  },
  async create(body) {
    const { skill } = await computerApi().createSkill(body);
    get().apply(skill);
    return skill;
  },
  async update(id, body) {
    const prev = get().skills.find((s) => s.id === id);
    if (prev) {
      const optimistic: Skill = { ...prev, ...body, agents: body.agents ?? prev.agents, enabled: body.enabled ?? prev.enabled };
      if (body.favorite === false) delete optimistic.favorite;
      get().apply(optimistic);
    }
    try {
      const { skill } = await computerApi().updateSkill(id, body);
      get().apply(skill);
      return skill;
    } catch (err) {
      if (prev) get().apply(prev);
      throw err;
    }
  },
  async remove(id) {
    await computerApi().deleteSkill(id);
    changes.set(id, null);
    set({ skills: get().skills.filter((s) => s.id !== id) });
  },
}));
