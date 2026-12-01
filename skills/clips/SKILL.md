---
name: clips
description: Take a finished video, find its most clippable 15 to 90 second moments (entertaining, shocking, compelling, viral potential), and turn each one into its own mix with burned-in captions while leaving the finished video untouched.
category: Story and pacing
---

# Make viral clips

Turn a finished video into a set of standalone social clips — each one a separate mix in the project with captions burned into the picture, while the finished video stays untouched.

## Keep the finished video untouched

Never trim, reframe, or alter the open finished video. Read the finished edit first (`project_get`, `timeline_transcript`, and `timeline_get` as needed), inspect `otherVersions` from `project_get` (and check their timelines when in doubt) so no clip duplicates an existing mix's name or overlaps its source range, and spin off each clip into its own mix with `version_create`. If the editor asks for a moment that overlaps an existing clip mix, flag which mix it overlaps before proceeding.

## How many clips and what shape

- Create **3 to 5** clip mixes by default, or the exact number the editor asks for. Quality beats quota: if a video only has two genuinely strong moments, create two rather than padding with weak ones.
- Keep the finished video's shape unless the editor asks for another (such as 9:16 vertical, 1:1 square or 4:5 portrait).
- Name each mix clearly and uniquely for the Mixes menu, such as `Clip 1 - Why agents loop` or `Clip 2 - The 10x benchmark`.

## Choosing the most clippable moments

Read the entire finished transcript from start to finish before choosing. Pick non-overlapping moments, each **15 to 90 seconds** long, often 25 to 60. Don't pad a punchy 20-second beat, and keep a clip under about 90 seconds: past that it asks more of someone scrolling than most will give, and a longer moment usually holds two clips. Rank moments by viral potential:

- **Entertaining.** High energy in the voice, genuine laughs, vivid stories, sharp analogies, playful banter, or animated reactions.
- **Shocking or contrarian.** Counterintuitive claims, surprising numbers or results, myths challenged, unexpected mistakes, or dramatic turns.
- **Compelling and quotable.** Clear insights, strong opinions, heated back-and-forth, or lines viewers want to replay, quote, or send to a friend.
- **Hooked cleanly on a substantive phrase.** Start straight on the boldest claim, question, reaction, or reveal — leave out greetings, interviewer lead-ins, stray reactions, mouth noises, opening fillers ("so", "anyway", "um"), and context-dependent "yeah", "yes", or "no", while keeping meaningful opening words that belong to a standalone thought (such as "No one really knows…"). If the strongest hook line arrives partway through the moment, note that it can open the clip before rolling into the brief setup without changing what the speaker meant.
- **Standalone with natural cadence and a clean payoff.** A stranger scrolling past follows it with zero prior context (no dangling "as I said earlier" or unnamed "this one") and it lands on the punchline, answer, or reveal — never trailing into the next topic. Prefer intact, contiguous excerpts that preserve the speaker's natural rhythm rather than chopping out every pause.

## Building each clip in its own mix

For every chosen moment, make its own mix (`version_create`) with its name, the shape the editor asked for if any, a short plain-English `message` for that mix's chat heading, and an `instruction` that asks for the clip with captions and gives that mix's run everything it needs:

1. **Exact moment bounds.** The start and end on the finished timeline and the exact opening and closing words, so the cut lands on the words: the first consonant whole, the last syllable left to decay.
2. **Isolate while keeping finished polish.** Keep only the moment from the finished timeline, so its multi-cam cuts, B-roll, graphics, color looks and audio mix come with it. Keep the excerpt contiguous, the speaker's natural cadence intact, unless slow dead weight genuinely drags momentum; on multi-camera interviews cut across a physical camera switch rather than jump-cutting on the same shot (a crop or punch-in is not a camera switch). Every word plays whole, and the clip runs 15 to 90 seconds. A hook line from mid-moment can move to the very front.
3. **Framing.** Keep the finished video's framing clean and intact (screen recordings, multi-cam framing, B-roll and motion graphics). Only reframe for another shape when the editor asks for one: then faces fill the frame cleanly (eyes roughly a third down), or a clean centered letterbox keeps wide screen visuals that break if cropped tight.
4. **Burn in captions.** Captions across the full clip, never doubled by a caption track carried over from the finished edit, with misheard names and numbers fixed. Follow the active style guide when one applies; otherwise bold, high-contrast clip captions: short punchy lines (1 to 4 words at a time, or crisp one-line phrases), the spoken word highlighted, strong contrast, placed cleanly in the lower third and clear of faces, lower thirds and on-screen visuals (or clear of the bottom and right edges, where the apps put their buttons, in a vertical clip).
5. **Check the finished clip by ear and eye.** The first word starts cleanly with no clipped consonant, mouth noise or interviewer bleed, and the last finishes with its natural decay. The opening frame is on the speaker rather than an awkward reaction, an interviewer cutaway or a dead transition, and the framing, caption spelling and wrapping and contrast are clean, with no black frames or overlapping graphics.

Each mix's own run does that work; this run chooses the moments and writes their briefs.

## Closing reply

The finished video stays as it was. Each clip's own mix carries what the editor needs to know about it: its name says what it is, and its `message` says where it comes from in the source, the prompt or interviewer question that set it up (in its chat only, never overlaid on the video), and why it's clippable. Your reply says in a sentence what you found, not a list of the clips.

If the editor also asks for social post copy, write clean, restrained copy rather than hype: one specific declarative hook line, a blank line, then 1 to 2 verbatim sentences from the speaker (`From [Speaker]: "..."`, using ellipses for non-contiguous quotes). Never attribute the interviewer's premise as the speaker's claim, and skip hashtags, emojis, and generic clickbait.

`project_get`, `timeline_transcript`, `timeline_get`, `transcript_search` and `version_create` cover choosing the moments and starting their mixes.
