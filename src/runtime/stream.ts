/**
 * Streaming helpers (zero-copy-ish chunk processing for Workers Streams).
 *
 * `collectStreamText` reads a body with a hard byte cap — canceling the
 * reader the moment the cap is exceeded, so a hostile chunked body cannot
 * exhaust isolate memory. `linesFromStream` yields complete lines as
 * chunks arrive (handles multi-byte UTF-8 splits and CRLF), for feeding
 * line-oriented payloads into `slice` processing without buffering the
 * whole body first.
 */

export async function collectStreamText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError("invalid maxBytes");
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new RangeError(`body exceeds ${maxBytes} bytes`);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

export async function* linesFromStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, idx);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        yield line;
        buffer = buffer.slice(idx + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.length) yield buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
