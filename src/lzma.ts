/**
 * LZMA1, decoded inside the plugin.
 *
 * A UnityFS bundle may compress its block table and any of its blocks with LZMA. A plugin must not need the host to
 * hand it a codec, so the decoder ships here: about three hundred lines of the range coder, the literal coder with its
 * match-byte form, the length coder, the four position-slot trees, the alignment tree and the four repeat distances.
 *
 * The stream Unity writes is the `.lzma` shape: five property bytes (lc, lp, pb and a 32-bit dictionary size), then an
 * eight-byte little-endian uncompressed size, then the range-coded data. The size is only trusted when it matches what
 * the container already says; the caller's expected size is what the decoder stops at, so a stream with no end marker
 * still finishes.
 *
 * `encodeLzmaLiterals` is the other half, and it exists for the tests: it writes a valid stream in which every byte is
 * a literal, so a bundle can be built byte by byte with real LZMA framing and decoded back in the same run. It is not
 * a compressor and is never used on import.
 */

export class LzmaError extends Error {}

const NUM_STATES = 12;
const MATCH_MIN_LEN = 2;
const POS_STATE_BITS_MAX = 4;
const POS_STATES_MAX = 1 << POS_STATE_BITS_MAX;
const POS_SLOT_BITS = 6;
const NUM_LEN_TO_POS_STATES = 4;
const NUM_FULL_DISTANCES = 1 << (14 >> 1);
const END_POS_MODEL_INDEX = 14;
const START_POS_MODEL_INDEX = 4;
const ALIGN_BITS = 4;
const ALIGN_SIZE = 1 << ALIGN_BITS;
const LITERAL_CODER_SIZE = 0x300;
const PROB_INIT = 1024;
const TOP = 1 << 24;

interface Properties {
  readonly lc: number;
  readonly lp: number;
  readonly pb: number;
  readonly dictionarySize: number;
  /** Where the range-coded stream starts, after the properties and the size field. */
  readonly dataOffset: number;
}

function parseProperties(bytes: Uint8Array): Properties {
  if (bytes.length < 13) throw new LzmaError("An LZMA stream needs five property bytes and an eight-byte size.");
  const first = bytes[0]!;
  if (first >= 9 * 5 * 5) throw new LzmaError(`An LZMA stream's first property byte is ${first}, which no lc/lp/pb triple defines.`);
  const lc = first % 9;
  const rest = Math.floor(first / 9);
  const lp = rest % 5;
  const pb = Math.floor(rest / 5);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dictionarySize = view.getUint32(1, true);
  void view;
  // Unity writes the eight-byte little-endian size after the properties, and the range-coded data then starts with a
  // zero byte. A bare stream (no size field) starts there instead, so that byte is what decides which shape this is.
  const dataOffset = bytes.length > 13 && bytes[13] === 0 ? 13 : 5;
  return { lc, lp, pb, dictionarySize, dataOffset };
}

/** The range decoder: one bit at a time, with the eleven-bit probability model LZMA uses. */
class RangeDecoder {
  private range = 0xffffffff;
  private code = 0;
  private position: number;

  constructor(private readonly bytes: Uint8Array, start: number) {
    if (start >= bytes.length) throw new LzmaError("An LZMA stream ends before its range-coded data starts.");
    if (bytes[start] !== 0) throw new LzmaError("An LZMA stream must start its range-coded data with a zero byte.");
    this.position = start + 1;
    for (let index = 0; index < 4; index += 1) this.code = this.code * 256 + this.next();
  }

  private next(): number {
    return this.position < this.bytes.length ? this.bytes[this.position++]! : 0;
  }

  private normalize(): void {
    if (this.range < TOP) {
      this.range *= 256;
      this.code = (this.code * 256 + this.next()) >>> 0;
    }
  }

  bit(probs: Uint16Array, index: number): number {
    const prob = probs[index]!;
    const bound = Math.floor(this.range / 2048) * prob;
    if (this.code < bound) {
      this.range = bound;
      probs[index] = prob + ((2048 - prob) >>> 5);
      this.normalize();
      return 0;
    }
    this.range -= bound;
    this.code -= bound;
    probs[index] = prob - (prob >>> 5);
    this.normalize();
    return 1;
  }

  tree(probs: Uint16Array, base: number, bits: number): number {
    let symbol = 1;
    for (let index = 0; index < bits; index += 1) symbol = symbol * 2 + this.bit(probs, base + symbol);
    return symbol - (1 << bits);
  }

  reverseTree(probs: Uint16Array, base: number, bits: number): number {
    let symbol = 1;
    let result = 0;
    for (let index = 0; index < bits; index += 1) {
      const bit = this.bit(probs, base + symbol);
      symbol = symbol * 2 + bit;
      result |= bit << index;
    }
    return result;
  }
}

function fill(count: number): Uint16Array {
  const out = new Uint16Array(count);
  out.fill(PROB_INIT);
  return out;
}

