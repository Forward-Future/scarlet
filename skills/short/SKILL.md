---
name: short
description: "End-to-end edit for Reels, TikTok, and YouTube Shorts — from raw vertical footage or pulled from a long video: immediate hook, tight high-energy cuts, dynamic vertical layouts (split-screen, floating cards, full-screen), constant movement, B-roll, punchy sound, and safe-zone captions."
category: Getting started
suggested: 2
---

# Make a short

A bare `/short` builds a standalone vertical short for TikTok, Instagram Reels, or YouTube Shorts in the active style — either editing raw short-form footage end to end (typically 15 to 90 seconds) or turning one strong moment from a longer video into a 60 to 120 second short, unless the editor names another length. Either way, someone who never saw anything before stops scrolling in the first seconds, follows it with zero setup, and watches to the end.

If the editor names a single pass, source, selection, or cut (for example, “just add captions” or “only tighten the cuts”), work only on that. Keep an existing edit’s composition and sync.

## Raw footage vs. a long video

- **From raw short-form footage:** When the project holds raw clips recorded directly for a short, edit the piece end to end right in the open mix. If the open mix is not yet 9:16 vertical and the editor didn’t ask to keep it landscape, check whether to work in a 9:16 mix (`version_create`) or adapt the current mix. Check lip sync (`lip_sync`) when camera and external mic are separate tracks.
- **From a long video:** A short is a new edit made from the long one, not the long one squeezed. Work on the mix that is open — usually a 9:16 vertical mix of its own made from the Mixes menu so the long edit stays as it was. When the open mix is the long edit’s main mix and the editor didn’t say to cut it down, ask once, with the choices “Cut this mix down” and “I’ll make a short mix first”, and stop until they answer.

## Choosing the moment

When working from a long video, read the whole edit before choosing. When working from raw short-form footage, apply the same test to trim straight to the sharpest arc:

- **One idea.** One claim, story, result or lesson, start to finish. A second topic makes it two shorts.
- **Standalone.** A stranger follows it with no setup. It never leans on “as I said”, “this one”, “that model” or a name never introduced; start earlier, or say the name where it first comes up, or choose another moment.
- **Hooked.** Within the first two or three seconds the viewer knows why to stay: a bold claim, a surprising number or result, a question they want answered, a reaction, the moment something works or breaks. No greeting, no “hey guys”, no “so”, no “in this video”, no setup before the hook.
- **Paid off.** The hook’s promise is answered before the end, and the short ends on that answer, the punchline or the result, never on the sentence that leads into the next topic.
- **Alive.** Prefer energy in the voice, a strong opinion, a disagreement, a mistake and its fix, a line people would quote, or a result the viewer sees appear on screen, over a calmer passage that says the same thing.

The best line for the hook is often in the middle or at the end of the moment. Open on it, then go back to the setup if the short needs one. Lines can come from different places in the video when together they tell the moment more clearly, but they never change what the speaker meant, and a claim keeps the qualification that came with it.

Fewer strong seconds beat a full minute of weak ones. Don’t pad a moment to reach a target length: when the best one stands on its own at 45 seconds, say so and let the editor decide. Stop under the length the editor asked for.

## Building the cut

Build the short from the source with `timeline_first_cut`: the chosen lines as keeps by their transcript words, in the order the short plays, hook first.

Cut tight and keep the energy up the whole way. A short moves faster than a long video:

- Take out every aside, repeated point, recap, false start, filler, breath and wait inside the moment. A sentence that only leads to the next one goes. When a point is made twice, keep the punchier delivery.
- Keep the lines said with the most energy. A flat stretch that only explains goes, or is cut down to the words that carry it.
- Inside a sentence and between sentences alike, the next word comes straight in, about five hundredths of a second after the last. No pause survives unless it holds a beat before a reveal or a result the viewer needs to see, and then only as long as it takes to land.
- Every word that stays plays whole, and every join makes sense as heard: tight never means a clipped word, a question cut from its answer, or “the second thing” without the first.
- End on the last word of the payoff, or a reaction just after it, with no outro, call to action or sign-off. An ending that flows back into the opening line, so the short loops, is a bonus.

## Sound

Viewers watch shorts mostly on phone speakers in noisy places:

- When starting from raw footage (or whenever the audio hasn’t been polished yet), run /clean-up-audio and /even-levels so the voice is bright, clear, loud, and steady from the very first word.
- Leave music out unless a track is already in the project or the editor asks for one; when music is present, run /music-under-speech so it sits cleanly underneath the voice, and use `music_beats` when cutting fast B-roll to the track’s rhythm.

## Layouts

Mix layouts to fit each beat instead of staying locked to one frame for the whole short. Open the hook and land the payoff full-screen on the speaker’s face, then shift layouts for proof, demos, reactions and lists. When the editor asks for a format by name (such as “split-screen”, “floating cards”, “picture-in-picture”, “letterbox with headline” or “listicle”), build around that format.

