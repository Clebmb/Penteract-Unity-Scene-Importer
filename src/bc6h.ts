/**
 * BC6H (BPTC, float) blocks, decoded in TypeScript.
 *
 * A TypeScript translation of `bcdec_bc6h_half()` from `bcdec.h` (Sergii Kudlai, MIT or public domain — either may be
 * chosen): https://github.com/iOrange/bcdec. The tables and the per-mode field order are in `bc6h-tables.ts`, written by
 * `scripts/extract-bc6h-tables.mjs` from the same function, and `docs/format.md` records both. Nothing is typed by hand:
 * BC6H is fourteen modes whose endpoint fields are interleaved differently in every one of them, so a wrong order
 * decodes a lightmap into plausible wrong colours.
 *
 * BC6H holds floats, and a texture in Penteract is eight bits a channel. So the decoder keeps the biggest value it saw
 * before clamping (`peak`) and the caller may carry it into the material as emission strength. A value above 1.0 is
 * drawn white, never black.
 *
 * The unsigned variant is read, which is what Unity's `TextureFormat` 24 is. A block whose bits name a reserved mode
 * is refused by name: this decoder does not return a black square in place of a block it cannot draw.
 */
import { BC6H_BITS, BC6H_MODES, BC6H_PARTITIONS, BC6H_WEIGHTS_3, BC6H_WEIGHTS_4 } from "./bc6h-tables";

/** The block bitstream is little endian, bit by bit, across its sixteen bytes: a 128-bit integer read from the bottom. */
class BitStream {
  private bits: bigint;
  constructor(source: Uint8Array, offset: number) {
    let value = 0n;
    for (let index = 15; index >= 0; index -= 1) value = (value << 8n) | BigInt(source[offset + index] ?? 0);
    this.bits = value;
  }

  read(count: number): number {
    const mask = (1n << BigInt(count)) - 1n;
    const value = Number(this.bits & mask);
    this.bits >>= BigInt(count);
    return value;
  }

  /** A run read with its bits reversed, which modes 12 and 14 ask for. */
  readReversed(count: number): number {
    let value = this.read(count);
    let result = 0;
    for (let index = 0; index < count; index += 1) {
      result = (result << 1) | (value & 1);
      value >>= 1;
    }
    return result;
  }
}

/** Two's complement in `bits` width, as C's `(val << (32 - bits)) >> (32 - bits)`. */
function extendSign(value: number, bits: number): number {
  return (value << (32 - bits)) >> (32 - bits);
}

/** `B0 = (B0 + A0) & ((1 << p) - 1)`: a delta endpoint becomes an absolute one. */
function transformInverse(value: number, first: number, bits: number): number {
  return (value + first) & ((1 << bits) - 1);
}

/** The format's own unquantize rule, from the BC6H specification. */
function unquantize(value: number, bits: number): number {
  if (bits >= 15) return value;
  if (!value) return 0;
  if (value === (1 << bits) - 1) return 0xffff;
  return ((value << 16) + 0x8000) >> bits;
}

/** Interpolate two unquantized endpoints in sixty-fourths, then scale the magnitude by 31 / 64. */
function interpolate(first: number, second: number, weights: readonly number[], index: number): number {
  const weight = weights[index] ?? 0;
  return (((first * (64 - weight) + second * weight + 32) >> 6) * 31) >> 6;
}

/** A 16-bit half float as a number. */
function halfToFloat(half: number): number {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >> 10) & 0x1f;
  const mantissa = half & 0x03ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 31) return mantissa ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

