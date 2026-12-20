# Native video rendering

Scarlet can compose an edited picture on the GPU. The editor turns this on with Settings → Advanced → Rendering engine → Scarlet (`render.engine` is `"scarlet"`). FFmpeg is the default and draws everything until then. A queued render keeps the engine it was asked for. Scarlet plans every layer of every picture. A worker process reads the recordings, draws the pictures and encodes them, and they stay on the GPU all the way. The existing audio mix, file assembly, exact-copy shortcut and cache remain in use.

There is a worker for each system:

- **Mac**, on Apple Silicon. AVFoundation reads the recordings, Metal draws and VideoToolbox encodes. The Mac app includes it.
- **Windows**, with an NVIDIA GPU. The H.264 and HEVC decoders that come with Windows read the recordings, Direct3D 11 draws and NVIDIA's encoder encodes. The installers include it.
- **Linux**, with an NVIDIA GPU. NVIDIA's decoder reads the recordings, CUDA draws and NVIDIA's encoder encodes.

The installed Windows app offers its worker where NVIDIA's driver is installed, and tells it to draw on no other maker's GPU: it hasn't been tried on those. Elsewhere the app draws with FFmpeg, whichever engine is chosen. The worker for Linux is experimental and excluded from the package. With any other encoder than Apple's or NVIDIA's, the worker hands its finished pictures to FFmpeg, which encodes them.

## Which pictures use it

- An uncached monitor seek requests one JPEG. Playback sections, background previews and standard exports can use a continuous sequence. An idle worker keeps decoders and shaders available for the next request. After 20 seconds without one it stops, except for the editor's last worker. That one closes its recordings, decoders and encoder and keeps its process for three minutes in all, so the next seek needn't wait for a new one. Interactive seeks can proceed during an export.
- The pictures a model checks its edit with use it too: a frame of the edit, the frames of a contact sheet or a watched page, the picture behind a graphic's check, and the reading of a frame's edges. They have up to four workers of their own and never take one a seek keeps ready. They average every source pixel, so a line one pixel thin still shows in a small picture. Everything in them has its own colors, as in FFmpeg's check pictures, so a picture drawn here can be compared with one FFmpeg drew. They hold as much detail as FFmpeg's at 1.4 times the size. On a 4K edit each took a twentieth of FFmpeg's processor time. The pictures scored at least 0.97 SSIM against FFmpeg's (0.984 at the median), and the edge readings were the same (December 15, 2026).
- The shared planner checks each visible layer, including the source clock, crop, motion, turn, mask, fades, corners, borders, shadows, blend mode, blurred areas and supported transitions. The workers also read ProRes 4444 graphics. For a clip that changes speed as it goes, or a recording whose pictures come at an uneven rate, the planner follows the time steps of the clip's own FFmpeg filters, so both renderers put the same picture on every frame.
- Captions are drawn by headless Chrome, as they are for FFmpeg, and laid over the picture.
- Color adjustments, camera Log and HLG become one color table for each look. FFmpeg makes the table once, with the filters it would use itself, and the worker looks every color up in it.
- An unsupported section uses the original FFmpeg renderer in full, whichever engine is chosen. Examples include PQ recordings, grain, noise reduction, sharpening, vignettes, grades with a mask or key, clips that play backwards, frosted caption backgrounds and imported transition packs. So does a blur, whip, zoom or spin transition of a clip whose own edge shows. Hardware disabled, original-quality software exports and unsupported platforms retain the existing renderer.
- The helper may stop, reject a format or report an unexpected frame time. A failed picture is retried from the beginning before the cache publishes anything. Cancellation stops the job. A partial or undrained hardware encode is rejected.
- A whole UHD delivery on Apple Silicon can use up to four native workers when Scarlet picks the job count. An explicit job count still controls the queue. Changing the renderer keeps the picture caches separate.
- NVIDIA's driver opens only so many encoder sessions at once. A section that gets none waits for a worker of Scarlet's that has one. FFmpeg draws the section when other programs hold them all.
- For standard 4K H.264 delivery on Apple Silicon, the direct encoder uses a quality value of 0.76. Tests on real footage compared 0.72–0.80 against the same lossless edit and FFmpeg’s default. Preview, custom quality and other platforms keep their own settings. NVIDIA's encoder gets the settings FFmpeg would give it, so its sections join with those FFmpeg made. The compositor preserves video luma and chroma through the layer blend, including values that would clip on a round trip through RGB. It converts artwork, borders and shadows to the same 709 codes and samples chroma at the center of each 2 × 2 block.
- On the Mac, adjacent missing UHD sections can share an encoder while each keeps its own frame plan, source clock and independently decodable cache file. Each new part starts with parameter sets and a verified IDR. A failed group retries individual sections from the original plan. A revision can reuse untouched sections.
- While an editor is waiting for a seek, an uncached preview from Apple's or NVIDIA's encoder can deliver complete movie fragments before the section finishes. Its video and FLAC follow the same continuous mix and the same section boundaries as the cache. The server checks the prefix against the completed file. The player evicts interrupted prefixes before retrying. Background work keeps using whole sections.
- A single FFmpeg process can split a continuous AVC session into staging files when the clock will round-trip through microseconds. The renderer validates the start and end of every staged file against the plan before publication. Other clocks keep separate writers.

