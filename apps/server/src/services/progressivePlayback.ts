import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

// A live reader must never slow a shared render. Once its bounded queue fills,
// stop accepting chunks and finish from the verified, immutable published file.
export class ProgressivePlayback {
  private readonly stop = new AbortController();
  readonly signal: AbortSignal;
  private readonly hash = createHash("sha256");
  private sent = 0;
  private paused = false;
  private start!: () => void;
  readonly started = new Promise<void>(resolve => { this.start = resolve; });
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private resume?: () => void;
  private readonly stream = new ReadableStream<Uint8Array>({
    start: controller => { this.controller = controller; },
    pull: () => { this.resume?.(); },
    cancel: () => this.stop.abort(),
  }, new ByteLengthQueuingStrategy({ highWaterMark: 1024 * 1024 }));

  constructor(request: Request, shutdown: AbortSignal) {
    this.signal = AbortSignal.any([request.signal, shutdown, this.stop.signal]);
  }

  readonly accept = (chunk: Buffer) => {
    if (this.paused || this.signal.aborted || !chunk.length) return;
    const room = this.controller.desiredSize ?? 0;
    if (chunk.length > room) this.paused = true;
    if (room <= 0) return;
    // Encoders may reuse their output buffer after the callback returns.
    const data = Uint8Array.from(chunk.subarray(0, room));
    this.hash.update(data);
    this.controller.enqueue(data);
    if (!this.sent) this.start();
    this.sent += data.length;
  };

  response(): Response {
    return new Response(this.stream, { headers: {
      "Content-Type": "video/mp4", "Cache-Control": "private, no-store", "X-Scarlet-Progressive": "1",
    } });
  }

  async finish(published: Promise<string | undefined>) {
    const resume = () => this.resume?.();
    this.signal.addEventListener("abort", resume, { once: true });
    try {
      const file = await published;
      this.paused = true;
      this.signal.throwIfAborted();
      if (!file) throw new Error("Playback cancelled");
      const prefix = createHash("sha256");
      let left = this.sent;
      for await (const chunk of createReadStream(file, { signal: this.signal })) {
        const skip = Math.min(left, chunk.length);
        if (skip) {
          prefix.update(chunk.subarray(0, skip));
          left -= skip;
          if (!left && !prefix.digest().equals(this.hash.digest())) throw new Error("Playback changed during rendering");
        }
        if (skip === chunk.length) continue;
        if ((this.controller.desiredSize ?? 0) <= 0) {
          this.signal.throwIfAborted();
          await new Promise<void>(resolve => { this.resume = resolve; });
          this.resume = undefined;
        }
        this.signal.throwIfAborted();
        this.controller.enqueue(chunk.subarray(skip));
      }
      if (left) throw new Error("Incomplete playback file");
      this.controller.close();
    } catch (error) {
      // HTTP 200 may already be on the wire. A broken stream tells the
      // player to discard this prefix and retry from the beginning.
      this.controller.error(error);
    } finally {
      this.signal.removeEventListener("abort", resume);
    }
  }
}
