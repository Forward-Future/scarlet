import { PassThrough } from "node:stream";
import { LOCAL_MEDIA_INPUT, runFfmpeg } from "./exec.js";
import type { RenderOptions } from "./render.js";

// Keep one uninterrupted mix on its original sample clock. Sending successive
// fragments of this same file avoids a second seek, fade or encoder at a join.
export function playbackTracks(samples: number, skip = 0) {
  const trim = skip ? `apad,atrim=start_sample=${skip}:end_sample=${skip + samples},asetpts=PTS-STARTPTS`
    : `apad,atrim=end_sample=${samples}`;
  return ["-map", "0:v:0", "-map", "1:a:0", "-map_chapters", "-1", "-c:v", "copy", "-c:a", "flac",
    "-sample_fmt", "s16", "-compression_level", "0", "-af", trim, "-strict", "experimental",
    "-movflags", "+frag_keyframe+default_base_moof+delay_moov", "-avoid_negative_ts", "disabled"];
}

const MAX_BYTES = 16 * 1024 * 1024;

/**
 * The first muxer timestamps the AVC packets and writes the normal picture cache.
 * Its extra output carries those same packets as timed fragments. The second
 * muxer can interleave sound as they arrive. Raw AVC has no decode timestamps
 * and would make FFmpeg hold back the audio until the last frame.
 */
export class PlaybackMux {
  private readonly video = new PassThrough();
  private readonly stop = new AbortController();
  private sound?: string;
  private started = false;
  private sent = 0;
  private result?: Promise<Buffer | undefined>;

  constructor(private readonly samples: number, private readonly opts: RenderOptions, private readonly skip = 0) {}

  mixed(file: string) {
    this.sound = file;
    if (this.started) this.start();
  }

  readonly receive = (chunk: Buffer) => {
    if (this.stop.signal.aborted) return;
    this.sent += chunk.length;
    if (this.sent > MAX_BYTES) { this.cancel(); return; }
    if (!this.started) {
      this.started = true;
      if (this.sound) this.start();
    }
    this.video.write(chunk);
  };

  private start() {
    const signal = this.opts.signal ? AbortSignal.any([this.stop.signal, this.opts.signal]) : this.stop.signal;
    const chunks: Buffer[] = [];
    let size = 0;
    this.result = runFfmpeg(["-probesize", "32", "-analyzeduration", "1", "-f", "mp4", "-i", "pipe:0",
      ...LOCAL_MEDIA_INPUT, "-i", this.sound!, ...playbackTracks(this.samples, this.skip),
      "-flush_packets", "1", "-f", "mp4", "pipe:1"], {
      ffmpegPath: this.opts.ffmpegPath, signal, frames: this.video,
      onMedia: chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) { this.cancel(); return; }
        chunks.push(chunk);
        this.opts.onPlaybackChunk?.(chunk);
      },
    }).then(() => size > 0 && !signal.aborted ? Buffer.concat(chunks) : undefined,
      () => { this.cancel(); return undefined; });
  }

  cancel() { this.stop.abort(); this.video.destroy(); }
  async finish() { this.video.end(); return this.result; }
}
