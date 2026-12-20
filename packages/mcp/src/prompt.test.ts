import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { skillLeftToRead, skillLookupLine, type AgentCapabilities, type Skill } from "@scarlet/shared";
import { createProject, emptyTimeline, makeMediaClip, type Change } from "@scarlet/timeline";
import { buildPromptParts, buildSystemPrompt, PLAN_STEPS, SCARLET_INTRO, stripFrontmatter } from "./prompt.js";

const skill = (over: Partial<Skill> = {}): Skill => ({ id: "skl_house", name: "house-style", description: "Our house rules for interviews.",
  content: "---\nname: house-style\ndescription: Our house rules for interviews.\n---\n# House style\n\nNever cut laughter.", scope: "team", ownerId: null,
  projectId: null, agents: [], enabled: true, version: 2, ...over });

it("asks for an optional unsent follow-up only when enabled for the closing reply", () => {
  const input = { project: "Interview", skills: [], progressStages: true };
  const off = buildPromptParts(input);
  const on = buildPromptParts({ ...input, promptSuggestions: true });
  expect(off.systemPrompt).not.toContain("SCARLET_NEXT_PROMPT:");
  expect(on.contextMessage).toBe(off.contextMessage);
  expect(on.systemPrompt).toContain("SCARLET_NEXT_PROMPT:");
  expect(on.systemPrompt).toContain("self-contained request about the video in the editor’s language and voice");
  expect(on.systemPrompt).toContain("Never act on it or treat it as approval");
  expect(buildPromptParts({ ...input, promptSuggestions: true, handOff: { name: "Titles", request: "Add names" } }).systemPrompt)
    .not.toContain("SCARLET_NEXT_PROMPT:");
});

it("keeps dialogue take-selection advice in the selected skill", () => {
  const advice = "A retake can begin just beyond the passage";
  const project = "Captioning project.";
  const caption = buildSystemPrompt({ project, skills: [skill({ content: "Set captions in sentence case." })] });
  expect(caption).toContain("only saved edits kept");
  expect(caption).not.toMatch(/retake can|better version may come later|a passage of a few minutes/i);
  const dialogue = readFileSync(new URL("../../../skills/dialogue-pass/SKILL.md", import.meta.url), "utf8");
  expect(buildSystemPrompt({ project, skills: [skill({ name: "dialogue-pass", content: dialogue })] })).toContain(advice);
});

it("answers a question without editing, and offers any fix it sees for the editor to say yes to", () => {
  // "Why was this page shown?" got an answer and a suggested edit the editor never asked for (2026-11-29).
  const prompt = buildSystemPrompt({ project: "A project.", skills: [] });
  expect(prompt).toContain("When the editor only asks a question");
  expect(prompt).toContain("change nothing: no edit, suggestion or alternative");
  expect(prompt).toContain("offer it with `task_question`");
  expect(prompt).toContain("make it as a requested edit only once they say yes");
});

it("reads an editor's style after the guide it builds on, and has it win where they differ", () => {
  const guide = skill({ id: "skl_dp", name: "dialogue-pass", content: "---\nname: dialogue-pass\ndescription: Cut dialogue.\n---\nAbout a quarter second at a join." });
  const style = skill({ id: "skl_me", name: "my-style", content: "---\nname: my-style\ndescription: Mine.\nextends: dialogue-pass\n---\nA tenth of a second at a join." });
  const prompt = buildSystemPrompt({ project: "A project.", skills: [guide, style] });
  expect(prompt.indexOf("## dialogue-pass")).toBeLessThan(prompt.indexOf("## my-style"));
  expect(prompt).toContain("This builds on dialogue-pass, above. Where the two differ, follow this one.");
  // A style can build on several guides: each is read first, and the ones that aren't in the prompt go unmentioned.
  const framing = skill({ id: "skl_fs", name: "frame-screen", content: "---\nname: frame-screen\ndescription: Frame the screen.\n---\nFill the video." });
  const both = skill({ id: "skl_all", name: "my-edit", content: "---\nname: my-edit\ndescription: Mine.\nextends: dialogue-pass, frame-screen, punch-in\n---\nMy camera sits bottom right." });
  expect(buildSystemPrompt({ project: "A project.", skills: [guide, framing, both] }))
    .toContain("This builds on dialogue-pass and frame-screen, above. Where it and one of them differ, follow this one.");
  // A guide can be called in the text where it applies, with no header: it reads the same, and says how it is called.
  const inline = skill({ id: "skl_in", name: "my-demo", content: "---\nname: my-demo\ndescription: Mine.\n---\n## Show the demo\n\n/frame-screen, with these changes: my camera sits bottom right." });
  const called = buildSystemPrompt({ project: "A project.", skills: [framing, inline] });
  expect(called.indexOf("## frame-screen")).toBeLessThan(called.indexOf("## my-demo"));
  expect(called).toContain("This builds on frame-screen, above, and calls it as /name where it applies, with what it changes beside the call. Where the two differ, follow this one.");
  // Alone, it says nothing about a guide that isn't there.
  expect(buildSystemPrompt({ project: "A project.", skills: [style] })).not.toContain("builds on");
});

it("says where each guide a skill builds on is, and which are only described, never calling one it never read 'above'", () => {
  // A follow-up carries the editor's style in full and a stock guide under it as one lookup line; every guide was called
  // "above" until 2026-12-13.
  const lookup = skill({ id: "skl_dp", name: "dialogue-pass", content: skillLookupLine("skl_dp") });
  const style = skill({ id: "skl_me", name: "my-style", content: "---\nname: my-style\ndescription: Mine.\nextends: dialogue-pass\n---\nA tenth of a second at a join." });
  expect(buildSystemPrompt({ project: "A project.", skills: [lookup, style] }))
    .toContain("This builds on dialogue-pass. Only the description of dialogue-pass is here: read it with skills_list where this needs it. Where the two differ, follow this one.");
  // One the prompt has in full after it is below; read and unread together, each is placed.
  const framing = skill({ id: "skl_fs", name: "frame-screen", content: "---\nname: frame-screen\ndescription: Frame the screen.\n---\nFill the video." });
  const zooms = skill({ id: "skl_pi", name: "punch-in", content: "---\nname: punch-in\ndescription: Punch in.\n---\nPush in on the point." });
  const mine = skill({ id: "skl_all", name: "my-edit", content: "---\nname: my-edit\ndescription: Mine.\nextends: dialogue-pass, frame-screen, punch-in\n---\nMy camera sits bottom right." });
  expect(buildSystemPrompt({ project: "A project.", skills: [lookup, framing, mine, zooms] }))
    .toContain("This builds on frame-screen, above, punch-in, below, and dialogue-pass. Only the description of dialogue-pass is here: read it with skills_list where this needs it. Where it and one of them differ, follow this one.");
  expect(skillLeftToRead(lookup)).toBe(true);
  expect(skillLeftToRead(framing)).toBe(false);
});

it("names a stock guide the editor renamed by the name it has now, with the one the skill calls it by", () => {
  const guide = skill({ id: "skl_fs", name: "my-framing", bundledName: "frame-screen", content: "---\nname: my-framing\ndescription: Frame the screen.\n---\nFill the video. Never /frame-screen a full-screen camera." });
  const mine = skill({ id: "skl_in", name: "my-demo", content: "---\nname: my-demo\ndescription: Mine.\n---\n## Show the demo\n\n/frame-screen, with these changes: my camera sits bottom right." });
  const full = buildSystemPrompt({ project: "A project.", skills: [guide, mine] });
  expect(full).toContain("This builds on my-framing (called frame-screen here), above, and calls it as /name where it applies, with what it changes beside the call. Where the two differ, follow this one.");
  // Its own text can still say its first name. It doesn't build on itself.
  expect(full.match(/This builds on/g)).toHaveLength(1);
  expect(buildSystemPrompt({ project: "A project.", skills: [{ ...guide, content: skillLookupLine(guide.id) }, mine] }))
    .toContain("This builds on my-framing (called frame-screen here), and calls it as /name where it applies, with what it changes beside the call. Only the description of my-framing is here: read it with skills_list where this needs it.");
});

it("puts a skill's own headings under its name, and leaves code as it is", () => {
  // At the level each was written, a skill's title and sections read as skills of their own beside it.
  const guide = skill({ content: "---\nname: house-style\n---\n# House style\n\n## When requested\n\n#### Captions\n\n##### Small print\n\n```sh\n# not a heading\n```\n\n#tag stays." });
  const prompt = buildSystemPrompt({ project: "A project.", skills: [guide] });
  expect(prompt).toContain("## house-style\n\nOur house rules for interviews.\n\n### House style\n\n#### When requested\n\n###### Captions\n\n###### Small print\n\n```sh\n# not a heading\n```\n\n#tag stays.");
});