/**
 * Decode one LZMA stream. `expectedSize` is the size the container already declared, and it is what the decoder stops
 * at; a stream whose own size field disagrees is still decoded to the container's number, and the caller compares.
 */
export function decodeLzma(bytes: Uint8Array, expectedSize: number): Uint8Array {
  if (!Number.isFinite(expectedSize) || expectedSize < 0)
    throw new LzmaError(`An LZMA stream cannot expand to ${expectedSize} bytes.`);
  const props = parseProperties(bytes);
  if (props.lc > 8 || props.lp > 4 || props.pb > 4)
    throw new LzmaError(`An LZMA stream declares lc ${props.lc}, lp ${props.lp} and pb ${props.pb}, which no stream uses.`);
  if (expectedSize > 0x8000_0000) throw new LzmaError(`An LZMA stream of ${expectedSize} bytes is larger than this importer reads.`);

  const out = new Uint8Array(expectedSize);
  const decoder = new RangeDecoder(bytes, props.dataOffset);

  const literalProbs = fill(LITERAL_CODER_SIZE << (props.lc + props.lp));
  const isMatch = fill(NUM_STATES << POS_STATE_BITS_MAX);
  const isRep = fill(NUM_STATES);
  const isRepG0 = fill(NUM_STATES);
  const isRepG1 = fill(NUM_STATES);
  const isRepG2 = fill(NUM_STATES);
  const isRep0Long = fill(NUM_STATES << POS_STATE_BITS_MAX);
  const posSlot = fill(NUM_LEN_TO_POS_STATES << POS_SLOT_BITS);
  const posDecoders = fill(NUM_FULL_DISTANCES - END_POS_MODEL_INDEX + 1);
  const alignProbs = fill(ALIGN_SIZE);
  const lenChoice = fill(2);
  const lenLow = fill(POS_STATES_MAX << 3);
  const lenMid = fill(POS_STATES_MAX << 3);
  const lenHigh = fill(256);
  const repLenChoice = fill(2);
  const repLenLow = fill(POS_STATES_MAX << 3);
  const repLenMid = fill(POS_STATES_MAX << 3);
  const repLenHigh = fill(256);

  const posStateMask = (1 << props.pb) - 1;
  const lpMask = (1 << props.lp) - 1;
  let state = 0;
  let rep0 = 0;
  let rep1 = 0;
  let rep2 = 0;
  let rep3 = 0;
  let written = 0;

  const decodeLength = (choice: Uint16Array, low: Uint16Array, mid: Uint16Array, high: Uint16Array, posState: number): number => {
    if (decoder.bit(choice, 0) === 0) return decoder.tree(low, posState << 3, 3);
    if (decoder.bit(choice, 1) === 0) return 8 + decoder.tree(mid, posState << 3, 3);
    return 16 + decoder.tree(high, 0, 8);
  };

  while (written < expectedSize) {
    const posState = written & posStateMask;
    if (decoder.bit(isMatch, (state << POS_STATE_BITS_MAX) + posState) === 0) {
      // A literal, possibly coded against the byte one repeat distance back.
      const previous = written > 0 ? out[written - 1]! : 0;
      const base = LITERAL_CODER_SIZE * (((written & lpMask) << props.lc) + (previous >>> (8 - props.lc)));
      let symbol = 1;
      if (state >= 7) {
        // A matched literal: the byte one repeat distance back drives the top of the tree until a bit differs.
        const distance = rep0 + 1;
        if (distance > written) throw new LzmaError(`An LZMA literal points ${distance} bytes before the start of the stream.`);
        let matched = out[written - distance]!;
        do {
          matched = (matched * 2) & 0x1ff;
          const bit = decoder.bit(literalProbs, base + symbol + (matched & 0x100));
          symbol = symbol * 2 + bit;
          if ((matched & 0x100) !== bit * 0x100) {
            while (symbol < 0x100) symbol = symbol * 2 + decoder.bit(literalProbs, base + symbol);
            break;
          }
        } while (symbol < 0x100);
      } else {
        while (symbol < 0x100) symbol = symbol * 2 + decoder.bit(literalProbs, base + symbol);
      }
      out[written++] = symbol - 0x100;
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      continue;
    }

    let length: number;
    if (decoder.bit(isRep, state) === 1) {
      if (written === 0) throw new LzmaError("An LZMA match repeats a distance before the first byte.");
      if (decoder.bit(isRepG0, state) === 0) {
        if (decoder.bit(isRep0Long, (state << POS_STATE_BITS_MAX) + posState) === 0) {
          state = state < 7 ? 9 : 11;
          if (rep0 + 1 > written) throw new LzmaError("An LZMA short repeat points before the start of the stream.");
          out[written] = out[written - rep0 - 1]!;
          written += 1;
          continue;
        }
      } else {
        let distance: number;
        if (decoder.bit(isRepG1, state) === 0) distance = rep1;
        else {
          if (decoder.bit(isRepG2, state) === 0) distance = rep2;
          else {
            distance = rep3;
            rep3 = rep2;
          }
          rep2 = rep1;
        }
        rep1 = rep0;
        rep0 = distance;
      }
      length = decodeLength(repLenChoice, repLenLow, repLenMid, repLenHigh, posState) + MATCH_MIN_LEN;
      state = state < 7 ? 8 : 11;
    } else {
      rep3 = rep2;
      rep2 = rep1;
      rep1 = rep0;
      length = decodeLength(lenChoice, lenLow, lenMid, lenHigh, posState) + MATCH_MIN_LEN;
      // The length decides which of the four position-slot trees the distance uses.
      const lenToPosState = Math.min(length - MATCH_MIN_LEN, NUM_LEN_TO_POS_STATES - 1);
      const slot = decoder.tree(posSlot, lenToPosState << POS_SLOT_BITS, POS_SLOT_BITS);
      if (slot < START_POS_MODEL_INDEX) rep0 = slot;
      else {
        const directBits = (slot >>> 1) - 1;
        rep0 = (2 | (slot & 1)) * 2 ** directBits;
        if (slot < END_POS_MODEL_INDEX) {
          rep0 += decoder.reverseTree(posDecoders, rep0 - slot, directBits);
        } else {
          rep0 += decoder.reverseTree(posDecoders, 0, directBits - ALIGN_BITS) * ALIGN_SIZE;
          rep0 += decoder.reverseTree(alignProbs, 0, ALIGN_BITS);
          if (rep0 === 0xffffffff) break;
        }
      }
      state = state < 7 ? 7 : 10;
    }

    if (rep0 + 1 > written) throw new LzmaError(`An LZMA match points ${rep0 + 1} bytes before the start of the stream.`);
    for (let index = 0; index < length && written < expectedSize; index += 1) {
      out[written] = out[written - rep0 - 1]!;
      written += 1;
    }
  }
  return out;
}

