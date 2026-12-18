## December 17, 2026

- An edit that stops because Claude or Codex is too busy tries again by itself, and an edit on Codex that lost its connection for a moment and still finished is no longer marked as failed.
- When your plan’s limit stops three edits in a row, the rest wait on hold until you resume them. When only one model ran out, you can retry with another on the same account.
- When your Codex sign-in has expired, Scarlet says so at once.
- An edit on Gemini that ends on an error says so instead of being marked done, waits for your answer when it asks you something, and no longer holds up other Gemini edits for ten minutes when it gets stuck starting.
- A request sent while Codex or Claude Code is updating waits for the update instead of failing, and installing either one no longer gives up after five minutes on a slow connection.
- Using OpenCode in Scarlet no longer signs you out of OpenCode.
- The tokens and cost shown for an edit count everything the model did, including its helpers, every step of an OpenCode request and an edit you stopped.
- The Claude, Codex or Gemini model you chose for a kind of work, such as motion graphics, is used even when Scarlet couldn’t load that provider’s list of models.
- Asking Scarlet to try a request again on a different model runs it on that model.
- An edit cut short by quitting, pausing or a crash carries on where it was, with the answer you gave.
- Stop works the first time, even just as Scarlet restarts an edit, and also ends a web video that is still downloading.
- When you run Scarlet’s edits from the command line, a short restart of Scarlet no longer ends them, new ones start sooner after a lost connection, and closing the terminal stops the model.
- A request that lost its connection says it is queued once the wait to try again is over.
- Codex installed with mise or Volta now runs on a Mac, instead of failing on every request.
