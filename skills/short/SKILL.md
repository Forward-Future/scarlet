---
name: short
description: Turn a long video into one 60 to 120 second short that a stranger stops for, follows and finishes: one idea, a hook in the first seconds, a payoff at the end, tight high-energy cuts, dynamic vertical layouts (split-screen, floating cards, full-screen), constant movement, lots of B-roll and captions.
category: Story and pacing
---

# Make a short

A short is one moment from the long video that someone who never saw it stops scrolling for, understands from the first words, and watches to the end. It runs 60 to 120 seconds unless the editor names another length. It is a new edit made from the long one, not the long one squeezed.

## Where it goes

Work on the version that is open. A short is usually a version of its own, such as a 9:16 vertical version made from the version menu, so the long edit stays as it was. When the open version is the long edit's main version and the editor didn't say to cut it down, ask once, with the choices "Cut this version down" and "I'll make a short version first", and stop until they answer.

## Choosing the moment

Read the whole edit before choosing. A good short is:

- **One idea.** One claim, story, result or lesson, start to finish. A second topic makes it two shorts.
- **Standalone.** A stranger follows it with no setup. It never leans on "as I said", "this one", "that model" or a name never introduced; start earlier, or say the name where it first comes up, or choose another moment.
- **Hooked.** Within the first two or three seconds the viewer knows why to stay: a bold claim, a surprising number or result, a question they want answered, a reaction, the moment something works or breaks. No greeting, no "so", no "in this video", no setup before the hook.
- **Paid off.** The hook's promise is answered before the end, and the short ends on that answer, the punchline or the result, never on the sentence that leads into the next topic.
- **Alive.** Prefer energy in the voice, a strong opinion, a disagreement, a mistake and its fix, a line people would quote, or a result the viewer sees appear on screen, over a calmer passage that says the same thing.

The best line for the hook is often in the middle or at the end of the moment. Open on it, then go back to the setup if the short needs one. Lines can come from different places in the video when together they tell the moment more clearly, but they never change what the speaker meant, and a claim keeps the qualification that came with it.

Fewer strong seconds beat a full minute of weak ones. Don't pad a moment to reach 60 seconds: when the best one stands on its own at 45, say so and let the editor decide. Stop under the length the editor asked for.

## Building it

Build the short from the source with `timeline_first_cut`: the chosen lines as keeps by their transcript words, in the order the short plays, hook first. Keep every synchronized track, camera and screen together.

Cut tight and keep the energy up the whole way. A short moves faster than the long video:

- Take out every aside, repeated point, recap, false start, filler, breath and wait inside the moment. A sentence that only leads to the next one goes. When a point is made twice, keep the punchier delivery.
- Keep the lines said with the most energy. A flat stretch that only explains goes, or is cut down to the words that carry it.
- Inside a sentence, the next word comes straight in, about three hundredths of a second after the last. Between sentences, about five hundredths. No pause survives unless it holds a beat before a reveal or a result the viewer needs to see, and then only as long as it takes to land.
- Every word that stays plays whole, and every join makes sense as heard: tight never means a clipped word, a question cut from its answer, or "the second thing" without the first.
- End on the last word of the payoff, or a reaction just after it, with no outro, call to action or sign-off. An ending that flows back into the opening line, so the short loops, is a bonus.

## Layouts

Mix layouts to fit each beat instead of staying locked to one frame for the whole short. Open the hook and land the payoff full-screen on the speaker's face, then shift layouts for proof, demos, reactions and lists. When the editor asks for a format by name (such as "split-screen", "floating cards", "picture-in-picture", "letterbox with headline" or "listicle"), build around that format.

