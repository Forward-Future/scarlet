# Native interface timings

Use the [macOS driver](MACOS.md) with a disposable, local-only fixture. Follow the navigation setup in that guide, passing `--surfaces` to `prepare-navigation-fixture.mjs`. This creates a 32-project library with the transcribed sample interview, built-in skills, a saved style and a Learn session. Use `project_id=$(cat "$trial/project")` for the commands below. Start on that interview. Keep the default drawable 1280 × 800 window behind the desktop. The driver verifies focus isolation and mute. The script sends synthetic clicks and Escape inside that view, changes the fixture's library layout and leaves forms unsaved.

After the driver writes `ready.json`, use the same scratch directory and sample project ID as for startup.

```sh
h=apps/desktop/scripts/native-playback
node --test "$h/surfaces.test.mjs"
printf '{"project":"/p/%s","section":"all","rounds":20,"settle":45}\n' "$project_id" > "$scratch/ui-config.json"
python3 "$h/macos.py" run "$scratch" "$scratch/ui-config.json" "$scratch/ui-results.json" --measure "$h/surfaces.js" --timeout 600
```

Inspect `results.passed` and `results.overBudget`, then stop the driver as in the macOS instructions. Each summary row gives sample count, median and p95 in milliseconds, then peak observed Settings and Devices request counts. Resource Timing may omit desktop bridge requests. A full pass requires at least 20 rounds and every nearest-rank p95 below 50 ms. Use `workspace`, `library` or `settings` for diagnosis only. Keep the same fixture, viewport, order and settling time for comparisons.

Timing ends on the first animation callback with the expected controls and content visible. The 45 ms settling interval follows each step. This measures navigation in a running window, including the main routes, settings tabs, new and saved editors, and selected panels and dialogs. Cold launch, redirects, nested pickers, exceptional states, remote devices, other window sizes, media presentation and work submitted to a model or exporter are outside this check.
