## December 16, 2026

- Added a confirmation prompt when quitting or restarting Scarlet while a library folder move, switch, reset, or cleanup is in progress.
- Cleared the pending library-move record (while keeping both copies intact) when startup recovery detects that the original and destination libraries have diverged, so subsequent launches do not repeatedly re-compare files.
