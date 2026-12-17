## December 16, 2026

- Stopped slow shared-library syncs (such as large style guides or transition packs) from falsely marking a healthy linked computer offline, and added a timeout so one stalled computer cannot block library syncing for the rest.
- Tightened checks on resource IDs sent by local editing tools and on saved generated-image metadata so unexpected paths cannot escape outside their intended scope.
- Preserved incoming videos moved from another computer when the final save step fails (for example, on a filesystem error) instead of deleting the only copy.
- Fixed CrisperWhisper transcription on Windows when the folder or username contains accented or other non-ASCII characters.
