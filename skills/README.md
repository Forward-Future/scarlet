# Scarlet editing workflows

Every project uses the same library. A skill command pins its guide to the task. The default dialogue workflow is `/dialogue-pass`. Scarlet records a built-in dialogue shortcut as an editing operation. The agent can consult any enabled guide and choose tools based on the request and footage.

| Stage | Workflow | Use it when |
|---|---|---|
| Story and pacing | [Dialogue pass](dialogue-pass/SKILL.md) | Remove abandoned starts, redundant takes and distracting pauses while preserving the speaker’s meaning and pace. A selected passage limits the cut. |
| Story and pacing | [Fit a target length](fit-length/SKILL.md) | Bring the edit to a running time you name by taking out the passages it needs least, and offer the rest when hitting the number would cost something. |
| Story and pacing | [Speed through waits](speed-through-waits/SKILL.md) | Play installs, builds, renders and loading fast instead of cutting them, with every track in sync and speech at normal speed. |
| Story and pacing | [Split edits](split-edits/SKILL.md) | J and L cuts: let the next voice lead into its shot, or a line carry on over the listener, in interviews, conversations and reactions. |
| Story and pacing | [Multi-camera editing](multi-cam/SKILL.md) | Sync multiple cameras and audio tracks, match speakers to angles, and switch shots with natural pacing for podcasts and interviews. |
| Story and pacing | [Hook](hook/SKILL.md) | Suggest the strongest moment from later in the video as a cold open at the very start, for the editor to keep or send back for another. |
| Story and pacing | [Sponsor segue](sponsor-segue/SKILL.md) | Find a sponsor segue recorded out of order (often at the end after the outro) and automatically place it in the most organic, seamless spot within the first ~50% of the video, as close to 50% as possible, leading into the sponsor integration. |
| Story and pacing | [Make a short](short/SKILL.md) | Turn a long video into one 60 to 120 second short: one standalone idea, a hook in the first seconds, a payoff at the end, tight high-energy cuts, vertical layouts (split-screen, floating cards, full-screen), constant movement, lots of B-roll and captions. |
| Story and pacing | [Make viral clips](clips/SKILL.md) | Take a finished video, find its most clippable 15 to 90 second moments (entertaining, shocking, compelling, viral potential), and turn each one into its own mix with burned-in captions while leaving the finished video untouched. |
| Sound | [Clean up audio](clean-up-audio/SKILL.md) | Take out hiss, hum, rumble and a roomy echo so the voice sounds clear and natural, without the processing being heard. |
| Sound | [Even out the levels](even-levels/SKILL.md) | Keep every voice at one steady level and bring the finished mix to the loudness the platform expects. |
| Sound | [Music under speech](music-under-speech/SKILL.md) | Dip music under speech so every word is clear, and let it swell back up in the pauses and where nobody speaks. |
| Picture and graphics | [Frame the screen on what I'm doing](frame-screen/SKILL.md) | Frame tight on the pane or passage being used or read, with smooth zooms in and out as the subject changes. |
| Picture and graphics | [Punch-ins on a talking head](punch-in/SKILL.md) | Cut between the wide framing and a tighter one across jump cuts and on lines that deserve weight, with the face placed from where it actually is. |
| Picture and graphics | [Add captions](add-captions/SKILL.md) | Caption retained speech in short, readable lines. |
| Picture and graphics | [Motion graphics](motion-graphics/SKILL.md) | Full-screen animated explainers, split-screen graphics beside the speaker, floating props beside a shifted camera, and overlays on A-cam that move in sync with speech and read well on the footage, cohesive with the project's style. |
| Picture and graphics | [B-roll and graphics](b-roll/SKILL.md) | Plan B-roll and motion graphics across full beats and analogies as ranged To dos first, then build simple, constantly moving visuals mixing split-screens beside the speaker, camera side-shifts with floating cards or props, overlays, and full-screen cutaways only for the ones you ask for. |
| Picture and graphics | [Color matching and camera looks](color-match/SKILL.md) | Match exposure, white balance and contrast across cameras, or apply a style's saved color look consistently across the edit. |
| Picture and graphics | [Transitions](transitions/SKILL.md) | Use a dissolve, dip or push only where something changes, such as time, place or chapter, and keep the style consistent. |
| Examples | [Matt’s talking-head edit](matt-talking-head/SKILL.md) | Example end-to-end talking-head workflow chaining the dialogue pass, automatic sponsor segue placement, audio cleanup and leveling, screen framing, direct B-roll and active-style motion graphics, split edits, camera punch-ins, stepped wipe transitions, and color matching. Installed switched off: an example style to read or copy. |

The built-in `/tighten-pauses-here` command limits the request to local pauses. The dialogue guide sets the defaults for what to cut, what to review and how much space to leave around speech. It uses straight cuts. Editors can request audio smoothing separately. Project context, permissions and scope belong to Scarlet. [Skill and tool ownership](../docs/skills-and-tools.md)

Scarlet includes workflows adapted from Alex’s editing skills. [Upstream snapshot](https://github.com/Forward-Future/alexs-davinci-editing-skills/tree/984c321a45debcd7c207953dc3169d6992d14b15/skills) · [MIT license](../apps/desktop/src-tauri/licenses/alex-editing-skills.txt)

## Building on other skills

Scarlet's code knows no skill by its name. A skill says what it is in its own header: `category:` files it, and `runs:` makes it the guide of one of Scarlet's built-in commands (`runs: dialogue-pass, tighten-pauses-here`), whatever the skill is called. So any skill here can be renamed, rewritten or deleted, or replaced by one an editor writes from scratch, and Scarlet keeps working. Skills Scarlet no longer ships are listed in [retired.json](retired.json), so older libraries upgrade cleanly. A skill names tools, never a model: which model does a kind of work is the editor's choice in Settings → Models.

An editor's own style can add to shipped guides instead of copying them. Call a guide by its command in the skill's text, at the place it applies, and write what differs beside the call: `/frame-screen, with these changes: my camera inset is 1.5:1 with rounded corners.` Scarlet reads every guide a skill calls ahead of the skill itself, in the order it calls them, and the skill wins where they differ. A skill that calls `/dialogue-pass` runs a pass by its own command. A guide can also be named in the header (`extends: dialogue-pass`, several with commas between them). The guides' later improvements reach the style. Keep what suits every editor in the shipped guide and what is one editor's own in theirs. [Matt's talking-head edit](matt-talking-head/SKILL.md) works this way.
