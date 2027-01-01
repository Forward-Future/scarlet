## December 24, 2026

- Gemini Cobalt can now listen to audio and watch video clips directly without routing every listening or viewing check through another model, and can be chosen for Hearing and Vision in Settings.
- Paused edits waiting on delegated work or an answer now hold their spot briefly for the linked computer that started the session (falling back immediately if that computer is offline or busy) so they do not restart from scratch.
- Downloading clips from web videos now retries once with a fresh page read on transient access errors, reports the underlying cause when a download fails, reconnects dropped streams, and times out stalled downloads promptly instead of waiting several minutes.
- Long edits now trim superseded full-video preview files along the way (keeping the current version’s preview and the previous one for quick undo) and run a throttled cache cleanup once an edit finishes instead of waiting hours.
- Layout checks can now open separate style guides referenced inside a skill.
- New whole-video requests now include a subtle optional **Double-check** switch beside **Whole video** in the message box (off by default, with a note that it takes more time and tokens but usually catches issues) to run a follow-up review once the edit saves, and active second-opinion or final checks appear as their own **Double-checking your video** row under **Working** (labeled **Ready to watch now**) with a **Skip** button.
