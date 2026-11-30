---
name: short
description: Turn a long video into one 60 to 120 second short that a stranger stops for, follows and finishes: one idea, a hook in the first seconds, a payoff at the end, cut tight, framed for its shape and captioned.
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

Cut tighter than the long video, never breathless:

- Take out every aside, repeated point, recap, false start, filler and wait inside the moment. A sentence that only leads to the next one usually goes.
- Inside a sentence, the next word follows the last as if said in one breath, about five hundredths of a second apart. Between sentences, about a tenth of a second. Keep a beat only before a reveal or for a result the viewer needs to see.
- Every word that stays plays whole, and every join makes sense as heard: no question cut from its answer, no "the second thing" without the first.
- End on the last word of the payoff, or a reaction just after it, with no outro, call to action or sign-off. An ending that flows back into the opening line, so the short loops, is a bonus.

## The look

Something changes on screen every few seconds: a cut, a framing, a screen, the captions. Straight cuts only: no dissolves, wipes or whooshes.

- **Framing.** /punch-in, with these changes: in a vertical short the face fills more of the frame, eyes about a third down, and the framing changes on most cuts and on the lines that land hardest, about every three to six seconds. Place each frame from where the face actually is.
- **Screens.** /frame-screen, with these changes: in a vertical short, frame the part of the screen being used or read tight enough to read on a phone, and go back to the face once it has been seen.
- **Captions.** /add-captions, with these changes: big and bold, one to four words at a time, the spoken word highlighted as it is said, a quick pop in. Place them a little below the middle of the frame, clear of the face, the bottom fifth of the picture and the right edge, where the apps put their buttons and text.
- **Sound.** Speech loud, clear and even. No music unless the editor asks, and then well under the voice.

Add no title card, logo, progress bar or effect unless asked.

## Checking it

Watch the first three seconds as a stranger would: if they don't say why to stay, change the opening. Then check every join with `timeline_join_audit`, and the framing and captions on the picture with `frame_contact_sheet`, at the hook, at each change of framing and at the end.

In your reply, say what the short is about in a sentence, its length, and its opening line. Name the next one or two moments that would also make a good short, by their time and a few words, so the editor can ask for them.

`timeline_transcript`, `transcript_search`, `timeline_first_cut`, `timeline_framing`, `captions_generate`, `timeline_propose`, `timeline_join_audit` and `frame_contact_sheet` cover what this needs.