- **Full-screen talking head.** The default for hooks, stories, claims and punchlines, paired with tight punch-ins and quick cuts to full-screen B-roll.
- **Stacked split-screen (B-roll or demo on top, camera on bottom).** Split the vertical frame roughly 50/50 or 60/40 so the screen demo, clip or B-roll plays above while the speaker stays visible underneath, with captions along the middle seam. Use this whenever seeing both the speaker’s expression and the visual proof carries the beat.
- **Floating cards over camera.** Keep the speaker full-screen while rounded screenshots, portraits, articles, posts or animated stats pop into the upper half of the frame for two to four seconds and leave cleanly when the point moves on. Keep the background natural rather than fading it to black behind floating cards: over dark footage, capture web pages and posts in Light Mode (`web_capture` with `colorScheme: "light"`, `&theme=light` on X embeds) with `cornerRadius` and `shadow`, and when a dark screenshot or portrait sits over dark footage, mount it inside a crisp off-white editorial frame (`#F2EFEA`, ~10 px padding or `borderWidth` ~8–10 with `borderColor: "#F2EFEA"`) so dark edges never blend into dark backgrounds, keeping the speaker’s face clear underneath.
- **Two-speaker stacked split-screen.** On interviews, podcasts or debates with two cameras, stack both speakers top and bottom during quick back-and-forth and reactions, then snap to full-screen on one speaker when they tell a story or land the punchline.
- **Picture-in-picture.** Let a screen demo or clip fill the frame with the speaker in a small rounded box in a clear corner when the screen itself is the star.
- **Letterboxed widescreen + top headline.** When wide footage (dense dashboards, side-by-side comparisons, wide shots) breaks if cropped vertical, keep the widescreen picture centered in the middle, add a bold short hook headline above it and captions below.
- **Visual listicle or comparison.** When the moment counts through steps, items or a before-and-after, keep a clean numbered label or side-by-side split on screen so the viewer tracks the progression to the last item.

## Movement

The picture never sits still for long: something changes every two or three seconds — a cut, a layout shift, a framing, a move, a B-roll shot, a floating card or a screen. Cut straight between shots: at this pace a dissolve, wipe or whoosh slows the short down and reads as dated.

- **Punch-ins.** /punch-in, with these changes: in a vertical short the face fills more of the frame, eyes about a third down, and the framing changes on nearly every cut, stepping between about 100, 115 and 130 percent so no two framings in a row are the same. Go tighter still on the hook and the punchline. Place each frame from where the face actually is.
- **Moves.** Between cuts, keep the picture alive: a slow push in through a line that builds, a quick zoom in, about a quarter of a second, on the word that hits hardest, and a pull back out where the thought turns. Make them with `timeline_framing`, never so many in a row that the face drifts or the moves start to look like a pattern.
- **Screens.** /frame-screen, with these changes: in a vertical short, either stack the screen above the speaker in a split-screen or frame the part being used or read tight enough to read on a phone, move to each new thing it shows, and cut back to the face once it has been seen.

## B-roll and graphics

Cover a lot of the short with B-roll and clean visuals: something new to see roughly every few seconds wherever the speaker names a thing, a place, a product, a result, a number or a story, often a third to half of the running time.

/b-roll and /motion-graphics in the active style, with these changes: in a short, don’t stop at To dos. Place the B-roll yourself: footage in the project’s Media first, then what the line is about on the web — a real photo, portrait, or logo (`web_image`), a page, post, or headline (`web_capture`), or a clip from a public video (`web_video`, then `asset_add`) — before falling back to a bold phone-legible visual card, shown full-screen, in the top half of a stacked split-screen above the speaker, or as a floating rounded card over the upper frame. Keep source and license details and follow the editor’s preference for web source review. Each shot holds about one to three seconds, cuts in on the word it shows and out on a beat, and a run of quick shots is fine where the speaker lists things. A still moves: a slow push or pan across it. The voice runs on under every shot. The hook and the punchline stay full-screen on the speaker’s face. Leave a To do only where nothing that fits can be found or made, saying what to shoot or find.

Add no intro title card, logo, progress bar or decorative effect unless asked.

## Captions and color

- **Captions.** /add-captions in the active style, with these changes: big and bold, one to four words at a time, the spoken word highlighted as it is said, a quick pop in. Place them a little below the middle of the frame (or along the middle seam in a stacked split-screen), clear of faces, the bottom fifth of the picture and the right edge, where the apps put their buttons and text. They stay over B-roll as well, with names and numbers corrected at the source (`transcript_fix`).
- **Color.** When starting from raw footage with mixed clips or an active style look, run /color-match so every shot shares clean, consistent exposure and skin tones.

## Before you hand it back

Watch the first three seconds as a stranger would: if they don’t say why to stay, change the opening. Then check every join with `timeline_join_audit`, and the layout, framing, B-roll and captions on the picture with `frame_contact_sheet` and `timeline_frame`, at the hook, at each change of shot or layout and at the end:

- Frame one hooks immediately with solid lip sync, crisp phone-ready sound, and no clipped words or dead breath.
- No stretch of more than about three seconds sits still without a meaningful visual change, and no line drops in energy.
- Faces, split-screens, B-roll, graphics, and captions all stay cleanly inside the 9:16 mobile safe zone with zero overlap and effortless legibility at phone size.

Your reply says in a sentence what the short is about. When cutting from a long video and one or two other moments would also make a good short, name them by their time and a few words in the reason of the edit that builds this one, so the editor can ask for them.

`timeline_transcript`, `transcript_search`, `timeline_first_cut`, `timeline_framing`, `lip_sync`, `music_beats`, `web_image`, `web_capture`, `web_video`, `graphic_render`, `asset_add`, `captions_generate`, `transcript_fix`, `timeline_propose`, `timeline_join_audit`, `frame_contact_sheet` and `timeline_frame` cover what this needs.
