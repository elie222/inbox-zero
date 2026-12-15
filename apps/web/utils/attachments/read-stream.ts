export class AttachmentTooLargeError extends Error {}

export async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new AttachmentTooLargeError(
        `Attachment is too large (max ${maxBytes} bytes).`,
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