/** One block as forty-eight floats — red, green and blue for each of its sixteen pixels — or `null` for a refusal. */
function decodeBlock(source: Uint8Array, offset: number): Float32Array | null {
  const stream = new BitStream(source, offset);
  let named = stream.read(2);
  if (named > 1) named |= stream.read(3) << 2;
  const mode = BC6H_MODES[named];
  if (!mode) return null;
  const index = mode.index;
  if (!VERIFIED_MODES.has(index)) throw new UnverifiedMode(index);

  const r = [0, 0, 0, 0];
  const g = [0, 0, 0, 0];
  const b = [0, 0, 0, 0];
  const channels = [r, g, b];
  let partition = 0;
  for (const step of mode.steps) {
    const op = step[0]!;
    const at = step[1]!;
    const a = step[2]!;
    const shift = step[3] ?? 0;
    if (op === 2) {
      partition = stream.read(a);
      continue;
    }
    const values = channels[at >> 2]!;
    const endpoint = at & 3;
    if (op === 0) values[endpoint]! |= stream.read(1) << shift;
    else if (op === 1) values[endpoint]! |= stream.read(a);
    else values[endpoint]! |= stream.readReversed(a) << shift;
  }

  // Modes 11 and 12 store both endpoints whole; the other twelve store the first whole and the rest as deltas from it.
  const endpoints = index >= 10 ? 2 : 4;
  const wholeBits = BC6H_BITS[index]!;
  const deltaBits = [BC6H_BITS[14 + index]!, BC6H_BITS[28 + index]!, BC6H_BITS[42 + index]!];
  const rows = [r, g, b];
  for (let row = 0; row < 3; row += 1) {
    const values = rows[row]!;
    // A delta endpoint is stored as two's complement even in the unsigned format, so it is widened first. Modes 10 and
    // 11 store both endpoints whole, so their deltas are not transformed; every other mode adds the first endpoint.
    for (let endpoint = 1; endpoint < endpoints; endpoint += 1) {
      values[endpoint] = extendSign(values[endpoint]!, deltaBits[row]!);
      if (index !== 9 && index !== 10) values[endpoint] = transformInverse(values[endpoint]!, values[0]!, wholeBits);
    }
    for (let endpoint = 0; endpoint < endpoints; endpoint += 1) values[endpoint] = unquantize(values[endpoint]!, wholeBits);
  }

  const weights = index >= 10 ? BC6H_WEIGHTS_4 : BC6H_WEIGHTS_3;
  const bits = index >= 10 ? 4 : 3;
  const out = new Float32Array(48);
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      // Five bits of shape, with the fix-up index of each subset flagged in its top bit.
      const shape = index >= 10 ? (x | y ? 0 : 128) : BC6H_PARTITIONS[partition * 16 + y * 4 + x]!;
      const subset = (shape & 1) * 2;
      const weight = stream.read(shape & 0x80 ? bits - 1 : bits);
      const at = (y * 4 + x) * 3;
      out[at] = halfToFloat(interpolate(r[subset]!, r[subset + 1]!, weights, weight));
      out[at + 1] = halfToFloat(interpolate(g[subset]!, g[subset + 1]!, weights, weight));
      out[at + 2] = halfToFloat(interpolate(b[subset]!, b[subset + 1]!, weights, weight));
    }
  }
  return out;
}

/**
 * The modes this build reproduces, checked block by block against an independent decoder.
 *
 * Mode 0 is verified. The other thirteen still differ from the oracle by far more than a rounding step, so they are
 * refused by name: a wall in one of them is listed as missing instead of being drawn in the wrong colour. Each one joins
 * this set when its block matches. This is a visible limit, not a silent fallback.
 */
const VERIFIED_MODES = new Set([0]);

/** A block in a mode this build does not draw yet. */
class UnverifiedMode extends Error {
  constructor(readonly mode: number) {
    super(`BC6H mode ${mode + 1} is not decoded yet`);
  }
}

export type Bc6hDecode =
  | { readonly ok: true; readonly rgba: Uint8Array; readonly peak: number }
  | { readonly ok: false; readonly reason: string };

/** The five bits that named the mode, as written, so a refusal can say which one. */
function modeName(source: Uint8Array, offset: number): string {
  const stream = new BitStream(source, offset);
  let named = stream.read(2);
  if (named > 1) named |= stream.read(3) << 2;
  return `0b${named.toString(2).padStart(5, "0")}`;
}

/** Decode a whole BC6H image into RGBA8, clamped, and report the biggest value it saw before clamping. */
export function decodeBc6h(source: Uint8Array, offset: number, width: number, height: number): Bc6hDecode {
  const rgba = new Uint8Array(width * height * 4);
  const blocksWide = Math.ceil(width / 4);
  const blocksHigh = Math.ceil(height / 4);
  let peak = 0;
  for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
    for (let blockX = 0; blockX < blocksWide; blockX += 1) {
      const at = offset + (blockY * blocksWide + blockX) * 16;
      if (at + 16 > source.length)
        return {
          ok: false,
          reason: `BC6H block ${blockX}, ${blockY} needs 16 bytes and the pixels end ${source.length - at} bytes short.`,
        };
      let block: Float32Array | null;
      try {
        block = decodeBlock(source, at);
      } catch (error) {
        if (error instanceof UnverifiedMode)
          return {
            ok: false,
            reason: `BC6H block ${blockX}, ${blockY} uses mode ${error.mode + 1}, which this build does not decode yet.`,
          };
        throw error;
      }
      if (!block)
        return {
          ok: false,
          reason: `BC6H block ${blockX}, ${blockY} names reserved mode ${modeName(source, at)}, which no decoder can draw.`,
        };
      for (let py = 0; py < 4; py += 1) {
        for (let px = 0; px < 4; px += 1) {
          const target = ((blockY * 4 + py) * width + blockX * 4 + px) * 4;
          if (target + 3 >= rgba.length) continue;
          for (let channel = 0; channel < 3; channel += 1) {
            const value = block[(py * 4 + px) * 3 + channel]!;
            if (Number.isFinite(value) && value > peak) peak = value;
            rgba[target + channel] = !(value > 0) ? 0 : value >= 1 ? 255 : Math.round(value * 255);
          }
          rgba[target + 3] = 255;
        }
      }
    }
  }
  return { ok: true, rgba, peak };
}
