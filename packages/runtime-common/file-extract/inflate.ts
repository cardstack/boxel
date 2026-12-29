// Inflates bytes, giving up once the output passes `maxBytes`: compressed data
// can expand a thousandfold, so the size of a file says nothing about how much
// memory reading it takes. Undefined when the bytes won't inflate, or where
// there is no decompressor.
export async function inflate(
  bytes: Uint8Array,
  format: 'deflate' | 'deflate-raw',
  maxBytes: number,
): Promise<Uint8Array | 'too-large' | undefined> {
  if (typeof DecompressionStream === 'undefined') {
    return undefined;
  }
  let chunks: Uint8Array[] = [];
  let size = 0;
  try {
    let reader = new Blob([bytes as BlobPart])
      .stream()
      .pipeThrough(new DecompressionStream(format))
      .getReader();
    for (;;) {
      let { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value!.byteLength;
      if (size > maxBytes) {
        reader.cancel().catch(() => undefined);
        return 'too-large';
      }
      chunks.push(value!);
    }
  } catch {
    return undefined;
  }
  let inflated = new Uint8Array(size);
  let at = 0;
  for (let chunk of chunks) {
    inflated.set(chunk, at);
    at += chunk.byteLength;
  }
  return inflated;
}
