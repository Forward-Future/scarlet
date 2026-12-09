/**
 * Network reads may split a box anywhere. Only expose complete movie
 * fragments, so cancelling a seek never leaves half a box in SourceBuffer.
 * The returned file is still the one kept for a later visit to this section.
 */
export async function readFragments(body: ReadableStream<Uint8Array>, onPrefix: (bytes: Uint8Array<ArrayBuffer>) => void) {
  const reader = body.getReader();
  const limit = 16 * 1024 * 1024;
  let file = new Uint8Array(64 * 1024);
  let length = 0, cursor = 0, complete = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > limit) throw new Error("Preview fragment is too large.");
      if (length + value.length > file.length) {
        const next = new Uint8Array(Math.min(limit, Math.max(length + value.length, file.length * 2)));
        next.set(file);
        file = next;
      }
      file.set(value, length);
      length += value.length;
      const view = new DataView(file.buffer, 0, length);
      const previous = complete;
      while (cursor + 8 <= length) {
        // The local muxer writes bounded 32-bit boxes. Reject an unexpected
        // length and retry with an ordinary, non-streamed section.
        const size = view.getUint32(cursor);
        if (size < 8 || size > limit) throw new Error("Invalid preview fragment.");
        if (cursor + size > length) break;
        const type = view.getUint32(cursor + 4);
        cursor += size;
        if (type === 0x6d646174) complete = cursor; // mdat
      }
      if (complete > previous) onPrefix(file.subarray(0, complete));
    }
    if (!complete || cursor !== length) throw new Error("Incomplete preview fragment.");
    return file.buffer.slice(0, length);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}
