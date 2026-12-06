## December 5, 2026

- Moving split-screen and window shots now prepare for playback about three times faster: their outline is drawn frame by frame only while it moves.
- Scarlet now uses more of your computer's power to prepare video, sized to its processor and memory, instead of two jobs at a time on every computer, and backs off automatically when free memory runs low.
- Playing a section no longer stops other video preparation and starts it over; the section starts beside it.
- The card you open now prepares its video first and at full speed, ahead of guesses at the next one.
- Paused, the player now prepares the next few seconds after the playhead, so pressing Play starts sooner.
- Zoomed and cropped shots now play from their smaller preview copy instead of the full camera file.
- After Keep, Reject or undo, video already being prepared finishes and is reused instead of being thrown away.
- On Windows and Linux, previews now read HEVC camera files with the graphics chip where it can.
- Moving graphics now get a smaller preview copy for playback, so 4K overlays play and scrub much faster.
- Full-screen graphics with solid, gradient, or drawn backgrounds now save as smaller video files and skip rendering hidden video behind them.
- Graphics that stay still for a stretch now draw that still frame once instead of decoding every frame, and graphics that never move save as a single image.
- High-pass and low-pass dialogue filters now apply to playback and exports, and compressor attack and release times set in milliseconds now take effect.
