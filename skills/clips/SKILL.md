---
name: clips
description: Take a finished video, find its most clippable 15 to 90 second moments (entertaining, shocking, compelling, viral potential), and turn each one into its own version with burned-in captions while leaving the finished video untouched.
category: Story and pacing
---

# Make viral clips

Turn a finished video into a set of standalone social clips — each one a separate version of the project with captions burned into the picture, while the finished video stays untouched.

## Keep the finished video untouched

Never trim, reframe, or alter the open finished video. Read the finished edit first (`project_get`, `timeline_transcript`, and `timeline_get` as needed), check `otherVersions` from `project_get` so you never duplicate an existing clip's moment or version name, and spin off each clip into its own version with `version_create`.

## How many clips and what shape

- Create **3 to 5** clip versions by default, or the exact number the editor asks for. Quality beats quota: if a video only has two genuinely strong moments, create two rather than padding with weak ones.
- Default to **16:9 horizontal** (`aspect: "16:9"`) unless the editor explicitly asks for another shape (such as `9:16` vertical, `1:1` square, or `4:5` portrait).
- Name each version clearly and uniquely for the Versions menu, such as `Clip 1 - Why agents loop` or `Clip 2 - The 10x benchmark`.

## Choosing the most clippable moments

Read the entire finished transcript from start to finish before choosing. Pick non-overlapping moments, each **15 to 90 seconds** long (often 25 to 60 seconds — never pad a punchy 20-second beat, and never let a clip run past 90 seconds). Rank moments by viral potential:

- **Entertaining.** High energy in the voice, genuine laughs, vivid stories, sharp analogies, playful banter, or animated reactions.
- **Shocking or contrarian.** Counterintuitive claims, surprising numbers or results, myths challenged, unexpected mistakes, or dramatic turns.
- **Compelling and quotable.** Clear insights, strong opinions, heated back-and-forth, or lines viewers want to replay, quote, or send to a friend.
- **Hooked in the first 1 to 3 seconds.** Start straight on the boldest claim, question, reaction, or reveal — leave out greetings, "so", "anyway", and slow setup. If the strongest hook line arrives partway through the moment, note that it can open the clip before rolling into the brief setup without changing what the speaker meant.
- **Standalone with a clean payoff.** A stranger scrolling past follows it with zero prior context (no dangling "as I said earlier" or unnamed "this one") and it lands on the punchline, answer, or reveal — never trailing into the next topic.

## Building each clip in its own version

For every chosen moment, call `version_create` with `name`, `aspect`, `skills: ["add-captions"]` (never pass `clips`), a short plain-English `message` for that version's chat heading, and a complete, self-contained `instruction` (the version's run does not see this chat) covering all five steps:

1. **Exact moment bounds.** Give the exact start and end timestamps on the finished timeline AND the exact opening and closing words so cuts land cleanly on quiet word boundaries.
2. **Isolate while keeping finished polish.** Trim the finished timeline down to the moment with `timeline_propose` (`rippleDelete` across all tracks — remove everything after `end` first, then everything before `start` so timestamps stay exact). Keeping the finished timeline preserves its existing multi-cam cuts, B-roll, graphics, color looks, and audio mix. Tighten any slow internal pauses or dead weight that drags momentum while keeping every word whole and the final length strictly between **15 and 90 seconds**. Only use `timeline_first_cut` if reordering a mid-moment hook line to the very front.
3. **Framing.** Keep the finished video's horizontal 16:9 framing clean and intact (preserving any screen recordings, multi-cam framing, B-roll, and motion graphics). Only reframe for another shape when the editor asks for one (for example `9:16` vertical, `1:1`, or `4:5`): in that case, locate speakers with `faces` and reframe with `timeline_framing` so faces fill the frame cleanly (eyes roughly a third down), or keep a clean centered letterbox for wide screen visuals that break if cropped tight.
4. **Burn in captions.** Visible native caption tracks render burned directly into playback and exported video. Remove any caption track carried over from the finished edit first so captions never double up, fix any misheard names or numbers with `transcript_fix`, and generate captions across the full clip with `captions_generate`. Follow the active style guide when one applies; otherwise use bold, high-contrast clip captions — short punchy lines (1 to 4 words at a time, or crisp 1-line phrases), per-word spoken highlighting (`highlightStyle: "pop"` or `"color"`), strong contrast (outline/shadow or dark pill backing), placed cleanly in the lower third and clear of faces, lower thirds, and on-screen visuals (or clear of bottom/right social UI overlays if the editor asked for vertical).
5. **Verify the finished clip.** Run `timeline_join_audit` on the clip's joins and inspect frames at the hook, middle, and ending with `frame_contact_sheet` to confirm crisp framing, single readable burned-in captions, and no clipped words or black frames.

## Closing reply

Confirm the finished video was left untouched, list each clip version created (its version name, source timestamp range, approximate length, and one short line on why it's clippable), and note that each version is building in the background and can be opened from the Versions menu.

`project_get`, `timeline_transcript`, `timeline_get`, `transcript_search`, `version_create`, `timeline_propose`, `timeline_first_cut`, `faces`, `timeline_framing`, `transcript_fix`, `captions_generate`, `timeline_join_audit` and `frame_contact_sheet` cover what this needs.