## Playback after a jump

An engine that draws previews with a worker advertises the feature when opening the workspace and returning playback files. The player can subdivide a cold section on a committed seek. A near-end seek requests the tail with a little extra video before the target. In the final second it also requests the first second of the following section. The remaining pieces stay in playback order, including the lead-in in case the editor steps back. Existing reads and buffered media retain their original timestamps. Loops, active review, parked decoders and fast playback keep the ordinary plan.

The server accepts only frame-aligned splits of a known section. The child has its own cache entry and duration. Its inputs, transitions, placement and loudness come from the parent. Scarlet slices the parent’s frame plan, or trims the output of the same full FFmpeg graph on fallback. Audio starts at the difference of the two rounded sample positions in the parent mix. This keeps both sides sample-exact when the frame rate is fractional.

When Play follows a jump with more than a second left to watch in the section, the native player waits for the target to be buffered before starting new lookahead requests. Close to a boundary it still requests both sides together.

When a background request and the player share a loudness measurement or an audio mix, the work runs at the highest priority of its remaining readers. A seek can promote an already running process. Cancelling the seek gives that priority back without cancelling the other readers.

For an interactive Mac preview with two distinct video sources, Scarlet reads the initial camera and screen pictures concurrently. It updates the reader cache on one thread, then joins both reads before compositing in the original layer order. Still images, repeated sources, delivery renders and background jobs keep the sequential path.

For a large source step, the Mac reader can use the movie’s sample index to find the original seek anchor and advance by the exact number of pictures. It checks the time of the decoded picture before continuing on the original clock. Ineligible indexes and missed targets use the ordinary decode. The workers for Windows and Linux read every recording through its sample index, so they always know a picture by its number.

## Reusing unchanged camera pictures

For default Apple Silicon delivery, the helper can retain compressed pictures inside an edited 3840 × 2160 movie. A single opaque layer must cover the frame at original size, without crop, styling or effects. Source pictures must advance in order, one per output frame. A sample cursor checks the source clock, track and file before any bytes from a candidate are written. Candidates are bounded to 480 frames and 32 MiB. The first frames of each cache section go through the hardware encoder to establish a single output configuration.

The helper accepts a narrow subset of 8-bit progressive H.264. A candidate starts at a source IDR, with compatible sequence and picture parameters. Predicted pictures must use only the preceding reference. The helper copies the coded image slices without transcoding, retains the delivery stream’s parameter sets, and requires an independent IDR when encoding resumes. If the hardware encoder chose an IDR immediately before a copy, it encodes through to the next verified source IDR and tries the remaining pictures there. Any other declined candidate is rendered normally. A failed drain or unsafe resume invalidates the staged output. Audio is always mixed separately.

