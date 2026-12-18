# macOS native playback benchmark

Run this from a built Scarlet checkout with installed JavaScript dependencies and the macOS command-line tools. Use an empty directory under `/tmp` for the native shell and a fresh disposable library clone for each trial. The fixture preparer reads the selected version and copies its local media.

```sh
h=apps/desktop/scripts/native-playback
bench_root=$(mktemp -d /tmp/scarlet-native.XXXXXX)
scratch="$bench_root/shell"
trial="$bench_root/trial"
(umask 077 && node apps/server/scripts/prepare-playback-fixture.mjs --library "$source_library" --project "$project_id" --version "$version" --cache none --out "$trial")
python3 "$h/macos.py" prepare "$scratch"
python3 "$h/macos.py" start "$scratch" "$trial/data" "$project_id" &
native_driver=$!
```

The private umask lets the engine open a fresh fixture before it has all the files of an established library. On Apple Silicon the default development engine finds the helper built in the disposable checkout when available, and draws with it only when the trial library’s Settings → Advanced → Rendering engine is Scarlet. The fixture copies that choice from the source library. For an FFmpeg control of a library that uses Scarlet’s engine, prefix the `start` command with `SCARLET_NATIVE_FRAMES=off`. When supplying a custom engine, set `SCARLET_NATIVE_FRAMES` to the absolute helper path to test that build.

Wait for `$scratch/ready.json`. The driver uses `pnpm desktop:dev` in a disposable checkout, checks for another native preview before launching, and starts with activation prohibited and its window hidden. It then places that same non-key, mouse-transparent window below the wallpaper to obtain a drawable WebKit surface. It mutes only the private WebView. Native input goes directly to that view. `--ordered-out` reproduces the case where WebKit suppresses its presentation callbacks entirely.

For a pressure trial, start the private engine sampler and wait until its JSONL confirms an active source encoder. Use `--mode idle` for the matched control. Window pixel capture uses ScreenCaptureKit for the single benchmark window after checking existing capture permission. On a machine without permission, the capture command exits without prompting.

```sh
node apps/server/scripts/bench-playback-cache-load.mjs --fixture "$trial" --ready "$scratch/ready.json" --mode pressure --seconds 1800 &
cache_sampler=$!
python3 "$h/macos.py" capture "$scratch" "$trial/window-samples.txt" &
pixel_sampler=$!
python3 "$h/macos-trial.py" "$scratch" "$trial/manifest.json" --output "$trial/suite"
kill -TERM "$pixel_sampler"
wait "$pixel_sampler"
touch "$trial/stop-cache-monitor"
wait "$cache_sampler"
python3 "$h/verify-pixels.py" "$trial" "$scratch/ready.json"
node "$h/summarize.mjs" "$trial/suite/combined.json"
python3 "$h/macos.py" stop "$scratch"
wait "$native_driver"
```

The trial records 64 seeded seeks, up to 24 genuine edit boundaries and two 12-second playback windows. Each raw group and the combined report are written to `suite`. To resume an interrupted command in the same running private window, add `--resume`. For a matched second run, clone from the same fixture, point `prepare --repo` and `start --engine` at the implementation being tested, then pass `--match /path/to/baseline/suite` to the trial runner. This reuses the exact measurement script, input order and deadlines.

The rVFC measurement requires the requested frame PTS. When WebKit's media timestamp clock differs from its DOM clock, the report uses callback arrival for latency and preserves native display-time differences for consecutive cut frames. For each seek, `latencyMs` estimates the first matching picture after pointer release. When the last frame presented during the drag is still the exact target on the settled, paused player, `heldAtRelease` records this and video latency starts at zero. A covering picture still has to clear. The script follows each fetched frame into its temporary image URLs and checks which picture is on top. A still must appear on two consecutive animation callbacks. If a held picture covers an already decoded video frame, `videoRevealEstimate` marks when the covering picture clears. Both are estimates. The script records the matching video callback separately in `videoLatencyMs` and waits for it or the deadline before the next input, even when the still appears first.

The independent 30 Hz window capture compares a 20 × 12 interior RGB grid to the exact composed JPEG after the timed run. It reports a match only when the mean channel error is at most 13/255 and the prior picture was at least five levels worse. Similar or unchanged pictures can remain ambiguous. Read the number of matches, timeouts and missed inputs alongside the percentiles. Keep the sample grids and fixture library private.

Pixel verification also writes `post-start-stalls.json`. It pairs waits after the first presented frame with the next playback event, tests whether media time advanced, and checks the captured window pixels during the hold. An open wait is reported as a lower bound. Distance to the nearest genuine saved cut uses the fixture's full cut list. After both runs, `python3 "$h/compare-macos.py" "$before_trial" "$after_trial"` compares only positions with native presentation evidence in both arms and writes `native-pair-summary.json`.

## Timing navigation in the native editor

Build the workspace with `pnpm -r build` first. The following commands create a private library with the bundled interview and 96 empty projects, then open that interview in the same muted background window used above. No account or model is needed.

```sh
h=apps/desktop/scripts/native-playback
trial=$(node apps/server/scripts/prepare-navigation-fixture.mjs)
scratch="$trial/shell"
python3 "$h/macos.py" prepare "$scratch" --built-renderer
python3 "$h/macos.py" start "$scratch" "$trial/data" "$(cat "$trial/project")" &
driver=$!
```

Once `$scratch/ready.json` appears, leave the window on the sample and run the following commands. Allow the sample's playback cache to finish before collecting comparable runs.

```sh
echo '{"rounds":1}' > "$trial/warm.json"
python3 "$h/macos.py" run "$scratch" "$trial/warm.json" "$trial/warm-result.json" --measure "$h/navigation.js" --timeout 120
sleep 8
echo '{"rounds":20}' > "$trial/config.json"
python3 "$h/macos.py" run "$scratch" "$trial/config.json" "$trial/navigation.json" --measure "$h/navigation.js" --timeout 600
python3 "$h/macos.py" stop "$scratch"
wait "$driver"
```

Each timing starts at a programmatic click inside the native renderer. The requested content must be present and laid out on two successive animation frames. This estimates when the controls are visible. It excludes physical input, display scan-out, and waiting for all thumbnails or a decoded monitor frame. The project check waits for the timeline, sample title and Done count. The library check requires the sample title, format and disk size in the default wide window. Results retain all samples and nearest-rank p50 and p95. A missing control or a timeout fails the run. To compare an older build, repeat with a fresh trial and use the same scripts from this checkout. Pass `--repo /path/to/built/checkout` to `prepare` to select the other renderer and engine. Keep the window size and workload the same. These are in-app navigations and exclude cold application launch, sign-in, linked projects, experimental tabs and external services.