- **Full-screen talking head.** The default for hooks, stories, claims and punchlines, paired with tight punch-ins and quick cuts to full-screen B-roll.
- **Stacked split-screen (B-roll or demo on top, camera on bottom).** Split the vertical frame roughly 50/50 or 60/40 so the screen demo, clip or B-roll plays above while the speaker stays visible underneath, with captions along the middle seam. Use this whenever seeing both the speaker's expression and the visual proof carries the beat.
- **Floating cards over camera.** Keep the speaker full-screen while rounded screenshots, articles, posts or animated stats pop into the upper half of the frame for two to four seconds and leave cleanly when the point moves on (use `cornerRadius` and a subtle border on captured visuals, or transparent `/motion-graphics` overlays via `graphic_render`, keeping the speaker's face clear underneath).
- **Two-speaker stacked split-screen.** On interviews, podcasts or debates with two cameras, stack both speakers top and bottom during quick back-and-forth and reactions, then snap to full-screen on one speaker when they tell a story or land the punchline.
- **Picture-in-picture.** Let a screen demo or clip fill the frame with the speaker in a small rounded box in a clear corner when the screen itself is the star.
- **Letterboxed widescreen + top headline.** When wide footage (dense dashboards, side-by-side comparisons, wide shots) breaks if cropped vertical, keep the widescreen picture centered in the middle, add a bold short hook headline above it and captions below.
- **Visual listicle or comparison.** When the moment counts through steps, items or a before-and-after, keep a clean numbered label or side-by-side split on screen so the viewer tracks the progression to the last item.

## Movement

The picture never sits still for long: something changes every two or three seconds — a cut, a layout shift, a framing, a move, a B-roll shot, a floating card or a screen. Straight cuts only between shots: no dissolves, wipes or whooshes.

- **Punch-ins.** /punch-in, with these changes: in a vertical short the face fills more of the frame, eyes about a third down, and the framing changes on nearly every cut, stepping between about 100, 115 and 130 percent so no two framings in a row are the same. Go tighter still on the hook and the punchline. Place each frame from where the face actually is.
- **Moves.** Between cuts, keep the picture alive: a slow push in through a line that builds, a quick zoom in, about a quarter of a second, on the word that hits hardest, and a pull back out where the thought turns. Make them with `timeline_framing`, never so many in a row that the face drifts or the moves start to look like a pattern.
- **Screens.** /frame-screen, with these changes: in a vertical short, either stack the screen above the speaker in a split-screen or frame the part being used or read tight enough to read on a phone, move to each new thing it shows, and cut back to the face once it has been seen.

## B-roll

Cover a lot of the short with B-roll: something new to see roughly every few seconds wherever the speaker names a thing, a place, a product, a result, a number or a story, often a third to half of the running time.

/b-roll, with these changes: in a short, don't stop at To dos. Place the B-roll yourself: footage in the project's Media first, then what the line is about on the web, a page, a post, a product or the part of a video that shows it (`web_capture`, `web_video`, `asset_add`), shown full-screen, in the top half of a stacked split-screen above the speaker, or as a floating rounded card over the upper frame. Each shot holds about one to three seconds, cuts in on the word it shows and out on a beat, and a run of quick shots is fine where the speaker lists things. A still moves: a slow push or pan across it. The voice runs on under every shot. The hook and the punchline stay full-screen on the speaker's face. Leave a To do only where nothing that fits can be found or made, saying what to shoot or find.

## Captions and sound

- **Captions.** /add-captions, with these changes: big and bold, one to four words at a time, the spoken word highlighted as it is said, a quick pop in. Place them a little below the middle of the frame (or along the middle seam in a stacked split-screen), clear of faces, the bottom fifth of the picture and the right edge, where the apps put their buttons and text. They stay over B-roll as well.
- **Sound.** Speech loud, clear and even. No music unless the editor asks, and then well under the voice.

Add no intro title card, logo, progress bar or decorative effect unless asked.

## Checking it

Watch the first three seconds as a stranger would: if they don't say why to stay, change the opening. Then check every join with `timeline_join_audit`, and the layout, framing, B-roll and captions on the picture with `frame_contact_sheet`, at the hook, at each change of shot or layout and at the end. Look for any stretch of more than about three seconds where nothing changes, and any line where the energy drops, and fix it.

In your reply, say what the short is about in a sentence, its length, its opening line, and any B-roll To dos left for the editor. Name the next one or two moments that would also make a good short, by their time and a few words, so the editor can ask for them.

`timeline_transcript`, `transcript_search`, `timeline_first_cut`, `timeline_framing`, `web_capture`, `web_video`, `graphic_render`, `asset_add`, `captions_generate`, `timeline_propose`, `timeline_join_audit`, `frame_contact_sheet`, `timeline_frame` and `watch_video` (or `watch`) cover what this needs.