describe("the prompt for revising a skill", () => {
  it("is about the skill alone: its description and instructions as they stand, then what an editing agent is told", () => {
    const prompt = buildSystemPrompt({ project: "A project the task only borrows.", editSkill: skill(), skills: [skill({ id: "other", name: "other-skill", content: "Other brief." })],
      task: { kind: "skill_edit", instruction: "Keep the laughs, cut the coughs.", agent: "claude", context: { skillId: "skl_house" } } });
    expect(prompt.startsWith("# You are revising a skill in Scarlet")).toBe(true);
    expect(prompt).toContain("# The skill: house-style\n\n## Description\n\nAgents read this line to decide when the skill applies.\n\nOur house rules for interviews.\n\n## Instructions\n\n# House style\n\nNever cut laughter.");
    // The header is Scarlet's to keep, so the model never sees it.
    expect(prompt).not.toContain("name: house-style\n");
    // Scarlet's own guide stays in the static prefix before the skill, for prompt caching.
    expect(prompt).toContain(SCARLET_INTRO);
    expect(prompt.indexOf(SCARLET_INTRO)).toBeLessThan(prompt.indexOf("# The skill: house-style"));
    // No project and no other skill is in it.
    expect(prompt).not.toContain("A project the task only borrows.");
    expect(prompt).not.toContain("Other brief.");
    expect(prompt).not.toContain("# Your task");
  });

  it("has an approved rule worked into the whole skill, rewriting what it contradicts, and an editor's own change kept to what they asked", () => {
    const learned = buildSystemPrompt({ project: "", editSkill: skill(), skills: [],
      task: { kind: "skill_edit", instruction: "Work this standing rule into the skill: “Cut a laugh short.”", agent: "claude", context: { skillId: "skl_house", learningId: "lrn_1" } } });
    expect(learned).toContain("Read the whole skill and revise it so the rule is part of it rather than added on");
    expect(learned).toContain("take out approved passages it contradicts or repeats, so the skill says one thing.");
    expect(learned).toContain("leave that rule out and ask the editor with `task_question`");
    expect(learned).toContain("Ask separately for each unresolved rule and save the other approved rules together");
    expect(learned).toContain("In Learnings, questions do not pause this run.");
    expect(learned).toContain("Leave questions and quotations out of your reply.");
    expect(learned).not.toContain("end by quoting");
    const asked = buildSystemPrompt({ project: "", editSkill: skill(), skills: [],
      task: { kind: "skill_edit", instruction: "Keep the laughs.", agent: "claude", context: { skillId: "skl_house" } } });
    expect(asked).toContain("Change what it asks for and leave the rest of the skill as they have it.");
    expect(asked).toContain("telling the editor what you changed. If the request");
    expect(asked).toContain("- `task_question` hands a decision to the editor");
    for (const absent of ["revise it so the rule is part of it", "quoting anything the rule replaced"]) expect(asked).not.toContain(absent);
  });

  it("says when the skill has no description or instructions yet, and carries the editor's earlier answers", () => {
    const prompt = buildSystemPrompt({ project: "", editSkill: skill({ description: "  ", content: "---\nname: house-style\n---\n" }), skills: [],
      qa: [{ question: " Which interviews? ", answer: " The long ones. " }] });
    expect(prompt).toContain("## Description\n\nAgents read this line to decide when the skill applies.\n\n(none)\n\n## Instructions\n\n(empty)");
    expect(prompt).toContain('1. You asked: "Which interviews?"\n   The editor answered: "The long ones."');
    expect(prompt.indexOf(SCARLET_INTRO)).toBeLessThan(prompt.indexOf("# Earlier questions and answers"));
  });
});

describe("the prompt for reading a request for a standing rule", () => {
  const check = { said: "Any time I’m on camera, go full screen.", usedSkills: [], earlier: [], rules: [],
    skills: [{ id: "skl_house", name: "house-style", description: " Our house rules for interviews. " }, { id: "skl_bare", name: "bare", description: "" }] };

  it("is about the request alone: what it was about, what came before, the editor's skills and the rules Scarlet has", () => {
    const prompt = buildSystemPrompt({ project: "A project the task only borrows.", skills: [skill()], learningCheck: { ...check,
      about: "They said it about one cut Scarlet made at 2:05.", usedSkills: ["frame-screen"],
      earlier: [{ said: "Tighten the intro." }, { said: "cut tail frames", about: "a cut first-cut-dialogue made", elsewhere: true }],
      rules: [{ rule: "Never cut laughter.", skill: "house-style", state: "saved" }, { rule: "Keep the cold open.", skill: "bare", state: "offered" }] } });
    expect(prompt.startsWith("# You are listening for standing rules in Scarlet")).toBe(true);
    expect(prompt).toContain("# The request\n\nThey said it about one cut Scarlet made at 2:05.\n\nThey chose this skill for it: frame-screen.\n\n" +
      "What they asked before, oldest first:\n- “Tighten the intro.”\n- “cut tail frames” (about a cut first-cut-dialogue made) (in another video)");
    expect(prompt).toContain("# The editor’s skills\n\n- house-style (skl_house): Our house rules for interviews.\n- bare (skl_bare): no description");
    expect(prompt).toContain("# Rules Scarlet already has\n\n- “Never cut laughter.” (saved in house-style)\n- “Keep the cold open.” (offered for bare)");
    // The editor's words are the run's instruction, so the prompt doesn't repeat them. It carries no project, no skill's
    // instructions and nothing about editing.
    for (const absent of [check.said, "A project the task only borrows.", "Never cut laughter.\n", "# House style", SCARLET_INTRO, PLAN_STEPS]) expect(prompt).not.toContain(absent);
    // It reads the skill a rule goes into before offering it, so the editor sees what the rule would change, and a
    // rule the skill already has isn't offered.
    expect(prompt).toContain("read the skill it belongs in, in full, with `skills_list`, then offer it with `learning_suggest`");
    // How many rules to offer, and whether earlier rules cover the same decisions, are said once: by learning_suggest's
    // description and what it reports, not here as rules the tool once enforced.
    expect(prompt).not.toContain("Offer at most one rule");
    expect(prompt).not.toContain("Never offer a rule from decisions");
    expect(prompt).toContain("beside what the skill says that it would change");
    expect(prompt).toContain("a rule the skill or a rule listed below already says, in any wording");
    // A rule is offered only when the editor said it as one, or when the same kind of fix keeps coming back: a single
    // note about one join was offered as "play back each join and adjust it" (2026-11-20).
    expect(prompt).toContain("It does in only these cases:\n- They said it as a rule themselves: their words are about every video or every time");
    expect(prompt).toContain("- The same kind of fix keeps coming back: at least two of their earlier requests below asked for the same kind of change to what a skill made as this one does.");
    expect(prompt).toContain("a note about this video, this moment or this cut that hasn’t come up before, however general it could be made");
    expect(prompt).toContain("a rule that only tells the agent to do its work well (check, play back, adjust as needed) without saying what the editor wants");
    // A rule is the principle, never the case it came from.
    expect(prompt).toContain("write the principle behind what they said or decided, not its instances: no words, names, times or moments from this video or the requests");
  });

  it("shows the editor's recent decisions with ids to cite, and the rules they declined", () => {
    const prompt = buildSystemPrompt({ project: "", skills: [], learningCheck: { ...check,
      decided: [
        { id: "rejected:chg_a:2", decision: "rejected", label: "Pause cut to 0.2 s", details: ["a pause cut, 0.62 s long", "Scarlet’s reason: “Long gap.”"], madeBy: ["dialogue-pass"] },
        { id: "kept:chg_b:0", decision: "kept", label: "Laugh kept", elsewhere: true, ruleFrom: "Keep a laugh in." },
        { id: "revised:tsk_r", decision: "revised", label: "Cut at 1:12", note: "Too tight." },
      ],
      rules: [{ rule: "Never cut a laugh.", skill: "house-style", state: "declined" }] } });
    expect(prompt).toContain("# What they decided lately\n\nOn cuts and edits Scarlet made, oldest first, each with the id to cite it by:\n" +
      "- `rejected:chg_a:2` Rejected: Pause cut to 0.2 s; a pause cut, 0.62 s long; Scarlet’s reason: “Long gap.”; made with dialogue-pass\n" +
      "- `kept:chg_b:0` Kept: Laugh kept; in another video; already behind the rule “Keep a laugh in.”\n" +
      "- `revised:tsk_r` Revised: Cut at 1:12, saying “Too tight.”");
    // A pattern in what they decided is a rule, cited by its decisions; the model decides whether there is one.
    expect(prompt).toContain("- Their decisions keep pointing the same way: they kept, rejected or revised the same kind of cut or edit a skill made");
    expect(prompt).toContain("with the decisions it comes from in `from`");
    // A rule they declined isn't offered again, in any wording.
    expect(prompt).toContain("- “Never cut a laugh.” (declined by the editor for house-style)");
    expect(prompt).toContain("a rule the editor declined, in any wording");
  });

  it("reads the decisions on a request whose review the editor just finished, quoting what they asked", () => {
    const prompt = buildSystemPrompt({ project: "", skills: [], learningCheck: { ...check, readsDecisions: true,
      decided: [{ id: "kept:chg_b:0", decision: "kept", label: "Laugh kept" }] } });
    expect(prompt).toContain("The editor just finished deciding the cuts and edits Scarlet left for them in the request below.");
    expect(prompt).toContain(`# The request\n\nThey asked: “${check.said}”`);
    expect(prompt).not.toContain("The editor just sent the agent the message");
  });

  it("says when the request is the project's first, and leaves out the rules when Scarlet has none", () => {
    const prompt = buildSystemPrompt({ project: "", skills: [], learningCheck: check });
    expect(prompt).toContain("# The editor’s skills");
    expect(prompt).toContain("# The request\n\nIt is the first thing they asked.");
    expect(prompt.indexOf("# The editor’s skills")).toBeLessThan(prompt.indexOf("# The request"));
    expect(prompt).not.toContain("# Rules Scarlet already has");
    expect(prompt).not.toContain("# What they decided lately");
  });
});