The benchmark counts source copies within the native frame count. Pass `smartCopy: false` to the renderer in a controlled comparison to disable the shortcut with a separate cache key. Picture comparisons against a compressed control can change even when copied frames are exact. For a copy audit, compare decoded pixels at the planned original sample indexes and check independent seeks on both sides of each join.

## Building and selecting the worker

Build the workspace dependencies and `@scarlet/render` first. The Mac and Windows desktop builds compile and stage the worker. A local update made from main on Windows leaves it out. For standalone local checks, use the root of this checkout and an absolute path to the worker.

On Apple Silicon with the Xcode command line tools installed, run

```sh
node packages/render/native/mac/build.mjs
export SCARLET_NATIVE_FRAMES="$PWD/packages/render/native/mac/dist/scarlet-frames"
export SCARLET_BIN_DIR=/Applications/Scarlet.app/Contents/MacOS
node packages/render/native/windows/smoke.mjs --worker "$SCARLET_NATIVE_FRAMES" --ffmpeg "$SCARLET_BIN_DIR/ffmpeg"
```

For standalone testing on x64 Windows with the Visual Studio C++ workload and Windows SDK installed, run

```powershell
node packages/render/native/windows/build.mjs
node packages/render/bench/native-windows.mjs --smoke-only
node packages/render/bench/native-windows.mjs --quick
node packages/render/bench/native-windows.mjs --whole
```

The Windows runner accepts `--sidecars DIR` to select FFmpeg and FFprobe. It checks generated graphics and H.264 before reading the library. A saved edit with visible HEVC recordings also gets the HEVC check. The default run pins the same saved 4K edit for both benchmarks and includes two alternating pairs per movie sample. Both delivery outputs are also scored against a lossless 36-frame edit outside of timing. Use `--whole` to compare complete 4K exports with a frame-by-frame score. It runs two pairs in opposite orders, using the desktop job count automatically. Use `--pairs 1` for a single exploratory pair. Read `comparison.txt` for times, encoder names, fallback counts, fifth-percentile quality, warning counts and possible timing issues. Supply `--concurrency N` to choose the limit. Compiling the worker and validating a plan on another OS cannot establish Windows hardware performance. `build.mjs --arch arm64` builds for Windows on ARM, which hasn't been tried yet.

On Linux with g++ and an NVIDIA driver, run

```sh
node packages/render/native/linux/build.mjs
export SCARLET_NATIVE_FRAMES="$PWD/packages/render/native/linux/dist/scarlet-frames"
node packages/render/native/windows/smoke.mjs --worker "$SCARLET_NATIVE_FRAMES" --ffmpeg ffmpeg
```

The drawing code for the GPU is already compiled in `kernels.bin`. After a change to `kernels.cu` or `layer.hpp`, make it again with `build.mjs --kernels` where NVIDIA's CUDA toolkit is installed.

What the workers for Windows and Linux have in common is in `native/shared`: the requests, the index of a recording, the pictures kept, ProRes 4444 and NVIDIA's encoder. A worker reads one request a line, in JSON, and answers with the pictures or packets. An empty request asks it to rest. These tests take any worker, also the Mac's. They compare its pictures with FFmpeg's or with the same arithmetic done in the test:

```sh
node packages/render/native/shared/test-shapes.mjs "$SCARLET_NATIVE_FRAMES" ffmpeg
node packages/render/native/shared/test-look.mjs "$SCARLET_NATIVE_FRAMES" ffmpeg
node packages/render/native/shared/test-blur.mjs "$SCARLET_NATIVE_FRAMES" ffmpeg
node packages/render/native/shared/test-plan.mjs "$SCARLET_NATIVE_FRAMES" ffmpeg
node packages/render/bench/native-worker.mjs --worker "$SCARLET_NATIVE_FRAMES" --ffmpeg ffmpeg
```

