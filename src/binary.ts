/**
 * Penteract Unity Scene Importer — one bounded byte reader.
 *
 * Unity containers mix two byte orders: a UnityFS header and a SerializedFile header are big-endian, and the
 * SerializedFile's metadata is in the file's own order (little in every file measured). One cursor that is told
 * which order to use, and that refuses to read past a stated end, is the only way a wrong length in a hostile
 * bundle becomes a sentence instead of an out-of-bounds read.
 *
 * Every refusal names the field and the byte it was reading, because a report that says “invalid file” cannot be
 * acted on.
 */

export class UnityFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnityFormatError";
  }
}

/** The hard caps this reader works inside. They are stated once, so a report can quote them. */
export const UNITY_READ_LIMITS = Object.freeze({
  /** One SerializedFile or one decompressed block table. */
  bytes: 512 * 1024 * 1024,
  /** Objects in one file, types in one file, nodes in one bundle. */
  entries: 4_000_000,
  /** Bytes of a type-tree string buffer. */
  treeStrings: 4 * 1024 * 1024,
  /** Depth of one type tree; Unity's own trees are far shallower. */
  treeDepth: 64,
  /** A UnityFS block uncompressed size, as measured in shipped bundles (128 KiB). */
  blockBytes: 64 * 1024 * 1024,
});

export class Cursor {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly end: number;
  position: number;
  littleEndian: boolean;

  constructor(bytes: Uint8Array, options: { littleEndian?: boolean; start?: number; end?: number } = {}) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.littleEndian = options.littleEndian ?? false;
    this.position = options.start ?? 0;
    this.end = options.end ?? bytes.length;
    if (this.position < 0 || this.end > bytes.length || this.position > this.end)
      throw new UnityFormatError(
        `This file is ${bytes.length} bytes, so a read from ${this.position} to ${this.end} cannot happen.`,
      );
  }

  get remaining(): number {
    return this.end - this.position;
  }

  private need(count: number, what: string): void {
    if (count < 0 || this.position + count > this.end)
      throw new UnityFormatError(
        `This file ends at byte ${this.end}, and reading ${what} needs ${count} byte${count === 1 ? "" : "s"} at ${this.position}.`,
      );
  }

  seek(position: number): this {
    if (position < 0 || position > this.end)
      throw new UnityFormatError(`Byte ${position} is outside this file, which ends at ${this.end}.`);
    this.position = position;
    return this;
  }

  skip(count: number): this {
    this.need(count, "a gap");
    this.position += count;
    return this;
  }

  /** Unity aligns some records to 4 or 16 bytes; the pad bytes are not part of any field. */
  align(size: number): this {
    const pad = (size - (this.position % size)) % size;
    return this.skip(pad);
  }

  u8(what = "a byte"): number {
    this.need(1, what);
    return this.view.getUint8(this.position++);
  }

  i8(what = "a signed byte"): number {
    this.need(1, what);
    return this.view.getInt8(this.position++);
  }

  u16(what = "a 16-bit number"): number {
    this.need(2, what);
    const value = this.view.getUint16(this.position, this.littleEndian);
    this.position += 2;
    return value;
  }

  i16(what = "a signed 16-bit number"): number {
    this.need(2, what);
    const value = this.view.getInt16(this.position, this.littleEndian);
    this.position += 2;
    return value;
  }

  u32(what = "a 32-bit number"): number {
    this.need(4, what);
    const value = this.view.getUint32(this.position, this.littleEndian);
    this.position += 4;
    return value;
  }

  i32(what = "a signed 32-bit number"): number {
    this.need(4, what);
    const value = this.view.getInt32(this.position, this.littleEndian);
    this.position += 4;
    return value;
  }

  /** 64-bit integers in Unity are path ids, offsets and sizes; none of them approach 2^53 in real data. */
  i64(what = "a 64-bit number"): number {
    this.need(8, what);
    const value = this.view.getBigInt64(this.position, this.littleEndian);
    this.position += 8;
    if (value > 9_007_199_254_740_991n || value < -9_007_199_254_740_991n)
      throw new UnityFormatError(`${what} is ${value}, which is too large for this build to hold exactly.`);
    return Number(value);
  }

  u64(what = "an unsigned 64-bit number"): number {
    this.need(8, what);
    const value = this.view.getBigUint64(this.position, this.littleEndian);
    this.position += 8;
    if (value > 9_007_199_254_740_991n)
      throw new UnityFormatError(`${what} is ${value}, which is too large for this build to hold exactly.`);
    return Number(value);
  }

  f32(what = "a number"): number {
    this.need(4, what);
    const value = this.view.getFloat32(this.position, this.littleEndian);
    this.position += 4;
    return value;
  }

  f64(what = "a number"): number {
    this.need(8, what);
    const value = this.view.getFloat64(this.position, this.littleEndian);
    this.position += 8;
    return value;
  }

  take(count: number, what = "a byte range"): Uint8Array {
    this.need(count, what);
    const slice = this.bytes.subarray(this.position, this.position + count);
    this.position += count;
    return slice;
  }

  /** A NUL-terminated string, as every UnityFS header and directory field is written. */
  cstring(what = "a text field", max = 4096): string {
    const limit = Math.min(this.end, this.position + max);
    let cursor = this.position;
    while (cursor < limit && this.bytes[cursor] !== 0) cursor += 1;
    if (cursor >= limit)
      throw new UnityFormatError(`The ${what} at byte ${this.position} has no end within ${max} bytes.`);
    const text = decodeText(this.bytes.subarray(this.position, cursor));
    this.position = cursor + 1;
    return text;
  }

  /** A SerializedFile string: a 32-bit length, then that many bytes. */
  string(what = "a text field"): string {
    const length = this.i32(`${what} length`);
    if (length < 0 || length > 16 * 1024 * 1024)
      throw new UnityFormatError(`The ${what} declares ${length} bytes, which is not a text length.`);
    return decodeText(this.take(length, what));
  }

  /** A SerializedFile string whose record is padded to a 4-byte boundary. */
  alignedString(what = "a text field"): string {
    const text = this.string(what);
    this.align(4);
    return text;
  }

  /** A copy of a sub-range, so an object's bytes can be read without moving this cursor. */
  slice(start: number, length: number, what = "an object"): Cursor {
    if (start < 0 || length < 0 || start + length > this.bytes.length)
      throw new UnityFormatError(
        `The ${what} at ${start} needs ${length} bytes, but this file holds ${this.bytes.length}.`,
      );
    return new Cursor(this.bytes, {
      littleEndian: this.littleEndian,
      start,
      end: start + length,
    });
  }
}

const decoder = new TextDecoder("utf-8", { fatal: false });

export function decodeText(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/** Unity strings are `char[]` in the file's own encoding; a stray high byte must not throw during a scan. */
export const encoder = new TextEncoder();

export function readU32Big(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.length) return 0;
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
}

/** True when a byte range starts with an ASCII tag. Used to recognise `.resS`-style nodes and signatures. */
export function startsWith(bytes: Uint8Array, tag: string): boolean {
  if (bytes.length < tag.length) return false;
  for (let index = 0; index < tag.length; index += 1) if (bytes[index] !== tag.charCodeAt(index)) return false;
  return true;
}
