/**
 * BC7 (BPTC) blocks, decoded in TypeScript.
 *
 * A TypeScript translation of `bcdec_bc7()` from `bcdec.h` (Sergii Kudlai, MIT or public domain — either may be
 * chosen): https://github.com/iOrange/bcdec. The tables it needs are in `bc7-tables.ts`, copied from the same function,
 * and `docs/format.md` records both. Nothing here is invented: a BC7 block has eight modes with their own endpoint
 * widths, p-bits, partition shapes and index bit lengths, and a wrong table decodes a wall into plausible-looking wrong
 * pixels. The tests check this decoder against `texture2ddecoder` 0.1.2, an independent decoder, block by block.
 *
 * BC7 is RGBA with eight modes. A block is 16 bytes and holds 4×4 pixels.
 */
import {
  BC7_MODE_HAS_PBITS,
  BC7_PARTITIONS_2,
  BC7_PARTITIONS_3,
  BC7_WEIGHTS_2,
  BC7_WEIGHTS_3,
  BC7_WEIGHTS_4,
} from "./bc7-tables";

/** Endpoint bits per mode, for the colour channels and for alpha. */
const RGB_BITS = [4, 6, 5, 7, 5, 7, 7, 5] as const;
const ALPHA_BITS = [0, 0, 0, 0, 6, 8, 7, 5] as const;

/** The block bitstream is little endian, bit by bit, across its sixteen bytes. */
class Bits {
  private position = 0;
  constructor(
    private readonly source: Uint8Array,
    private readonly start: number,
  ) {}

  read(count: number): number {
    let value = 0;
    for (let index = 0; index < count; index += 1) {
      const bit = this.position;
      const byte = this.source[this.start + (bit >> 3)] ?? 0;
      value |= ((byte >> (bit & 7)) & 1) << index;
      this.position += 1;
    }
    return value;
  }
}

/** The endpoint interpolation the format specifies: a weight in 64ths, rounded. */
function interpolate(a: number, b: number, weights: readonly number[], index: number): number {
  const weight = weights[index] ?? 0;
  return (a * (64 - weight) + b * weight + 32) >> 6;
}

export interface Bc7Target {
  /** RGBA8 pixels, `width * height * 4` bytes. */
  readonly rgba: Uint8Array;
  readonly width: number;
}

/**
 * Decode one 16-byte BC7 block into `target.rgba`, with its top-left pixel at (`x`, `y`).
 *
 * A block whose first bit pattern names no mode decodes to transparent black, which is what the format itself says to
 * do; the caller is told nothing, because there is nothing to tell: the block is not a texture.
 */
