/**
 * Penteract Unity Scene Importer — LZ4 block decompression.
 *
 * A UnityFS block is one LZ4 *block* (no frame header): a sequence of tokens, each a literal run followed by a match.
 * Unity's LZ4HC writes the same block format with a slower match finder, so one decoder serves both `0x2` and `0x3`
 * (measured: `0x243` is LZ4HC in every bundle the format notes survey).
 *
 * A block that claims more output than the block table allows is refused before any allocation, so a hostile size
 * cannot be used to ask for gigabytes.
 */
import { UNITY_READ_LIMITS, UnityFormatError } from "./binary";

export const LZ4_BLOCK_MAGIC = 0x184d2204;

/**
 * Decode one LZ4 block to exactly `expectedSize` bytes.
 *
 * The last match is allowed to end a few bytes short of the declared size in some encoders, so a short result is
 * refused rather than zero-padded: a padded block would put bytes in the wrong place in every object after it.
 */
export function decompressLz4Block(block: Uint8Array, expectedSize: number): Uint8Array {
  if (expectedSize < 0 || expectedSize > UNITY_READ_LIMITS.blockBytes)
    throw new UnityFormatError(
      `An LZ4 block declares ${expectedSize} bytes; this build reads up to ${UNITY_READ_LIMITS.blockBytes}.`,
    );
  // Unity may prefix the block with the LZ4 frame magic on some platforms; the payload then starts after the frame
  // header, which this reader does not need because shipped bundles never use it. Detect it to give a clear error.
  if (block.length >= 4 && block[0] === 0x04 && block[1] === 0x22 && block[2] === 0x4d && block[3] === 0x18)
    throw new UnityFormatError(
      "This block starts with an LZ4 frame header, but a UnityFS block is a bare LZ4 block. The bundle may be corrupt.",
    );
  const out = new Uint8Array(expectedSize);
  let input = 0;
  let output = 0;
  while (input < block.length) {
    const token = block[input++];
    let literals = token >>> 4;
    if (literals === 15) {
      let extra = 0;
      do {
        if (input >= block.length) throw new UnityFormatError("An LZ4 literal length runs past the block.");
        extra = block[input++];
        literals += extra;
      } while (extra === 255);
    }
    if (literals > 0) {
      if (input + literals > block.length) throw new UnityFormatError("An LZ4 literal run runs past the block.");
      if (output + literals > expectedSize)
        throw new UnityFormatError(
          `An LZ4 block writes ${output + literals} bytes where its header says ${expectedSize}.`,
        );
      out.set(block.subarray(input, input + literals), output);
      input += literals;
      output += literals;
    }
    // The last sequence has literals only; there is no match after it.
    if (input >= block.length) break;
    if (input + 2 > block.length) throw new UnityFormatError("An LZ4 match offset runs past the block.");
    const offset = block[input] | (block[input + 1] << 8);
    input += 2;
    if (offset === 0 || offset > output)
      throw new UnityFormatError(`An LZ4 match points ${offset} bytes back, outside the ${output} bytes written.`);
    let length = token & 0x0f;
    if (length === 15) {
      let extra = 0;
      do {
        if (input >= block.length) throw new UnityFormatError("An LZ4 match length runs past the block.");
        extra = block[input++];
        length += extra;
      } while (extra === 255);
    }
    length += 4;
    if (output + length > expectedSize)
      throw new UnityFormatError(`An LZ4 block writes ${output + length} bytes where its header says ${expectedSize}.`);
    // Overlapping copies are legal and are what makes LZ4 work on runs; copy one byte at a time.
    let from = output - offset;
    for (let index = 0; index < length; index += 1) out[output + index] = out[from + index];
    output += length;
  }
  if (output !== expectedSize)
    throw new UnityFormatError(`An LZ4 block decoded to ${output} bytes; its header says ${expectedSize}.`);
  return out;
}

/**
 * Decode a block table that a bundle stores as one LZ4 block whose first four bytes are an LZ4 *stream* header.
 *
 * Some tools write the block table as a whole LZ4 frame (magic, flags, block sizes). Unity itself writes a bare
 * block, which `decompressLz4Block` reads. Both are accepted, because getting a table out is more useful than
 * refusing a bundle that a different packer wrote.
 */
export function decompressLz4Stream(bytes: Uint8Array, expectedSize: number): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 4 && view.getUint32(0, true) !== LZ4_BLOCK_MAGIC) {
    // A bare block: Unity's own form.
    return decompressLz4Block(bytes, expectedSize);
  }
  if (bytes.length < 7) throw new UnityFormatError("This LZ4 frame is shorter than its own header.");
  const flags = bytes[4];
  let position = 6;
  if (flags & 0x08) position += 8; // content size
  if (flags & 0x01) position += 4; // dictionary id
  position += 1; // header checksum
  const parts: Uint8Array[] = [];
  let total = 0;
  while (position + 4 <= bytes.length) {
    const size = view.getUint32(position, true);
    position += 4;
    if (size === 0) break;
    const uncompressed = (size & 0x8000_0000) !== 0;
    const length = size & 0x7fff_ffff;
    if (position + length > bytes.length) throw new UnityFormatError("An LZ4 frame block runs past the frame.");
    const chunk = bytes.subarray(position, position + length);
    position += length;
    const part = uncompressed ? chunk : decompressLz4Block(chunk, Math.min(4 * 1024 * 1024, expectedSize - total));
    parts.push(part.slice());
    total += part.length;
    if (total > expectedSize)
      throw new UnityFormatError(`An LZ4 frame decodes to more than its header's ${expectedSize} bytes.`);
  }
  const out = new Uint8Array(expectedSize);
  let offset = 0;
  for (const part of parts) {
    if (offset + part.length > expectedSize) break;
    out.set(part, offset);
    offset += part.length;
  }
  if (offset !== expectedSize)
    throw new UnityFormatError(`An LZ4 frame decoded to ${offset} bytes; its header says ${expectedSize}.`);
  return out;
}