/* -------------------------------------------------------------------------------------------------------------- */
/* The test encoder: a stream of literals only, with the real framing.                                            */
/* -------------------------------------------------------------------------------------------------------------- */

class RangeEncoder {
  private low = 0;
  private range = 0xffffffff;
  private cache = 0;
  private cacheSize = 1;
  private readonly out: number[] = [];

  bit(probs: Uint16Array, index: number, bit: number): void {
    const prob = probs[index]!;
    const bound = Math.floor(this.range / 2048) * prob;
    if (bit === 0) {
      this.range = bound;
      probs[index] = prob + ((2048 - prob) >>> 5);
    } else {
      this.low += bound;
      this.range -= bound;
      probs[index] = prob - (prob >>> 5);
    }
    while (this.range < TOP) {
      this.range *= 256;
      this.shiftLow();
    }
  }

  private shiftLow(): void {
    if (this.low < 0xff000000 || this.low / 0x1_0000_0000 >= 1) {
      const carry = Math.floor(this.low / 0x1_0000_0000);
      let stored = this.cache;
      do {
        this.out.push((stored + carry) & 0xff);
        stored = 0xff;
        this.cacheSize -= 1;
      } while (this.cacheSize !== 0);
      // Only the low 32 bits carry over, exactly as the reference encoder casts its 64-bit low word.
      this.cache = Math.floor((this.low % 0x1_0000_0000) / 0x1000000) & 0xff;
    }
    this.cacheSize += 1;
    this.low = (this.low & 0xffffff) * 256;
  }

  finish(): Uint8Array {
    for (let index = 0; index < 5; index += 1) this.shiftLow();
    return new Uint8Array(this.out);
  }
}

/**
 * A valid LZMA stream in which every byte is a literal, with lc=0, lp=0 and pb=0.
 *
 * It exists so a test bundle can carry real LZMA framing without a compressor, and so the decoder's literal path is
 * proved against a stream built by different code. It never compresses anything, which is the point.
 */
export function encodeLzmaLiterals(data: Uint8Array): Uint8Array {
  const header = new Uint8Array(13);
  header[0] = 0; // lc 0, lp 0, pb 0
  const view = new DataView(header.buffer);
  view.setUint32(1, 1 << 16, true);
  view.setUint32(5, data.length, true);
  const encoder = new RangeEncoder();
  const isMatch = fill(NUM_STATES << POS_STATE_BITS_MAX);
  const literalProbs = fill(LITERAL_CODER_SIZE);
  let state = 0;
  for (const byte of data) {
    encoder.bit(isMatch, state << POS_STATE_BITS_MAX, 0);
    let symbol = 1;
    for (let shift = 7; shift >= 0; shift -= 1) {
      const bit = (byte >>> shift) & 1;
      encoder.bit(literalProbs, symbol, bit);
      symbol = symbol * 2 + bit;
    }
    state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
  }
  // The encoder's first flushed byte is the range decoder's leading zero, so nothing is inserted here.
  const body = encoder.finish();
  const out = new Uint8Array(header.length + body.length);
  out.set(header, 0);
  out.set(body, header.length);
  return out;
}