The last one times a worker by itself, on footage it makes. Give it `--baseline` with an older build to compare the two in turns.

For a portable Windows check, run `node packages/render/bench/native-windows-kit.mjs --out DIR` after the Windows executable and render package have been built. Copy the resulting folder to the PC. Its readme covers the local Node runtime, Scarlet media tools and launcher. The builder tests scheduling on a generated database with no media.

Use `SCARLET_NATIVE_FRAMES=off` to run the FFmpeg control. Clear that environment variable to find the packaged worker again. The Windows app ignores it. The variable only says where the worker is: the engine still draws with FFmpeg until the library’s rendering engine is Scarlet, and a direct call to `@scarlet/render` until it passes `engine: "scarlet"`. A standalone Node process requires an absolute worker path. An existing cached playback file can answer a seek in either build, so compare fresh copies of the same saved version. Interrupted renders can resume after changing renderers if the source fingerprint still matches.

## Reproducing a comparison

The commands below read the newest active project by default. Pass `--data DIR --project ID --version VERSION` to pin an edit. Use `--plan` on the frame and movie benchmarks to inspect their schedules first. Each writes a new private JSON report outside the library. Give `--out` a fresh filename. Keep those reports private because they include saved-version identifiers and may contain diagnostic paths. Temporary render files are removed after each pair.

```sh
node packages/render/native/mac/test-smart-copy.mjs
node packages/render/native/mac/test-indexed-seek.mjs
node packages/render/native/mac/test-encoder.mjs
node packages/render/native/mac/test-drawing.mjs
node packages/render/bench/native-joins.mjs
node packages/render/bench/native-coverage.mjs
node packages/render/bench/native-frames.mjs
node packages/render/bench/native-movies.mjs --frames 90 --pairs 2
node packages/render/bench/native-movies.mjs --modes delivery --frames 36 --source-quality
node packages/render/bench/native-movies.mjs --whole --concurrency 7 --automatic
node packages/render/bench/native-movies.mjs --whole --modes playback --concurrency 7 --automatic
node packages/render/bench/native-movies.mjs --sections 0,1 --native-first
```

The header check exercises synthetic compatible and rejected AVC samples without camera footage. The join check compares a streamed preview to a regular remux of the same picture and sound. It generates a numbered movie and verifies video and audio across two boundaries between rendering engines. It also renders three 4K sections in one native session, revises the middle one and restores it, checking which parts were reused and whether each file can be decoded and sought independently. Use `--sections` to inspect individual export sections with the original start time and cuts. Section numbers start at zero. Use `--native-first` to reverse the first pair.

Use the desktop’s normal worker count for `--concurrency`. With `--automatic`, the native path can apply its UHD limit. Leave that switch out to force the same worker count in both arms. The coverage report counts eligible sections. The movie report counts successfully encoded native frames and includes the cost of any FFmpeg fallback.

The movie benchmark starts each arm with an empty render cache after resolving the same whole-program loudness and probing the encoders. It times picture rendering, audio mixing, encoding and final file assembly. Decoding and scoring take place afterward. Repeated pairs reverse the order. The OS file cache is not cleared. A single pair is sensitive to order and other machine activity.

Check frame count, dimensions, pixel format and color tags, presentation and decode order, track clocks, every timestamp and the hash of decoded audio. SSIM and PSNR describe similarity to the existing render. The optional lossless check also compares each export against a lossless H.264 encode of the original FFmpeg composition. This favors FFmpeg’s exact interpolation when the two compositors differ. Neighboring-frame comparisons flag possible timing shifts for investigation. Check flagged ranges against the source clock before drawing conclusions. For playback in the native application, follow the [desktop benchmark guide](../apps/desktop/scripts/native-playback/MACOS.md).
