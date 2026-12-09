---
name: find-sources
description: "Opt-in pass: find and place the actual posts, tweets, articles, papers, or charts behind specific claims the speaker cites — using supplied links first without searching, only searching the live web for unlinked attributed claims, and flagging web-found sources for the editor to verify."
category: Picture and graphics
---

# Find cited sources

Opt-in pass for backing up attributed claims with the real source on screen — the actual tweet, post, article, paper, announcement, or chart the speaker cites. Run this only when the editor invokes `/find-sources`, asks to look up cited sources or receipts, or chains it in a skill of their own; never run it unprompted during a routine edit.

Builds on /b-roll and /motion-graphics in the active style, overriding /b-roll's "First, describe / make nothing" step unless the editor asks to plan or list sources first. If the editor points to a specific moment, selection, or existing edit card, work only on that spot; otherwise scan the current edit.

## Check supplied links and footage first — skip searching

Before touching live web search, gather every source the editor already gave you:

- Links in the current message, earlier chat messages, raw-file notes, or attached files.
- Posts, tweets, URLs, articles, charts, or announcements already visible in the project's screen recordings (search them with `screen_text` first — tweet URLs, handles, and articles often appear later in the screen recording) or imported images.

When a claim is already covered by a supplied link or a URL found in a screen recording, capture that exact URL directly (`web_capture`, or `web_video` for a video link) and **skip web searching completely**. When it is already clear and cursor-free in a project screen recording, pull a full-resolution frame (`media_frame` with `path`, or `{ mediaId, t, area }` in `graphic_render`) without searching. Only search the live web for claims that have no supplied link or usable recording.

## Search narrowly — attributed claims only

Do not search the web for every person, company, or topic mentioned. Only look up an unlinked source when the speaker attributes a **specific claim, quote, post, tweet, announcement, paper, report, or figure** to a named person, account, organization, or publication (for example, *"Elon Musk claimed older protocols are no longer secure"*, *"the joint statement says…"*, *"the study found…"*).

- Skip casual name-drops, general opinions without a specific source, and concepts better shown as a drawn graphic.
- **Stop quickly if you can't verify the exact source — and prefer real visuals over a plain text box.** Run a focused lookup for the named author/organization and the specific claim. Always prefer capturing a high-resolution, easy-to-read screenshot of the primary tweet, post, article, or chart. If it cannot be found and confirmed quickly — or is deleted, private, paywalled, or only paraphrased with no identifiable post — stop searching. Show a real portrait/photo (`web_image`) when appropriate, stay on clean camera, or add a To do naming the claim and asking the editor for the link. Never guess, grab an unrelated post, fabricate a screenshot, or default to typing the quote into a plain dark text box with just a few words.

## Verify the primary source before placing it

- Confirm the author or publication, the date, and the actual wording match what the speaker is attributing. Use the primary post, announcement, or paper rather than third-party commentary or a parody account.
- Capture and frame the source cleanly using /b-roll and /motion-graphics in the active style:
  - Keep the speaker visible beside the post by default (floating over the shoulder over natural live camera, side-rail, or split-screen) and reserve full-screen for dense passages that genuinely need the width.
  - Capture at full sharpness (`web_capture` with a narrow `width` of about 480–560 px for beside-camera layouts, choosing `colorScheme: "light"` over dark footage or `"dark"` over very bright footage so the card contrasts naturally), crop clutter, keep attribution visible, and highlight the quoted words in place in sync with speech.
  - On tweets and X posts, keep the native X UI and verified engagement counters (`platform.twitter.com/embed/Tweet.html?id=<id>&theme=light` over dark footage, paired with verified counts from `api.fxtwitter.com/status/<id>` via `web_capture`) — never invent counts.
  - When a generic placeholder or portrait already sits on that exact beat, replace it cleanly with the verified source instead of stacking two visuals over the same moment.

## Let the editor decide

- **If the editor asked to plan or list first**, leave ranged To dos naming each unlinked attributed claim (and the beat it covers) without searching or building yet, so the editor picks which ones to fetch.
- **Flag every live-web-discovered source for review.** Whenever an edit uses a source you found through live web search (rather than a link the editor supplied), mark it with `check` (or `edit_flag`) so it lands in Needs review. Name the author or publication, date, and URL in the edit's reason so the editor can verify it is the exact source they meant before keeping it.
- Edits built directly from links the editor explicitly provided do not need an unverified-source check unless another judgment call (such as tight text or framing) warrants review.
- Inspect placed frames (`timeline_frame`) at normal viewing size across the opening, highlight cue, and hold to confirm legibility, visible highlights, and clean timing with the spoken words.

`timeline_transcript`, `transcript_search`, `screen_text`, `notes_list`, `faces`, `timeline_framing`, `media_frame`, `web_image`, `web_capture`, `web_video`, `graphic_render`, `style_guide_get`, `asset_add`, `timeline_propose`, `timeline_frame` and `edit_flag` cover what this needs.