describe("an editing prompt", () => {
  const project = createProject("Interview", { fps: 24 });
  project.media = [{ id: "m1", kind: "video", name: "talk.mp4", path: "talk.mp4", duration: 120, fps: 30 }];
  const base = { project: { project, timeline: emptyTimeline(project.id) }, skills: [] };
  const task = (context: Record<string, unknown>) => ({ kind: "edit" as const, instruction: "  Tighten this.  ", agent: "claude", context });

  it("keeps full playback separate from permission to edit unrelated dialogue after a picture request", () => {
    const asked = "Make the footage look great.";
    const completedWork = "Brightened the studio footage while preserving shadow detail.";
    const version = "studio-cut";
    const review = buildSystemPrompt({ ...base, capabilities: { images: true, audio: false, files: true, videoFiles: true, audioFiles: true },
      watchReviewCheck: { asked, version, duration: 60, watches: [], appliedEdits: [], todos: [], final: {
        scope: [{ start: 0, end: 60 }], joins: [15], madeByRequest: ["grade"], closingCheckLeft: [], editorNotes: [],
        skills: [], styles: [], graphics: [], recordings: [],
      } } });
    expect(review).toContain("Hear every join");
    expect(review).toContain("Watch it end to end");
    expect(review).toContain("When dialogue is in scope");
    expect(review).not.toContain("A missed stumble, false start or repeated word goes to repair.");
    const { contextMessage } = buildPromptParts({ ...base, task: task({ reviewRepair: {
      reviewId: "check", asked, version, answers: [], completedWork, findings: [{ start: 15, check: "A phrase repeats." }],
    } }) });
    expect(contextMessage).toContain(asked);
    expect(contextMessage).toContain(completedWork);
    expect(contextMessage).toContain("leave existing speech and cuts intact");
    expect(contextMessage).toContain("problems introduced by the edit");
  });

  it("gives the repair only the reported work and the editor’s decisions, even after a first cut", () => {
    const reviewRepair = {
      reviewId: "review-1", version: "reviewed-version", asked: "Tighten the interview.",
      answers: [{ question: "Keep both introductions?", answer: "Only keep the second." }],
      findings: [
        { start: 18, end: 20, check: "An abandoned word before the restart." },
        { start: 18.5, end: 21, check: "The phrase may play twice.", unverified: true },
      ],
    };
    const request = task({ reviewRepair, dialogueOperation: "first-cut", reviewAllCuts: true });
    const { systemPrompt, contextMessage } = buildPromptParts({ ...base, task: request });
    expect(systemPrompt).toBe(buildPromptParts({ ...base, task: task({}) }).systemPrompt);
    expect(contextMessage).toContain(reviewRepair.asked);
    expect(contextMessage).toContain(reviewRepair.answers[0]!.answer);
    expect(contextMessage).toContain(reviewRepair.version);
    expect(contextMessage).toContain(JSON.stringify(reviewRepair.findings));
    expect(contextMessage).toContain("evidence only");
    expect(contextMessage).toContain("overlapping reports");
    expect(contextMessage).toContain("Verify each repair");
    // What it can change, and that a refused save says so.
    expect(contextMessage).toContain("you can cut, replace, add, split, move or retime anything up to 3 s either side of a finding");
    expect(contextMessage).toContain("What you add is yours to change or take out again");
    expect(contextMessage).toContain("A refused save says what fell outside and what it can change");
    expect(contextMessage).not.toContain("the stretch the editor marked");
    const marked = task({ reviewRepair: { ...reviewRepair, pictureScope: [{ start: 10, end: 30 }] } });
    expect(buildPromptParts({ ...base, task: marked }).contextMessage).toContain("Stay inside the stretch the editor marked");
    expect(contextMessage).toContain("individual review of every cut");
    expect(contextMessage).not.toContain("the finished opening");
    expect(systemPrompt).toContain("only when the editor must provide");
    expect(systemPrompt).not.toContain("a problem with no edit to flag");
  });

  it("carries Less through visual edits, multi-pass requests and their graphics hand-offs", () => {
    const guide = skill({ content: "Flag every source found on the web for Check." });
    const context = { dialogueOperation: "first-cut" as const, skillIds: [guide.id] };
    const request = { ...task(context), instruction: "/house-style" };
    for (const run of [
      { task: { ...task({}), instruction: "Add photos." } },
      { task: request },
      { task: { ...request, kind: "hand_off" as const, instruction: "Place the photos." },
        handOff: { name: "Graphics", request: request.instruction } },
    ]) {
      const input = { ...base, ...run, skills: [guide] };
      const less = buildPromptParts({ ...input, checkIn: "less" });
      expect(less.systemPrompt).toContain(guide.content);
      expect(less.contextMessage).toContain("The editor chose Less");
      expect(less.contextMessage).toContain("verified web visual");
      expect(less.contextMessage).toContain("routine choices of take, timing, crop and placement");
      expect(less.contextMessage).toContain("one decision resolves several placements");
      expect(less.contextMessage).toContain("Honor checks explicitly requested");
      expect(less.systemPrompt).not.toContain("a structural or creative placement call the editor didn’t specify");
      expect(less.contextMessage).toContain("rights");
      expect(less.contextMessage).toContain("once per source");
      for (const checkIn of [undefined, "balanced", "more"] as const) {
        const other = buildPromptParts({ ...input, checkIn });
        expect(other.systemPrompt).toBe(less.systemPrompt);
        expect(other.systemPrompt).toContain("On Balanced (the default) or More, flag each distinct source you found once for verification");
        if (checkIn) expect(other.contextMessage).toContain(`${checkIn === "more" ? "More" : "Balanced"} for this request, replacing any earlier check-in preference`);
        expect(other.contextMessage).not.toContain("The editor chose Less");
      }
    }
  });

  it("has a dialogue pass flag the kinds of cut the editor's setting names, never a number of them, and hear a sound doubt first", () => {
    const pass = (checkIn?: "less" | "balanced" | "more") => buildSystemPrompt({ ...base, checkIn,
      task: { kind: "edit" as const, instruction: "/dialogue-pass", agent: "claude", context: { dialogueOperation: "first-cut" as const } } });
    const asked = (prompt: string) => prompt.match(/- Before the pass is done, .* the kinds of cut the editor asked to check, and no others: (.*)\. They asked for kinds of cut, not a number of them/)?.[1];
    // A share filled itself with cuts that were fine (2026-11-29): the setting names kinds of cut, and none may be flagged.
    expect(pass()).toContain("read back what the video plays where your cuts took words out, and fix what reads wrong");
    expect(pass()).toContain("when none is one of those, flag none");
    expect(pass()).not.toMatch(/order those cuts from the most likely to be wrong|flag that many from the top/);
    // Balanced when the editor hasn't said; each step brings what the one before it does, and more.
    const [unset, less, balanced, more] = [pass(), pass("less"), pass("balanced"), pass("more")].map(asked);
    expect(unset).toBe(balanced);
    expect(less).toBe("a cut that still plays wrong once you have heard it, or whose sound you doubt and couldn't hear");
    expect(balanced).toContain("a cut that dropped a delivery saying something the one you kept doesn't");
    expect(less).not.toContain("dropped a delivery");
    expect(more).toContain("a cut that chose between deliveries saying the same thing, on pace, emphasis or wording");
    expect(balanced).not.toContain("saying the same thing");
    // A doubt about how a cut sounds is the run's to settle by ear before it is the editor's.
    // How to hear it is the tools' to say: the line names no tool (2026-11-30).
    expect(pass()).toContain("A doubt about how a cut sounds (a word cut off, a breath cut into, a repeat still playing) is yours to settle first: hear the edit there and fix the cut, and flag it only if it still plays wrong or you couldn't hear it.");
    expect(pass()).not.toMatch(/source_audio or listen|without a mediaId/);
    // The pass checks its finished opening with an open question, as this run can: by eye, by ear, or by a model that can.
    const closing = (capabilities: Partial<AgentCapabilities>, helpers: { hasListener?: boolean; hasWatcher?: boolean } = {}) => buildSystemPrompt({ ...base, ...helpers,
      capabilities: { images: true, audio: false, files: true, plan: false, ...capabilities },
      task: { kind: "edit" as const, instruction: "/dialogue-pass", agent: "claude", context: { dialogueOperation: "first-cut" as const } } });
    const opening = (...run: Parameters<typeof closing>) => closing(...run)
      .match(/- Before finishing, (.*) \(the first 20–30 s of the edit\) with an open question, and fix anything that plays wrong/)?.[1];
    expect(opening({ videoFiles: true, audioFiles: true })).toBe("watch back the finished opening");
    expect(opening({ audio: true })).toBe("hear the finished opening");
    expect(opening({ audioFiles: true })).toBe("hear the finished opening");
    expect(opening({}, { hasListener: true })).toBe("have a model that can watch or hear check the finished opening");
    expect(opening({}, { hasWatcher: true })).toBe("have a model that can watch or hear check the finished opening");
    // With no such model signed in, the run was still told to have one listen. It checks what it can read and measure.
    expect(opening({})).toBeUndefined();
    expect(closing({})).toContain("- Before finishing, read the finished opening (the first 20–30 s of the edit) back with `timeline_transcript` and measure its joins with `timeline_join_audit`, since no model here can hear it, and fix anything that comes back wrong");
    // No run is a closing check the engine sent back (2026-11-21): one stored with that mark is asked as any pass is.
    expect(buildSystemPrompt({ ...base, task: { kind: "edit" as const, instruction: "/dialogue-pass", agent: "claude",
      context: { dialogueOperation: "first-cut" as const }, repeatAudit: { version: "v2", returns: 1 } } })).toContain("Before the pass is done");
    // A request about one cut or edit of the pass, a pause tightening and any other edit are not asked.
    for (const context of [{ dialogueOperation: "first-cut", cutIndex: 0, changeId: "chg_1" }, { dialogueOperation: "first-cut", editIndex: 2 }, { dialogueOperation: "local-pauses" }, {}]) {
      const other = buildSystemPrompt({ ...base, checkIn: "more", task: task(context) });
      expect(other).not.toContain("Before the pass is done");
      expect(other).not.toContain("the finished opening");
    }
  });

  it("has a dialogue pass stage only the kinds of kept repeat the editor's setting names, with no quota or share", () => {
    const pass = (checkIn?: "less" | "balanced" | "more") => buildSystemPrompt({ ...base, checkIn,
      task: { kind: "edit" as const, instruction: "/dialogue-pass", agent: "claude", context: { dialogueOperation: "first-cut" as const } } });
    const staged = (prompt: string) => prompt.match(/- For repeats dialogue_check_repeats lists that you would keep, stage only (.*?)\. Never stage a quota or share of repeats/)?.[1];
    const [unset, less, balanced, more] = [pass(), pass("less"), pass("balanced"), pass("more")].map(staged);
    expect(unset).toBe(balanced);
    expect(less).toContain("plain accidental stumble or restart");
    expect(balanced).toContain("genuinely can't tell whether the speaker accidentally restarted");
    expect(more).toContain("pacing call for the editor");
    expect(balanced).not.toContain("pacing call");
    // No fixed quota or share of kept repeats may ever be requested.
    for (const p of [pass(), pass("less"), pass("balanced"), pass("more")]) {
      expect(p).toContain("Never stage a quota or share of repeats, and never stage deliberate emphasis, rhetorical questions, callbacks, parallel phrasing or ordinary grammar: when none matches, stage none");
      expect(p).not.toMatch(/Order the repeats dialogue_check_repeats lists|about one in (ten|four)|about half of them|from the top/);
    }
    for (const context of [{ dialogueOperation: "first-cut", cutIndex: 0, changeId: "chg_1" }, { dialogueOperation: "local-pauses" }, {}])
      expect(buildSystemPrompt({ ...base, task: task(context) })).not.toContain("For repeats dialogue_check_repeats lists");
  });

  it("never tells a multi-pass workflow skill or a delegated hand-off that the request is a dialogue-only first cut", () => {
    const dialogueGuide: Skill = {
      id: "skl_dp", name: "dialogue-pass", description: "Dialogue pass", scope: "team", ownerId: null, projectId: null,
      content: "---\nname: dialogue-pass\nruns: dialogue-pass, tighten-pauses-here\n---\nCut pauses and retakes.",
      agents: [], enabled: true, version: 1,
    };
    const visualsGuide: Skill = {
      id: "skl_vis", name: "add-visuals", description: "Add visuals", scope: "team", ownerId: null, projectId: null,
      content: "---\nname: add-visuals\n---\nAdd visuals over key moments.",
      agents: [], enabled: true, version: 1,
    };
    const fullWorkflow: Skill = {
      id: "skl_full", name: "full-edit", description: "Full edit", scope: "team", ownerId: null, projectId: null,
      content: "---\nname: full-edit\n---\n1. Run /dialogue-pass.\n2. Run /add-visuals.",
      agents: [], enabled: true, version: 1,
    };

    const full = buildPromptParts({
      ...base,
      skills: [dialogueGuide, visualsGuide, fullWorkflow],
      task: {
        kind: "edit", instruction: "/full-edit", agent: "codex",
        context: { dialogueOperation: "first-cut", skillIds: [fullWorkflow.id] },
      },
    });
    expect(full.contextMessage).not.toContain("The editor chose a dialogue first cut.");
    expect(full.contextMessage).toContain("This request uses /full-edit, which includes a dialogue first cut alongside other work.");
    expect(full.contextMessage).toContain("do not stop after the dialogue pass when they ask for more");
    expect(full.contextMessage).toContain("When this request runs a dialogue first cut, that dialogue pass is done when dialogue_check_repeats");
    expect(full.contextMessage).toContain("Before the dialogue pass is done");

    // Pairing /dialogue-pass with another skill is also treated as a broader request.
    const paired = buildPromptParts({
      ...base,
      skills: [dialogueGuide, visualsGuide],
      task: {
        kind: "edit", instruction: "/dialogue-pass /add-visuals", agent: "codex",
        context: { dialogueOperation: "first-cut", skillIds: [dialogueGuide.id, visualsGuide.id] },
      },
    });
    expect(paired.contextMessage).not.toContain("The editor chose a dialogue first cut.");
    expect(paired.contextMessage).toContain("This request uses /add-visuals");

    // A standalone dialogue pass still identifies itself clearly while honoring any extra edits in the same request.
    const standalone = buildPromptParts({
      ...base,
      skills: [dialogueGuide],
      task: {
        kind: "edit", instruction: "/dialogue-pass", agent: "codex",
        context: { dialogueOperation: "first-cut", skillIds: [dialogueGuide.id] },
      },
    });
    expect(standalone.contextMessage).toContain("The editor chose a dialogue first cut. The dialogue pass is done when dialogue_check_repeats");
    expect(standalone.contextMessage).toContain("If the editor also asked for other edits in the same request, carry those out as well.");

    // So does one with a dialogue guide of the editor's own that keeps captions for when they ask: nobody asked.
    const own = { ...dialogueGuide, id: "skl_own", name: "my-cut", content: "---\nname: my-cut\nruns: dialogue-pass\non-request: captions\n---\nCut tight. When asked, /captions." };
    const captions = { ...visualsGuide, id: "skl_cap", name: "captions", description: "Add captions", content: skillLookupLine("skl_cap") };
    const mine = buildPromptParts({
      ...base,
      skills: [captions, own],
      task: { kind: "edit", instruction: "/my-cut", agent: "codex", context: { dialogueOperation: "first-cut", skillIds: [own.id] } },
    });
    expect(mine.contextMessage).toContain("The editor chose a dialogue first cut.");
    expect(mine.contextMessage).not.toContain("This request uses /captions");

    // A bare /dialogue-pass with no skillIds (when the library has other stubs) stays a standalone dialogue pass.
    const noIds = buildPromptParts({
      ...base,
      skills: [dialogueGuide, visualsGuide, fullWorkflow],
      task: {
        kind: "edit", instruction: "/dialogue-pass", agent: "codex",
        context: { dialogueOperation: "first-cut" },
      },
    });
    expect(noIds.contextMessage).toContain("The editor chose a dialogue first cut.");

    // A delegated hand-off that inherited dialogueOperation from its parent never gets first-cut dialogue instructions.
    const handOff = buildPromptParts({
      ...base,
      skills: [dialogueGuide, visualsGuide, fullWorkflow],
      handOff: { name: "Motion graphics", request: "/full-edit" },
      task: {
        kind: "hand_off", instruction: "Build the opening graphic.", agent: "gemini",
        context: { dialogueOperation: "first-cut", skillIds: [fullWorkflow.id] },
      },
    });
    expect(handOff.contextMessage).not.toContain("dialogue first cut");
    expect(handOff.contextMessage).not.toContain("dialogue_check_repeats");
    expect(handOff.contextMessage).not.toContain("Before the dialogue pass is done");
  });

  it("names where the editor was looking: a source passage in the source's own frames, or a place on the timeline", () => {
    const source = buildSystemPrompt({ ...base, task: task({ mediaId: "m1", time: 77, end: 80.5, version: "v4" }) });
    expect(source).toContain("## Instruction\nTighten this.");
    expect(source).toContain("- Timeline version the editor was looking at: v4");
    expect(source).toContain('- Source media: m1 ("talk.mp4")');
    // 30 fps, the recording's rate: half a second is frame 15.
    expect(source).toContain("- Source position referenced: 77.00 s (1:17.00) to 80.50 s (1:20.15)");
    // On the timeline the project's 24 fps counts the frames: half a second is frame 12.
    expect(buildSystemPrompt({ ...base, task: task({ time: 80.5 }) })).toContain("- Timeline position referenced: 80.50 s (1:20.12)");
    // A stretch marked on the ruler with an edit open is said besides the edit's own place, on the version it was marked on.
    const marked = buildSystemPrompt({ ...base, task: task({ time: 10, end: 12, markedRange: { start: 42, end: 51.5, version: "v5" } }) });
    expect(marked).toContain("- Timeline position referenced: 10.00 s (0:10.00) to 12.00 s (0:12.00)");
    expect(marked).toContain("- Stretch the editor marked on the timeline: 42.00 s (0:42.00) to 51.50 s (0:51.12) on version v5");
    // A message to an open edit written while the video was paused says the frame it stopped on and its version.
    const stopped = buildSystemPrompt({ ...base, task: task({ changeId: "chg1", time: 32, end: 37.3, messageTime: { time: 37.5, version: "v5" } }) });
    expect(stopped).toContain("- Where the editor stopped the video as they wrote this: timeline 37.50 s (0:37.12) on version v5");
    // Marked with nothing open it is the position itself, said once.
    expect(buildSystemPrompt({ ...base, task: task({ time: 42, end: 51.5, markedRange: { start: 42, end: 51.5 } }) })).not.toContain("Stretch the editor marked");
    // With nothing recorded there is no context section.
    expect(buildSystemPrompt({ ...base, task: task({}) })).not.toContain("## Context");
  });

  it("lists a long timeline's clips only near where the request points, and a pass's diff not for one of its cuts", () => {
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = Array.from({ length: 60 }, (_, i) => makeMediaClip("m1", i * 2, i * 2 + 2, i * 2, { id: `c${i}` }));
    const near = buildSystemPrompt({ ...base, project: { project, timeline }, task: task({ time: 60, end: 62 }) });
    expect(near).toContain("c30 ");
    expect(near).not.toContain("c0 ");
    expect(near).toContain("Listed: the clips within 15 s of 1:00.00–1:02.00 (60–62 s), of 60. `timeline_get` lists every clip");
    const whole = buildSystemPrompt({ ...base, project: { project, timeline }, task: task({}) });
    expect(whole).not.toContain("c30 ");
    expect(whole).toContain("The 60 clips aren't listed here");
    // A short timeline is listed whole.
    timeline.tracks[0]!.clips = timeline.tracks[0]!.clips.slice(0, 10);
    expect(buildSystemPrompt({ ...base, project: { project, timeline }, task: task({ time: 60 }) })).toContain("c0 ");
    const change = { id: "chg_3", projectId: project.id, fromVersion: "v1", toVersion: "v2", description: "Review 7 optional dialogue cuts", author: { type: "agent", name: "codex" },
      noteIds: [], ranges: [{ start: 10, end: 11 }], state: "revising", renders: [] } as unknown as Change;
    const pass = { change, description: ["Moved 200 clips along the timeline with nothing else changed (now 1.00–600.00)"] };
    expect(buildSystemPrompt({ ...base, change: pass, task: task({ changeId: "chg_3", cutIndex: 0 }) })).not.toContain("Diff:");
    expect(buildSystemPrompt({ ...base, change: pass, task: task({ changeId: "chg_3", editIndex: 0 }) })).toContain("Diff:\n- Moved 200 clips");
  });

  it("asks for a reason for every edit and puts the summary in the chat", () => {
    const prompt = buildSystemPrompt({ ...base, task: task({}) });
    expect(prompt).toContain("Always save why you made each edit, even when the editor asked for the exact change.");
    expect(prompt).toContain("Scarlet shows the short summary of what changed in the chat and the reason on the card above the timeline.");
    expect(prompt).toContain("Keep it to about 100 characters however much you did: name only the one or two things that matter most, since every edit is already listed beside the chat.");
    // A question about where something is gets its time; until 2026-12-13 no times were allowed, so it couldn't be answered.
    expect(prompt).toContain("An answer to their question takes what the answer needs");
    expect(prompt).toContain("When they asked where or when something is, give its time in the answer; otherwise no times.");
  });

  it("points a revision at the staged cut or the edit the editor chose", () => {
    const resumed = { ...task({ changeId: "chg_3", cutIndex: 4 }), cutConflict: { version: "changed", range: { start: 11.25, end: 12 } } };
    expect(buildSystemPrompt({ ...base, task: resumed })).toContain("On version changed, Scarlet located the passage at 11.25–12 timeline seconds.");
    const staged = buildSystemPrompt({ ...base, task: task({ changeId: "chg_3", cutIndex: 4, reviewAllCuts: true }) });
    expect(staged).toContain("- Change being revised: chg_3");
    expect(staged).toContain("- Staged cut being revised: index 4 of chg_3.");
    expect(staged).toContain("- The editor requested individual review of every cut.");
    // Replaced since the editor sent it, the pass named is told apart from the one that waits, with the cut's index there.
    expect(buildSystemPrompt({ ...base, task: task({ changeId: "chg_5", cutIndex: 2 }), replacedPass: "chg_3" })).toContain(
      "- The request names this cut in chg_3, the pass as the editor saw it. A revision or a later part of the pass replaced that pass since with chg_5, where the cut is index 2 and may have moved.");
    const edit = buildSystemPrompt({ ...base, task: task({ changeId: "chg_3", editIndex: 0 }) });
    expect(edit).toContain("- Selected edit index: 0");
    expect(edit).not.toContain("Staged cut being revised");
    // With the change at hand, the edit comes with what Scarlet told the editor about it: its name, its number in their
    // list, what it did, why and what to check on it. They are answering those words.
    const change = { id: "chg_3", state: "approved", description: "Frame the games", fromVersion: "ver_1", toVersion: "ver_2", ranges: [], ops: [], author: { type: "agent", name: "Scarlet" },
      timelineEdits: [{ label: "Frame the watch", range: { start: 10, end: 20 } },
        { label: " Frame the Fall Guys game ", range: { start: 181, end: 260 }, summary: "Screen zooms to the game window. ",
          reason: " The score was too small to read as you called it out. ", check: "A Windows dialog sits over the game from 4:17" }] } as unknown as Change;
    const told = buildSystemPrompt({ ...base, change: { change }, task: task({ changeId: "chg_3", editIndex: 1 }) });
    expect(told).toContain(`- Selected edit index: 1, "Frame the Fall Guys game"`);
    expect(told).toContain(`- What you told the editor this edit did: "Screen zooms to the game window."`);
    expect(told).toContain(`- Why you made this edit: "The score was too small to read as you called it out."`);
    expect(told).toContain(`- What you asked the editor to check on this edit: "A Windows dialog sits over the game from 4:17"`);
    // An edit Scarlet said nothing more about is its name alone, and another change's edits are never borrowed.
    const plain = buildSystemPrompt({ ...base, change: { change }, task: task({ changeId: "chg_3", editIndex: 0 }) });
    expect(plain).toContain(`- Selected edit index: 0, "Frame the watch"`);
    expect(plain).not.toMatch(/What you told the editor|Why you made this edit|What you asked the editor/);
    expect(buildSystemPrompt({ ...base, change: { change }, task: task({ changeId: "chg_other", editIndex: 1 }) })).toMatch(/- Selected edit index: 1(?:\n|$)/);
    // An index means nothing without the change it belongs to.
    expect(buildSystemPrompt({ ...base, task: task({ editIndex: 2, cutIndex: 1 }) })).not.toMatch(/Selected edit index|Staged cut being revised/);
  });

  it("tells a revision of a moment every edit in it", () => {
    const told = buildSystemPrompt({ ...base, task: task({ changeId: "chg_3", editIndex: 0, time: 29.2, end: 33.5,
      momentEdits: [{ changeId: "chg_3", spot: 1, label: "Rubik's Cube inset" }, { changeId: "chg_4", spot: 0 }] }) });
    expect(told).toContain(`- The editor's words are about the whole moment this edit is in, which plays as one change and also has: edit index 1 of chg_3 ("Rubik's Cube inset"); edit index 0 of chg_4. Which of them the words mean is for you to work out.`);
    expect(buildSystemPrompt({ ...base, task: task({ changeId: "chg_3", editIndex: 0 }) })).not.toContain("whole moment");
  });

  it("gives the model the tool names its harness exposes", () => {
    expect(buildSystemPrompt({ ...base, task: task({}) })).toContain("call `mcp__scarlet__project_get`");
    for (const agent of ["codex", "gemini", "another"]) {
      expect(buildSystemPrompt({ ...base, task: { ...task({}), agent } })).not.toContain("mcp__scarlet__");
    }
  });

  it("tells a request what its harness's own tools are for, and leaves when to add B-roll and graphics to the skills", () => {
    const prompt = buildSystemPrompt({ ...base, workDir: "/work/task_1/artifacts", capabilities: { images: true, audio: false, files: true, shell: true, web: true, plan: false } });
    expect(prompt).toContain("Beside Scarlet's tools you have your harness's own: a shell, sandboxed to this task's folder, with ffmpeg and ffprobe on its PATH where this machine has them, file tools, and web search.");
    expect(prompt).toContain("Your task artifact directory is: /work/task_1/artifacts");
    expect(prompt.indexOf("Beside Scarlet's tools")).toBeLessThan(prompt.indexOf("Your task artifact directory is: /work/task_1/artifacts"));
    expect(prompt).toContain("`media_frame` with `path` saves a full-resolution lossless still from any project recording straight to your task folder (or pass `{ mediaId, t, area }` directly in `graphic_render` fields), `web_image` searches Wikipedia and Wikimedia Commons for public photos, portraits, logos and diagrams (returning thumbnails and licenses) and downloads a chosen public image into your task folder, `web_sound` gets a sound effect or music from a public page, `web_capture` takes a crisp 8K picture of a public web page (use it freely whenever a fresh capture or narrower layout looks cleaner than a screen recording), `web_video` searches public videos, reads a video's details and captions, and saves a part of it, `graphic_render` draws a saved style template or a page you write, and `asset_add` brings a finished file into the project, with `source` for anything taken from the web.");
    // The stock b-roll skill's description says it, so a skill of the editor's can say otherwise (in the prompt until 2026-12-13).
    expect(prompt).not.toContain("own initiative");
    expect(readFileSync(new URL("../../../skills/b-roll/SKILL.md", import.meta.url), "utf8")).toContain("description: Add B-roll and motion graphics only when the editor asks for them, in their words or a skill of theirs.");
    // A run launched with Scarlet's tools only is told nothing of a shell.
    expect(buildSystemPrompt({ ...base, workDir: "/work/task_1/artifacts", capabilities: { images: true, audio: false, files: false, plan: false } })).not.toContain("shell");
  });
  it("mentions the artifact directory only to a harness that can write files there", () => {
    const withFiles = buildSystemPrompt({ ...base, workDir: "/work/task_1", capabilities: { images: true, audio: false, files: true } });
    expect(withFiles).toContain("Your task artifact directory is: /work/task_1");
    expect(buildSystemPrompt({ ...base, workDir: "/work/task_1", capabilities: { images: true, audio: false, files: false } })).not.toContain("/work/task_1");
  });

  it("tells the agent its to-do tool is its own only when the caller says the run has one", () => {
    const caps = { images: true, audio: false, files: false };
    const asked = buildSystemPrompt({ ...base, task: task({}), capabilities: { ...caps, plan: true } });
    expect(asked).toContain(`${SCARLET_INTRO}\n\n${PLAN_STEPS}`);
    // It sets no steps and no time to make them (until 2026-12-13 they were asked for before the first call).
    expect(PLAN_STEPS).toContain("as you see fit");
    expect(PLAN_STEPS).not.toContain("before your first");
    // Without the tool there is nothing to lay them out with. A harness's default says what it can do, not how this run
    // was launched, so a caller that names no capabilities isn't asked either, whatever the agent.
    expect(buildSystemPrompt({ ...base, task: task({}), capabilities: { ...caps, plan: false } })).not.toContain("# Your steps");
    expect(buildSystemPrompt({ ...base, task: task({}) })).not.toContain("# Your steps");
  });

  it("takes a project summary given as text, and leaves out sections that have nothing in them", () => {
    const prompt = buildSystemPrompt({ project: "Two recordings, no edit yet.", skills: [], notes: [], qa: [] });
    expect(prompt).toContain("# Project\n\nTwo recordings, no edit yet.");
    expect(prompt).not.toMatch(/# Your task|# Review notes to address|# Change being revised|# Earlier questions and answers|# Your skills/);
  });

  it("says how many review notes are open when the request names none, so no turn goes on listing them", () => {
    const at = (openNotes?: number) => buildSystemPrompt({ project: "One recording.", skills: [], openNotes });
    expect(at(0)).toContain("# Review notes\n\nThe project has no open review notes.");
    expect(at(1)).toContain("The project has 1 open review note; `notes_list` reads them.");
    expect(at(3)).toContain("The project has 3 open review notes;");
    expect(at(undefined)).not.toContain("# Review notes");
  });
});

describe("stripFrontmatter", () => {
  it("removes a leading YAML block, with either line ending, and nothing else", () => {
    expect(stripFrontmatter("---\nname: a\n---\nBody")).toBe("Body");
    expect(stripFrontmatter("---\r\nname: a\r\n---\r\nBody")).toBe("Body");
    expect(stripFrontmatter("Body\n---\nnot: frontmatter\n---\n")).toBe("Body\n---\nnot: frontmatter\n---\n");
    expect(stripFrontmatter("---\nnever closed")).toBe("---\nnever closed");
  });
});

describe("the chat before a request", () => {
  const task = { kind: "edit" as const, instruction: "tell me the timestamps", agent: "claude" as const, context: {} };

  it("follows the task with the earlier requests, oldest first, each with what Scarlet told the editor", () => {
    const prompt = buildSystemPrompt({ project: "", skills: [], task, earlier: [
      { asked: "find both of those clips", told: ["Kontorovich: https://example.com/a\n\nEllenberg: https://example.com/b"], replied: "Found both. The links are above." },
      { asked: "even out the levels", answers: [{ question: "Which clip?", answer: "The sponsor read" }], edits: ['"Evened the level" (change chg_1, applied)'], standing: "It hasn’t finished yet." },
    ] });
    expect(prompt).toContain([
      "# Earlier in this chat",
      "",
      "The editor reads their requests in this project as one conversation with you, so their words now may refer to an earlier request or to what you told them. These are the latest, oldest first.",
      "",
      '1. The editor asked: "find both of those clips"',
      "   You told them: Kontorovich: https://example.com/a",
      "   Ellenberg: https://example.com/b",
      "   You closed with: Found both. The links are above.",
      '2. The editor asked: "even out the levels"',
      '   You asked them: "Which clip?"',
      '   They answered: "The sponsor read"',
      '   Edits it saved: "Evened the level" (change chg_1, applied)',
      "   It hasn’t finished yet.",
    ].join("\n"));
    expect(prompt.indexOf("# Your task")).toBeLessThan(prompt.indexOf("# Earlier in this chat"));
  });

  it("adds nothing to a request with no chat before it", () => {
    expect(buildSystemPrompt({ project: "", skills: [], task, earlier: [] })).toBe(buildSystemPrompt({ project: "", skills: [], task }));
    expect(buildSystemPrompt({ project: "", skills: [], task })).not.toContain("# Earlier in this chat");
  });
});

describe("the project's other mixes", () => {
  const task = { kind: "edit" as const, instruction: "Make it about something the other shorts don't cover", agent: "claude" as const, context: {} };

  it("hints in one line that other mixes exist and project_get lists them", () => {
    const two = buildSystemPrompt({ project: "Project summary", skills: [], task, otherVersions: { current: "Short 2", count: 2 } });
    expect(two).toContain('Mix "Short 2" (2 other mixes in this project; `project_get` lists them).');
    expect(two).not.toContain("# Other mixes");
    const one = buildSystemPrompt({ project: "Project summary", skills: [], task, otherVersions: { current: "Short 1", count: 1 } });
    expect(one).toContain('Mix "Short 1" (1 other mix in this project; `project_get` lists it).');
    const editing = buildSystemPrompt({ project: "Project summary", skills: [], task, otherVersions: { current: "main", count: 2, editing: 1 } });
    expect(editing).toContain('Mix "main" (2 other mixes in this project, 1 currently being edited; `project_get` lists them).');
  });

  it("adds nothing when the project has one mix", () => {
    expect(buildSystemPrompt({ project: "", skills: [], task, otherVersions: { current: "main", count: 0 } })).toBe(buildSystemPrompt({ project: "", skills: [], task }));
  });
});

// Each thing is said once (docs/AI-AGENTS.md rule 3): a tool's use in its description, taste in a skill, the editor's
// request in the task context (2026-11-30).
describe("saying each thing once", () => {
  const task = { kind: "edit" as const, instruction: "Add a lower third for Ana", agent: "claude" as const, context: {} };

  it("leaves graphics taste and card wording to the skills and the tools' schemas", () => {
    for (const said of ["Choose deliberately between a transparent overlay", "batchTitle", "Use requested intent", "Keep every card short", "loosely as inspiration"])
      expect(SCARLET_INTRO).not.toContain(said);
    expect(SCARLET_INTRO).toContain("the result lists each adjustment with its evidence");
    expect(SCARLET_INTRO).toContain("## Writing for the editor");
    expect(SCARLET_INTRO).toContain("Always save why you made each edit");
    const motion = readFileSync(new URL("../../../skills/motion-graphics/SKILL.md", import.meta.url), "utf8");
    expect(motion).toContain("treat it loosely as inspiration");
    expect(motion).toContain("Choose deliberately across **split-screen beside the speaker**, **floating overlays beside a shifted or centered camera**, and **full-screen graphics**");
  });

  it("gives both the main editor and a hand-off the same rule for linking supporting saves", () => {
    const handOff = buildSystemPrompt({ project: "", skills: [], task, handOff: { name: "Motion graphics", request: "Add a lower third" } });
    for (const prompt of [SCARLET_INTRO, handOff]) {
      expect(prompt).toContain("same `reviewGroup` from the first save");
      expect(prompt).toContain("Keep shared or independent edits separate");
    }
  });

  it("keeps the editor’s directions, permissions and verification rules in both editing roles", () => {
    const guide = skill({ id: "skl_frame", name: "frame-demo", source: "bundled", content: "Keep the entire pane visible." });
    const workflow = skill({ content: "Use /frame-demo for the examples." });
    const context = { project: "", skills: [guide, workflow], task };
    const main = buildPromptParts(context).systemPrompt;
    const delegated = buildPromptParts({ ...context, handOff: { name: "Framing", request: "Frame the examples" } }).systemPrompt;
    for (const prompt of [main, delegated]) {
      expect(prompt).toContain("Keep the entire pane visible.");
      expect(prompt).toContain("Use /frame-demo for the examples.");
      expect(prompt).toContain("`screen_text` and `standing`. Follow the editor’s directions");
      expect(prompt).toMatch(/Manage the workspace .*notes,.*styles.*only when the editor asks/);
      expect(prompt).toContain("selected scope, protected material, and intended sync");
      expect(prompt).toContain("Save as you go.");
      expect(prompt).toContain("the result lists each adjustment with its evidence");
      expect(prompt).toContain("rejecting the graphic also removes the move");
      expect(prompt).toContain("Move or remove them together");
      expect(prompt).toContain("`render_request` only for short, private quality checks");
      expect(prompt).not.toMatch(/`(?:transcript_search|timeline_diff|change_list|edits_list|mix_list|tasks_list|scarlet_status)`/);
    }
  });

  it("has a run offer to keep a look unless the editor turned Learnings off", () => {
    for (const progressStages of [true, false]) {
      const told = (offersLooks?: boolean) => buildPromptParts({ project: "", skills: [], task, progressStages, offersLooks }).systemPrompt;
      expect(told()).toContain("offer to keep it: `offerShot`");
      expect(told(true)).toBe(told());
      expect(told(false)).not.toContain("offerShot");
    }
  });

  it("directs questions and export offers to the main request and keeps unavailable controls out of hand-offs", () => {
    const context = { project: "", skills: [], task };
    const staged = buildPromptParts({ ...context, progressStages: true }).systemPrompt;
    expect(staged).toContain("as you start each meaningful part of this request");
    expect(SCARLET_INTRO).toContain("Before your first tool call");
    for (const prompt of [SCARLET_INTRO, staged]) {
      expect(prompt).toContain("offer it with `task_question`");
      expect(prompt).toContain("Words that ask for a change, even as a question");
      expect(prompt).toContain("`export_manage` with `open_export`");
      expect(prompt).toContain("`start` and `end` for a range");
      expect(prompt).toContain("Open Export button");
    }
    const delegated = buildPromptParts({ ...context, handOff: { name: "Titles", request: "Add titles" } }).systemPrompt;
    for (const name of ["edit_manage", "mix_manage", "version_restore", "task_manage", "project_update", "media_manage",
      "learning_manage", "skill_manage", "style_guide_manage", "settings_update", "export_manage", "task_question"]) {
      expect(delegated).not.toContain(name);
    }
  });

  it("gives a hand-off the reasons the editor reads, not how to write its closing words to the editor", () => {
    const handOff = buildSystemPrompt({ project: "", skills: [], task, handOff: { name: "Motion graphics", request: "Tighten it and add a lower third" } });
    expect(handOff).not.toContain("## Writing for the editor");
    expect(handOff).not.toContain("Don’t mention source seconds, clip IDs");
    expect(handOff).toContain("## Why you made each edit\n\n- Always save why you made each edit");
    expect(handOff).toContain("say what you saved, with the change ids");
    expect(handOff).toContain("Unflagged edits go straight into Done");
    expect(handOff).toContain("Never pad a quota");
    expect(handOff).toContain("instead of only mentioning it in your closing words");
  });

  it("distinguishes a model’s hand-off brief from editor approval and identifies unavailable designs", () => {
    const handOff = buildSystemPrompt({ project: "", skills: [], task, handOff: { name: "Motion graphics", request: "Edit it @brand", unknownGraphics: ["gfx_mb_split"] } });
    expect(handOff).toContain("do not count as the editor's approval");
    expect(handOff).toContain("If they rule out a proposed edit, skip it");
    expect(handOff).toContain("use a suitable one from the style");
    expect(handOff).toContain("The brief names `gfx_mb_split`, which no style for this request has.");
    expect(buildSystemPrompt({ project: "", skills: [], task, handOff: { name: "Motion graphics", request: "Edit it" } })).not.toContain("which no style for this request has");
  });

  it("gives a final review what the edit was asked to be and what the closing check left, and asks it to hear every join", () => {
    const final = {
      scope: [{ start: 0, end: 60 }], joins: [12.5, 30], madeByRequest: ["chg_1"],
      closingCheckLeft: [{ id: "rp1", kind: "repeat", start: 30, end: 33, what: "Plays twice: “we strongly support”" }],
      skills: [{ name: "talking-head", text: "Punch in on every key point." }],
      styles: [{ name: "brand", instructions: "Never use a split box.", graphics: [{ id: "gfx_float", name: "Float", kind: "graphic" }], transitions: [] }],
      editorNotes: [{ mediaId: "cam", time: 12, text: "Show the chart here" }],
      graphics: [{ start: 10, end: 18, name: "NSA advisory" }],
      broll: [{ start: 24, end: 36, name: "documentary_clip" }],
      askedOffStyle: [{ graphic: "gfx_mb_split", asked: ["Use gfx_mb_split with Matt in the left 62%."] }],
      recordings: [{ mediaId: "screen", name: "screen.mov", kind: "video", plays: false }],
    };
    const prompt = buildSystemPrompt({ project: "", skills: [], capabilities: { images: true, audio: false, files: true, videoFiles: true, audioFiles: true }, watchReviewCheck: { asked: "Edit it", version: "v1", duration: 60, watches: [], appliedEdits: [], todos: [], final } });
    expect(prompt).toContain("final review");
    expect(prompt).toContain("automatic repair");
    expect(prompt).toContain('"needsInput":true');
    expect(prompt).toContain("or when fixing the problem would undo what they asked for in their own words");
    expect(prompt).toContain("the specific question");
    // After a small request the editor decides on each finding, so none is worded as a repair.
    const small = buildSystemPrompt({ project: "", skills: [], watchReviewCheck: { asked: "Move me left", version: "v1", duration: 60, watches: [], appliedEdits: [], todos: [], final: { ...final, reportOnly: true } } });
    expect(small).toContain("Scarlet repairs none of these, and the editor decides each one");
    expect(small).toContain("The editor sees the problem on that edit, or as a To do where there is none");
    expect(small).toContain("write the specific question in `check`");
    expect(small).not.toMatch(/automatic repair|goes to repair|Scarlet can repair|"needsInput"/);
    expect(prompt).not.toContain("Scarlet leaves a To do there");
    expect(prompt).toContain("Hear every join in `joins`");
    expect(prompt).toContain("For every B-roll clip in `broll`, also inspect its exact entry and exit boundaries");
    expect(prompt).toContain("documentary_clip");
    expect(prompt).toContain("screen_text with `standing`");
    expect(prompt).toContain("Account for every id");
    // A clear counts once the review heard it close up, and says every word it heard.
    expect(prompt).toContain("at most 20 s around it");
    expect(prompt).toContain("Look at each graphic in `graphics`");
    expect(prompt).toContain("shoulders, hands or microphone");
    expect(prompt).toContain("each graphic whose layout the style doesn't have or rules out, or that plays broken");
    expect(prompt).toContain("words or claims the speaker hasn't said there");
    expect(prompt).toContain("or a graphic the skills or style rule out (including repeated identical cards or filler visuals on beats they say stay on clean camera)");
    // How a graphic should look is the skills' and style's, handed to the review as they are, not written here.
    expect(prompt).not.toMatch(/brand bar|single-stat|text-only/);
    expect(prompt).toContain("the whole graphic or clip when the issue applies to all of it");
    for (const said of ["Punch in on every key point.", "Never use a split box.", "gfx_float", "Show the chart here", "Plays twice: “we strongly support”",
      "NSA advisory", "Use gfx_mb_split with Matt in the left 62%."]) expect(prompt).toContain(said);
    const less = buildSystemPrompt({ project: "", skills: [], checkIn: "less", watchReviewCheck: {
      asked: "Edit it", version: "v1", duration: 60, watches: [], appliedEdits: [], todos: [],
      final: { ...final, skills: [{ name: "house", text: "Flag every web source." }] },
    } });
    expect(less).toContain("Flag every web source.");
    expect(less).toContain("A verified web visual or routine layout choice needs no flag");
    expect(less).toContain("Verify each problem");
    expect(less).toContain("what the viewer actually loses");
    expect(less).toContain("measurements are leads");
    expect(less).toContain("concerns the editor accepted in `keptChecks`");
    expect(less).not.toContain("Leave unresolved closingCheckLeft entries for the editor");
    const watch = { asked: "Review my graphics", version: "v1", duration: 60, watches: [], appliedEdits: [], todos: [] };
    const legacy = buildSystemPrompt({ project: "", skills: [], checkIn: "less", watchReviewCheck: watch });
    expect(legacy).toContain("what the viewer actually loses");
    const hearing = buildSystemPrompt({ project: "", skills: [], checkIn: "less",
      capabilities: { images: true, audio: true, files: true, videoFiles: true }, watchReviewCheck: { ...watch, final } });
    expect(hearing).toContain("Hear every join");
    expect(hearing).toContain("Account for every id");
    expect(hearing).not.toContain("reaches the editor as the check found it");
    expect(prompt).not.toContain("The editor chose Less");
    const watchPrompt = buildSystemPrompt({ project: "", skills: [], watchReviewCheck: { asked: "Edit it", version: "v1", duration: 60, watches: [], appliedEdits: [], todos: [] } });
    expect(watchPrompt).toContain("the whole graphic or clip when the problem applies to all of it");
  });

  it("tells a review and a repair that a saved shot's layout is the editor's, only where one plays", () => {
    const shots = [{ start: 727.5, end: 741.6, name: "Me beside a card", when: "a post beside me" }];
    const final = { scope: [{ start: 700, end: 800 }], joins: [], madeByRequest: [], closingCheckLeft: [], skills: [], styles: [], editorNotes: [], graphics: [], recordings: [] };
    const told = (extra: object) => buildSystemPrompt({ project: "", skills: [], watchReviewCheck: { asked: "Do the visuals", version: "v1", duration: 900, watches: [], appliedEdits: [], todos: [], final: { ...final, ...extra } } });
    // The check after a repair is as easily drawn to a layout as the review before it.
    for (const extra of [{}, { verifyPictures: true as const }]) {
      expect(told({ ...extra, savedShots: shots })).toMatch(/`savedShots` are stretches[^]*their size, and how they arrive and leave are the editor's own decision\. Using one at that moment was the editing model's[^]*"when":"a post beside me"/);
      expect(told(extra)).not.toContain("savedShots");
    }
    const repair = (savedShot?: string) => buildSystemPrompt({ project: "", skills: [], task: { ...task, context: { reviewRepair: { reviewId: "r", version: "v1", asked: "Do the visuals", answers: [],
      findings: [{ start: 730, end: 740, check: "The card meets your mic.", ...(savedShot && { savedShot }) }] } } } });
    expect(repair("Me beside a card")).toContain("so a fix changes what it shows, or lays that moment another way");
    expect(repair()).not.toContain("savedShot");
  });

  it("names the kinds of work given to other models in the per-request context so hand_off's schema stays static", () => {
    const prompt = buildSystemPrompt({ project: "", skills: [], task, taskModels: [
      { name: "Motion graphics", description: "Titles, lower thirds", by: { agent: "gemini", model: "gemini-3-pro" } },
      { name: "Cutting", by: { agent: "codex" } },
    ] });
    expect(prompt).toContain("# Work the editor gives to other models\n\nIn Scarlet's settings the editor gave Motion graphics and Cutting to other models:");
    expect(prompt).toContain("- Motion graphics (gemini-3-pro): Titles, lower thirds");
    expect(prompt).toContain("- Cutting (codex)");
    expect(prompt).toContain("flag the matching edit with `edit_flag`");
    expect(prompt).not.toContain("instead of doing it yourself");
  });

  it("says which note, cut, change or file the request is about, without how to use the tool that acts on it", () => {
    const project = createProject("Notes");
    const change = { id: "chg_1", projectId: project.id, fromVersion: "v1", toVersion: "v2", description: "Punch in", author: { type: "agent", name: "claude" },
      noteIds: [], ranges: [{ start: 1, end: 2 }], state: "applied", renders: [] } as unknown as Change;
    const prompt = buildSystemPrompt({ project: { project, timeline: emptyTimeline(project.id) }, skills: [], change: { change },
      capabilities: { images: true, audio: false, files: true, plan: false },
      attachments: [{ id: "att_s", name: "whoosh.mp3", size: 42_000, mime: "audio/mpeg", path: "/a/whoosh.mp3" }],
      task: { ...task, context: { noteIds: ["note_1"], changeId: "chg_1", cutIndex: 0 } } });
    expect(prompt).toContain("- Note ids to address: note_1\n");
    expect(prompt).toContain("- Staged cut being revised: index 0 of chg_1.\n");
    expect(prompt).toContain(`- File the editor attached: "whoosh.mp3" (audio file, 41 KB), attachment att_s, at /a/whoosh.mp3`);
    for (const howTo of ["pass them as noteIds", "dialogue_revise_cut", "import it into project media", "Revise it by proposing a NEW change"]) expect(prompt).not.toContain(howTo);
    const whole = buildSystemPrompt({ project: { project, timeline: emptyTimeline(project.id) }, skills: [], change: { change }, task: { ...task, context: { changeId: "chg_1" } } });
    expect(whole).toContain("The feedback is about this change.");
  });

  it("states a skill-from-change run's goal and scope once, in its instruction", () => {
    const instruction = 'Write the skill "trim-ums" from change chg_1, approved at version v3: the editorial choices its approved edits made, said so they can be repeated on other projects. Only the edits the editor approved count.';
    const prompt = buildSystemPrompt({ project: "", skills: [], task: { kind: "skill_from_change" as const, instruction, agent: "claude" as const, context: { changeId: "chg_1", version: "v3", skillName: "trim-ums" } } });
    expect(prompt.split("chg_1")).toHaveLength(2);
    expect(prompt).toContain(instruction);
    expect(prompt).not.toMatch(/change_get|timeline_get|skill_save_from_change/);
  });

  it("leaves the watch tool's own result to say when to call again", () => {
    const prompt = buildSystemPrompt({ project: "", skills: [], watchCheck: { version: "v2", from: 0, to: 20, question: "What happens?" } });
    expect(prompt).not.toContain("make the same call again");
  });

  it("tells a skill's reviser the skill's taste is said nowhere else", () => {
    const prompt = buildSystemPrompt({ project: "", skills: [], editSkill: skill(), task: { kind: "skill_edit" as const, instruction: "Never cut laughter.", agent: "claude" as const, context: {} } });
    expect(prompt).toContain("the taste in the skill is said nowhere else, so keep it");
  });
});

// A model that can't hear or watch has another model listen or watch for it. PR #1101 (Learn mode, 2026-12-03) gave every
// such check the words written for studying a reference video, and a dialogue cut's leftover half-word went unreported:
// a check of a recording or of the edit asks for what an editor hears and sees, word for word, as before.
describe("the model that listens or watches for one that can't", () => {
  const caps = { images: true, audio: false, audioFiles: true, videoFiles: true, files: true, plan: false } as AgentCapabilities;
  const listen = (over: Record<string, unknown>) => buildSystemPrompt({ project: "", skills: [], capabilities: caps,
    listenCheck: { from: 12, to: 20, question: "What is said here?", ...over } as never });
  const watch = (over: Record<string, unknown>) => buildSystemPrompt({ project: "", skills: [], capabilities: caps,
    watchCheck: { from: 12, to: 20, question: "What happens here?", ...over } as never });

  it("hears a recording or the edit word for word, for the rough edits and delivery context a transcript misses", () => {
    for (const [prompt, reads] of [[listen({ mediaId: "m2" }), "the recording"], [listen({ version: "v3" }), "the edit"]] as const) {
      expect(prompt).toContain(`Another model is editing this video and can't hear. It reads ${reads} as a transcript and measurements, which miss what an editor hears: a false start that reads as a finished line, a word cut off or slurred, a repeated word the transcript tidied away, an off-camera aside, crew chatter, muttered editor note or trailing-off abandoned line that reads like narration on paper, a cut that jumps, a hum, a breath, a click.`);
      expect(prompt).toContain("First write down what you hear, word for word, with hesitations, false starts, repeated and cut-off words as they sound. Note vocal delivery and room context wherever it shifts (full-voice direct address to the viewer versus quiet/muttered notes to the editor, off-camera asides, crew chatter, brainstorming, or a thought that trails off and is abandoned) and any point that sounds like a rough edit (a leftover piece of a word, a clipped sound, a doubled word, a jump, a click). Then answer the question.");
      expect(prompt).toContain("If you hear something wrong that the question didn't ask about, say so too: the editing model can't hear it any other way.");
      expect(prompt).toContain("source_audio");
      expect(prompt).not.toMatch(/delivery pace|reference video|learn_video_audio/);
    }
    expect(listen({ mediaId: "m2" })).toContain("Give each thing you name its time in the recording's own seconds (the passage starts at 12 s).");
    expect(listen({ version: "v3" })).toContain("Give each thing you name its time in seconds on the edit's timeline (the passage starts at 12 s).");
  });

  it("watches a recording or the edit by the time on each picture, quoting what is said and shown", () => {
    for (const prompt of [watch({ mediaId: "m2" }), watch({ version: "v3" })]) {
      expect(prompt).toContain("Another model is editing this video and can't watch video. It sees still frames and reads a transcript, which miss how a moment plays: what happens on screen between the stills, whether a graphic lands with the words, whether a cut feels abrupt, how someone delivers a line, how the edit holds together.");
      expect(prompt).toMatch(/Each picture shows its time in its top-left corner, in (the recording's own seconds|seconds on the edit's timeline)\./);
      expect(prompt).toContain("what happens on screen and what is said, quoting speech and on-screen text word for word where it matters.");
      expect(prompt).toContain("read from the picture's corner. You take in one picture a second, so say so where something could have happened between them.");
      expect(prompt).toContain("If you see or hear something wrong that the question didn't ask about (a picture that shows past its edge, text cut off or unreadable, a graphic over a face, a stray mouse cursor frozen on a card or screenshot, choppy or awkwardly sped-up graphic motion, a graphic that never moves where it should build, a jump, a sound that doesn't belong), say so too.");
      expect(prompt).toContain("watch_video");
      expect(prompt).not.toMatch(/motion graphics animations|reference video|learn_video_clip/);
    }
    const slowed = watch({ mediaId: "m2", slow: 4 });
    expect(slowed).toContain("First write down what you watched.");
    expect(slowed).toContain("slowed, it has no sound");
    expect(slowed).toContain("You take in 4 pictures of each second, so say so where something could have happened between them.");
  });

  it("tells non-hearing dialogue passes to check ambiguous delivery only when a hearing helper is actually configured", () => {
    const project = createProject("Interview", { fps: 30 });
    const base = { project: { project, timeline: emptyTimeline(project.id) }, skills: [],
      task: { kind: "edit" as const, instruction: "/dialogue-pass", agent: "codex", context: { dialogueOperation: "first-cut" as const } } };
    const withHelper = buildSystemPrompt({ ...base, hasListener: true, capabilities: { images: true, audio: false, files: true, plan: false } });
    const withoutHelper = buildSystemPrompt({ ...base, hasListener: false, capabilities: { images: true, audio: false, files: true, plan: false } });
    const hearing = buildSystemPrompt({ ...base, hasListener: true, capabilities: { images: true, audio: true, files: true, plan: false } });
    expect(withHelper).toContain("have a model that can hear check the recording's delivery before deciding what stays");
    expect(withoutHelper).not.toContain("have a model that can hear check the recording's delivery");
    expect(hearing).not.toContain("have a model that can hear check the recording's delivery");
  });

  it("studies a reference video for its style, from a clip with no time on its pictures", () => {
    const learn = { learnSessionId: "lrn_1", learnVideoId: "lv_1" };
    const heard = listen(learn);
    expect(heard).toContain("Another model is studying this reference video and can't hear. It reads measurements and still frames, which miss what an editor hears: pacing, pauses, vocal energy, music bed, sound effects, and transitions.");
    expect(heard).toContain("First write down what you hear: delivery pace, breaths and pauses, background music, sound effects, and any notable audio cues, with timestamps in the requested clock.");
    expect(heard).toContain("Give timestamps in the reference video's seconds (the passage starts at 12 s).");
    expect(heard).toContain('`learn_video_audio` with `videoId` "lv_1", `from` 12 and `to` 20');
    expect(heard).not.toMatch(/false start|tidied away|source_audio/);
    const seen = watch(learn);
    expect(seen).toContain("Another model is studying this reference video and can't watch video.");
    expect(seen).toContain("First write down what you watched (and heard when played at normal speed): cuts, camera framing, transitions, motion graphics animations, caption timing, and sound cues with timestamps in the requested clock.");
    expect(seen).toContain("First write down what you watched and heard with timestamps in the reference video's seconds (the stretch starts at 12 s).");
    expect(seen).toContain('`learn_video_clip` with `videoId` "lv_1", `from` 12 and `to` 20');
    // A reference clip carries no time on its pictures: the check doesn't send the watcher looking for one.
    expect(seen).not.toMatch(/top-left corner|picture's corner|watch_video/);
  });
});

describe("buildPromptParts static-first caching split", () => {
  it("produces byte-identical systemPrompt across different workDirs, projects, timelines, chat histories, and instructions", () => {
    const p1 = createProject("Video A", { fps: 30 });
    const p2 = createProject("Video B", { fps: 24 });
    const skills = [skill()];
    const caps: AgentCapabilities = { images: true, audio: false, files: true, shell: true, web: true, plan: true, toolPrefix: "mcp__scarlet__" };
    const a = buildPromptParts({
      project: { project: p1, timeline: emptyTimeline(p1.id) },
      skills,
      capabilities: caps,
      workDir: "/tmp/tasks-v2/aaa/artifacts",
      openNotes: 0,
      task: { kind: "edit", instruction: "Tighten the intro", agent: "claude", context: { time: 10 } },
    });
    const b = buildPromptParts({
      project: { project: p2, timeline: emptyTimeline(p2.id) },
      skills,
      capabilities: caps,
      workDir: "/tmp/tasks-v2/bbb/artifacts",
      openNotes: 4,
      earlier: [{ asked: "First cut", replied: "Done" }],
      task: { kind: "edit", instruction: "Add a punch-in at 2:10", agent: "claude", context: { time: 130 } },
      taskModels: [{ name: "Motion graphics", description: "Titles", by: { agent: "gemini", model: "gemini-3-pro" } }],
    });
    expect(a.systemPrompt).toBe(b.systemPrompt);
    expect(a.systemPrompt).toContain("# Your skills");
    expect(a.systemPrompt).not.toContain("/tmp/tasks-v2/");
    expect(a.systemPrompt).not.toContain("Video A");
    expect(a.systemPrompt).not.toContain("Tighten the intro");
    expect(a.contextMessage).toContain("Your task artifact directory is: /tmp/tasks-v2/aaa/artifacts");
    expect(a.contextMessage).toContain("Video A");
    expect(a.contextMessage).toContain("## Instruction\nTighten the intro");
    expect(a.includesInstruction).toBe(true);
    expect(b.contextMessage).toContain("Your task artifact directory is: /tmp/tasks-v2/bbb/artifacts");
    expect(b.contextMessage).toContain("# Earlier in this chat");
    expect(b.contextMessage).toContain("# Work the editor gives to other models");
  });

  it("asks the listener of a finished edit for the words alone, and never says what to listen for or what the transcript has", () => {
    const caps: AgentCapabilities = { images: true, audio: false, audioFiles: true, videoFiles: true, files: true, plan: false };
    const question = "Write down word for word everything said.";
    const { systemPrompt, contextMessage } = buildPromptParts({ project: "", skills: [], capabilities: caps, listenCheck: { version: "v3", from: 57, to: 117, question, verbatim: true } });
    expect(systemPrompt).toContain(question);
    expect(systemPrompt).toContain("Add nothing else");
    expect(systemPrompt).toContain("put HEARD alone on the first line");
    expect(systemPrompt).not.toMatch(/transcript|editing this video|clipped|leftover/);
    expect(contextMessage).toContain("`source_audio` with `version` v3, `from` 57 and `to` 117");
    expect(contextMessage).not.toContain(question);
  });

  it("keeps side-check systemPrompts byte-identical across different frames, passages, and timestamps", () => {
    const caps: AgentCapabilities = { images: true, audio: false, audioFiles: true, videoFiles: true, files: true, plan: false };
    const area1 = buildPromptParts({ project: "", skills: [], capabilities: caps, areaCheck: { mediaId: "m1", at: 12.5 } });
    const area2 = buildPromptParts({ project: "", skills: [], capabilities: caps, areaCheck: { mediaId: "m9", at: 304.0 } });
    expect(area1.systemPrompt).toBe(area2.systemPrompt);
    expect(area1.contextMessage).toContain("m1");
    expect(area2.contextMessage).toContain("m9");

    const listen1 = buildPromptParts({ project: "", skills: [], capabilities: caps, listenCheck: { mediaId: "m1", from: 10, to: 20, question: "First?" } });
    const listen2 = buildPromptParts({ project: "", skills: [], capabilities: caps, listenCheck: { mediaId: "m2", from: 80, to: 110, question: "Second?" } });
    expect(listen1.systemPrompt).toBe(listen2.systemPrompt);

    const watch1 = buildPromptParts({ project: "", skills: [], capabilities: caps, watchCheck: { version: "v1", from: 0, to: 20, question: "Opening?" } });
    const watch2 = buildPromptParts({ project: "", skills: [], capabilities: caps, watchCheck: { version: "v5", from: 40, to: 50, slow: 4, question: "Transition?" } });
    expect(watch1.systemPrompt).toBe(watch2.systemPrompt);
  });
});
