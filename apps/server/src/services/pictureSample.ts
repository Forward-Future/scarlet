const WIDTH = 192, HEIGHT = 108, PATCH = 6;

/** Find the sample with the strongest local colour change relative to both neighbours
 * two samples away. Only the current five RGB24 samples need to stay in memory. */
export function transientSample() {
  const ring = Array.from({ length: 5 }, () => new Int16Array(WIDTH * HEIGHT * 3));
  const patches = new Int32Array(WIDTH * HEIGHT / (PATCH * PATCH));
  let next = 0;
  let best: { index: number; score: number } | undefined;
  return {
    push(frame: Uint8Array) {
      const after = ring[next % ring.length]!;
      if (frame.length !== after.length) throw new Error("Expected one 192×108 RGB24 frame.");
      // Keep three times each channel's distance from the pixel mean, exact even for a brightness change.
      for (let i = 0; i < frame.length; i += 3) {
        const sum = frame[i]! + frame[i + 1]! + frame[i + 2]!;
        after[i] = 3 * frame[i]! - sum;
        after[i + 1] = 3 * frame[i + 1]! - sum;
        after[i + 2] = 3 * frame[i + 2]! - sum;
      }
      if (++next < ring.length) return;
      const before = ring[next % ring.length]!, center = ring[(next + 2) % ring.length]!;
      patches.fill(0);
      let i = 0;
      for (let y = 0; y < HEIGHT; y++) {
        const row = Math.floor(y / PATCH) * (WIDTH / PATCH);
        for (let x = 0; x < WIDTH; x++) {
          let change = 0;
          for (let c = 0; c < 3; c++, i++) {
            const value = center[i]!;
            change = Math.max(change, Math.min(Math.abs(value - before[i]!), Math.abs(value - after[i]!)));
          }
          patches[row + Math.floor(x / PATCH)]! += change;
        }
      }
      const score = Math.max(...patches) / (3 * PATCH * PATCH);
      if (score > (best?.score ?? 0)) best = { index: next - 3, score };
    },
    best: () => best,
  };
}