export function decodeBc7Block(source: Uint8Array, offset: number, target: Bc7Target, x: number, y: number): void {
  const { rgba, width } = target;
  const bits = new Bits(source, offset);
  let mode = 0;
  while (mode < 8 && bits.read(1) === 0) mode += 1;
  const put = (px: number, py: number, r: number, g: number, b: number, a: number): void => {
    const at = ((y + py) * width + (x + px)) * 4;
    rgba[at] = r;
    rgba[at + 1] = g;
    rgba[at + 2] = b;
    rgba[at + 3] = a;
  };
  if (mode >= 8) {
    for (let py = 0; py < 4; py += 1) for (let px = 0; px < 4; px += 1) put(px, py, 0, 0, 0, 0);
    return;
  }

  let partition = 0;
  let partitions = 1;
  let rotation = 0;
  let indexSelection = 0;
  if (mode === 0 || mode === 1 || mode === 2 || mode === 3 || mode === 7) {
    partitions = mode === 0 || mode === 2 ? 3 : 2;
    partition = bits.read(mode === 0 ? 4 : 6);
  }
  const endpoints = Array.from({ length: partitions * 2 }, () => [0, 0, 0, 0]);
  if (mode === 4 || mode === 5) {
    rotation = bits.read(2);
    if (mode === 4) indexSelection = bits.read(1);
  }

  for (let channel = 0; channel < 3; channel += 1) {
    for (const endpoint of endpoints) endpoint[channel] = bits.read(RGB_BITS[mode]);
  }
  if (ALPHA_BITS[mode] > 0) {
    for (const endpoint of endpoints) endpoint[3] = bits.read(ALPHA_BITS[mode]);
  }

  // Modes with p-bits carry one bit per endpoint (or two shared ones) that becomes the endpoint value's last bit.
  if (mode === 0 || mode === 1 || mode === 3 || mode === 6 || mode === 7) {
    for (const endpoint of endpoints) {
      for (let channel = 0; channel < 4; channel += 1) endpoint[channel] <<= 1;
    }
    if (mode === 1) {
      const first = bits.read(1);
      const second = bits.read(1);
      for (let channel = 0; channel < 3; channel += 1) {
        endpoints[0][channel] |= first;
        endpoints[1][channel] |= first;
        endpoints[2][channel] |= second;
        endpoints[3][channel] |= second;
      }
    } else if (BC7_MODE_HAS_PBITS & (1 << mode)) {
      for (const endpoint of endpoints) {
        const bit = bits.read(1);
        for (let channel = 0; channel < 4; channel += 1) endpoint[channel] |= bit;
      }
    }
  }

  // Spread each endpoint's value across all eight bits, so the low bits repeat the high ones.
  for (const endpoint of endpoints) {
    const colourBits = RGB_BITS[mode] + ((BC7_MODE_HAS_PBITS >> mode) & 1);
    for (let channel = 0; channel < 3; channel += 1) {
      const value = endpoint[channel] << (8 - colourBits);
      endpoint[channel] = (value | (value >> colourBits)) & 0xff;
    }
    const alphaBits = ALPHA_BITS[mode] + ((BC7_MODE_HAS_PBITS >> mode) & 1);
    const alpha = endpoint[3] << (8 - alphaBits);
    endpoint[3] = (alpha | (alpha >> alphaBits)) & 0xff;
  }
  if (!ALPHA_BITS[mode]) for (const endpoint of endpoints) endpoint[3] = 0xff;

  const colourIndexBits = mode === 0 || mode === 1 ? 3 : mode === 6 ? 4 : 2;
  const alphaIndexBits = mode === 4 ? 3 : mode === 5 ? 2 : 0;
  const colourWeights = colourIndexBits === 4 ? BC7_WEIGHTS_4 : colourIndexBits === 3 ? BC7_WEIGHTS_3 : BC7_WEIGHTS_2;
  const alphaWeights = alphaIndexBits === 3 ? BC7_WEIGHTS_3 : BC7_WEIGHTS_2;

  const table = partitions === 1 ? null : partitions === 2 ? BC7_PARTITIONS_2 : BC7_PARTITIONS_3;
  const subsetAt = (px: number, py: number): number => {
    if (!table) return px | py ? 0 : 128;
    return table[partition * 16 + py * 4 + px] ?? 0;
  };

  // Indices first for colour, then for alpha: the format stores the two runs one after the other.
  const indices: number[][] = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  for (let py = 0; py < 4; py += 1) {
    for (let px = 0; px < 4; px += 1) {
      const fixUp = subsetAt(px, py) & 0x80;
      indices[py][px] = bits.read(fixUp ? colourIndexBits - 1 : colourIndexBits);
    }
  }

  for (let py = 0; py < 4; py += 1) {
    for (let px = 0; px < 4; px += 1) {
      const subset = subsetAt(px, py) & 0x03;
      const index = indices[py][px] ?? 0;
      const low = endpoints[subset * 2] ?? endpoints[0];
      const high = endpoints[subset * 2 + 1] ?? endpoints[0];
      let r: number;
      let g: number;
      let b: number;
      let a: number;
      if (!alphaIndexBits) {
        r = interpolate(low[0], high[0], colourWeights, index);
        g = interpolate(low[1], high[1], colourWeights, index);
        b = interpolate(low[2], high[2], colourWeights, index);
        a = interpolate(low[3], high[3], colourWeights, index);
      } else {
        const alphaIndex = bits.read(px | py ? alphaIndexBits : alphaIndexBits - 1);
        if (!indexSelection) {
          r = interpolate(low[0], high[0], colourWeights, index);
          g = interpolate(low[1], high[1], colourWeights, index);
          b = interpolate(low[2], high[2], colourWeights, index);
          a = interpolate(low[3], high[3], alphaWeights, alphaIndex);
        } else {
          r = interpolate(low[0], high[0], alphaWeights, alphaIndex);
          g = interpolate(low[1], high[1], alphaWeights, alphaIndex);
          b = interpolate(low[2], high[2], alphaWeights, alphaIndex);
          a = interpolate(low[3], high[3], colourWeights, index);
        }
      }
      if (rotation === 1) [r, a] = [a, r];
      else if (rotation === 2) [g, a] = [a, g];
      else if (rotation === 3) [b, a] = [a, b];
      put(px, py, r, g, b, a);
    }
  }
}

/** Decode a whole BC7 image: every 16-byte block, row by row, into RGBA8. */
export function decodeBc7(source: Uint8Array, offset: number, width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const blocksWide = Math.ceil(width / 4);
  const blocksHigh = Math.ceil(height / 4);
  const target: Bc7Target = { rgba, width };
  for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
    for (let blockX = 0; blockX < blocksWide; blockX += 1) {
      const at = offset + (blockY * blocksWide + blockX) * 16;
      decodeBc7Block(source, at, target, blockX * 4, blockY * 4);
    }
  }
  return rgba;
}
