import { expect, it } from "vitest";
import type { Learning, Skill } from "@scarlet/shared";
import { requireApprovedLearningEdit } from "./learnings.js";

const body = (lines: string[]) => lines.map(line => `- ${line}`).join("\n");
const skill = (lines: string[]) => ({ name: "house-rules", description: "House rules", content: `---\nname: house-rules\ndescription: House rules\n---\n\n${body(lines)}\n` }) as Skill;
const rule = (id: string, rule: string, replaces?: string[]) => ({ id, rule, ...(replaces && { replaces }) }) as Learning;
/** The rules a save of `lines` carries, by id. */
const carried = (saved: Skill, lines: string[], approved: Learning[]) =>
  requireApprovedLearningEdit(saved, { description: saved.description, instructions: body(lines) }, approved).map(l => l.id);

it("turns down a save of ten rules about as fast as it takes one", () => {
  const sounds = ["laughs", "sighs", "breaths", "restarts", "countdowns", "greetings", "stumbles", "asides", "coughs", "applause"];
  const passage = (sound: string) => `Cut all ${sound} as soon as they start.`;
  // The skill uses every word of the rules already, as a long one does.
  const said = ["Always handle a pause the way the last video did.", ...sounds.map(passage),
    ...Array.from({ length: 40 }, (_, i) => `Leave ${i + 1} tenths after the speaker makes point ${i + 1} of the list.`)];
  const added = sounds.map(sound => rule(sound, `Always handle ${sound} the way the last video did.`));
  const replacing = sounds.map((sound, i) => ({ ...added[i]!, replaces: [passage(sound)] }));
  const saves = [
    { lines: [...said, ...added.map(l => l.rule)], rules: added },
    { lines: said.map(line => replacing.find(l => l.replaces[0] === line)?.rule ?? line), rules: replacing },
  ];
  for (const { lines, rules } of saves) {
    expect(carried(skill(said), lines, rules)).toEqual(sounds);
    // The engine has one thread: everything the editor does waits while it reads the save. Counted in the work it
    // takes, since the clock also counts what else the computer is busy with.
    const before = process.cpuUsage();
    expect(() => carried(skill(said), lines.map(line => line.replace("Leave 40", "Give 40")), rules)).toThrow("Save the approved wording");
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1_000_000).toBeLessThan(0.5);
  }
});

it("takes a rule the skill already said, one another rule holds, and one left by trimming a passage", () => {
  const said = ["Keep the first laugh.", "Cut every pause, sigh and breath over a second."];
  // Already there, it is left where the skill has it.
  expect(carried(skill(said), [...said, "Never cut a laugh."], [rule("known", "Keep the first laugh."), rule("new", "Never cut a laugh.")])).toEqual(["known", "new"]);
  // A longer rule holds a shorter one, whichever was approved first.
  const short = rule("short", "never cut a laugh"), long = rule("long", "Never cut a laugh or a sigh.");
  for (const approved of [[short, long], [long, short]]) expect(carried(skill(said), [...said, long.rule], approved)).toEqual(approved.map(l => l.id));
  // The passage reads as the rule once the rest of it is taken out.
  expect(carried(skill(said), [said[0]!, "Cut every pause over a second."], [rule("trim", "Cut every pause over a second.", [said[1]!])])).toEqual(["trim"]);
});
