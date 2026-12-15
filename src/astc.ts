// ASTC LDR block decoder for every block size Unity writes: 4×4, 5×5, 6×6, 8×8, 10×10 and 12×12.
//
// Ported from richgel999/astc_dec (`astc_decomp.cpp`), which is itself derived
// from Google's deqp `tcuAstcUtil.cpp`.
//
//   Copyright 2018 Rich Geldreich. All rights reserved.
//   Copyright 2015 ARM Limited (deqp tcuAstcUtil.cpp).
//
//   Licensed under the Apache License, Version 2.0 (the "License"); you may not
//   use this file except in compliance with the License. You may obtain a copy
//   of the License at
//
//       http://www.apache.org/licenses/LICENSE-2.0
//
//   Unless required by applicable law or agreed to in writing, software
//   distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
//   WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
//   License for the specific language governing permissions and limitations
//   under the License.
//
// The trit and quint tables live in `astc-tables.ts` and are written out by
// `scripts/extract-astc-tables.mjs` from the source above.
//
// Scope of this stage: colour endpoint modes that are LDR (0, 1, 4, 5, 6, 8, 9,
// 10, 12, 13). HDR endpoint modes (2, 3, 7, 11, 14, 15), the HDR flag on a
// void-extent block and malformed blocks return a named refusal, never a colour.

import { QUINTS, TRITS } from "./astc-tables";

const ISE_TRIT = 0;
const ISE_QUINT = 1;
const ISE_PLAIN = 2;

interface IseParams {
  readonly mode: number;
  readonly numBits: number;
}

interface IseResult {
  m: number;
  tq: number;
  v: number;
}

type U32x4 = number[];

function vec4(a: number, b: number, c: number, d: number): U32x4 {
  return [a, b, c, d];
}

interface BlockMode {
  isError: boolean;
  isVoidExtent: boolean;
  isDualPlane: boolean;
  weightGridWidth: number;
  weightGridHeight: number;
  weightISEParams: IseParams;
}

export type AstcBlockResult =
  | { readonly ok: true; readonly rgba: Uint8Array }
  | { readonly ok: false; readonly reason: string };

export type AstcDecodeResult =
  | { readonly ok: true; readonly rgba: Uint8Array }
  | { readonly ok: false; readonly reason: string };

function getBit(src: number, ndx: number): number {
  return (src >>> ndx) & 1;
}

function getBits(src: number, low: number, high: number): number {
  const numBits = high - low + 1;
  if (numBits <= 0) return 0;
  if (numBits >= 32) return (src >>> low) >>> 0;
  return (src >>> low) & ((1 << numBits) - 1);
}

function reverseBits(src: number, numBits: number): number {
  let result = 0;
  for (let i = 0; i < numBits; i += 1) result |= ((src >>> i) & 1) << (numBits - 1 - i);
  return result >>> 0;
}

function bitReplicationScale(src: number, numSrcBits: number, numDstBits: number): number {
  let dst = 0;
  for (let shift = numDstBits - numSrcBits; shift > -numSrcBits; shift -= numSrcBits)
    dst |= shift >= 0 ? src << shift : src >>> -shift;
  return dst >>> 0;
}

function clamp(v: number, low: number, high: number): number {
  return v < low ? low : v > high ? high : v;
}

function divRoundUp(a: number, b: number): number {
  return Math.floor((a + b - 1) / b);
}

/** A 128-bit block, read little-endian, with field access by bit index. */
class Block128 {
  private readonly bits: bigint;

  constructor(src: Uint8Array) {
    let value = 0n;
    for (let i = 0; i < 16; i += 1) value |= BigInt(src[i]) << BigInt(8 * i);
    this.bits = value;
  }

  bit(ndx: number): number {
    return Number((this.bits >> BigInt(ndx)) & 1n);
  }

  bitsAt(low: number, high: number): number {
    if (high < low) return 0;
    const width = high - low + 1;
    return Number((this.bits >> BigInt(low)) & ((1n << BigInt(width)) - 1n));
  }
}

/** Sequential bit access into a block, forwards or backwards, zero past the end of the stream. */
class BitStream {
  private ndx = 0;

  constructor(
    private readonly src: Block128,
    private readonly start: number,
    private readonly length: number,
    private readonly forward: boolean,
  ) {}

  next(num: number): number {
    if (num === 0 || this.ndx >= this.length) return 0;
    const end = this.ndx + num;
    const numBitsFromSrc = Math.max(0, Math.min(this.length, end) - this.ndx);
    const low = this.ndx;
    const high = this.ndx + numBitsFromSrc - 1;
    this.ndx += num;
    return this.forward
      ? this.src.bitsAt(this.start + low, this.start + high)
      : reverseBits(this.src.bitsAt(this.start - high, this.start - low), numBitsFromSrc);
  }
}

function computeNumRequiredBits(params: IseParams, numValues: number): number {
  switch (params.mode) {
    case ISE_TRIT:
      return divRoundUp(numValues * 8, 5) + numValues * params.numBits;
    case ISE_QUINT:
      return divRoundUp(numValues * 7, 3) + numValues * params.numBits;
    default:
      return numValues * params.numBits;
  }
}

function computeMaximumRangeISEParams(numAvailableBits: number, numValuesInSequence: number): IseParams {
  let tritBits = 6;
  let quintBits = 5;
  let plainBits = 8;
  for (;;) {
    const tritRange = tritBits > 0 ? (3 << tritBits) - 1 : -1;
    const quintRange = quintBits > 0 ? (5 << quintBits) - 1 : -1;
    const plainRange = plainBits > 0 ? (1 << plainBits) - 1 : -1;
    const maxRange = Math.max(tritRange, quintRange, plainRange);
    if (maxRange === tritRange) {
      const params: IseParams = { mode: ISE_TRIT, numBits: tritBits };
      if (computeNumRequiredBits(params, numValuesInSequence) <= numAvailableBits) return params;
      tritBits -= 1;
    } else if (maxRange === quintRange) {
      const params: IseParams = { mode: ISE_QUINT, numBits: quintBits };
      if (computeNumRequiredBits(params, numValuesInSequence) <= numAvailableBits) return params;
      quintBits -= 1;
    } else if (maxRange === plainRange) {
      const params: IseParams = { mode: ISE_PLAIN, numBits: plainBits };
      if (computeNumRequiredBits(params, numValuesInSequence) <= numAvailableBits) return params;
      plainBits -= 1;
    } else return { mode: ISE_PLAIN, numBits: 0 };
  }
}

function numColorEndpointValues(endpointMode: number): number {
  return (Math.floor(endpointMode / 4) + 1) * 2;
}

function isColorEndpointModeHdr(mode: number): boolean {
  return mode === 2 || mode === 3 || mode === 7 || mode === 11 || mode === 14 || mode === 15;
}

function getAstcBlockMode(blockModeData: number): BlockMode {
  const mode: BlockMode = {
    isError: true,
    isVoidExtent: getBits(blockModeData, 0, 8) === 0x1fc,
    isDualPlane: false,
    weightGridWidth: -1,
    weightGridHeight: -1,
    weightISEParams: { mode: ISE_PLAIN, numBits: 0 },
  };
  if (!mode.isVoidExtent) {
    if (
      (getBits(blockModeData, 0, 1) === 0 && getBits(blockModeData, 6, 8) === 7) ||
      getBits(blockModeData, 0, 3) === 0
    )
      return mode;
    let r = 0;
    if (getBits(blockModeData, 0, 1) === 0) {
      const r0 = getBit(blockModeData, 4);
      const r1 = getBit(blockModeData, 2);
      const r2 = getBit(blockModeData, 3);
      const i78 = getBits(blockModeData, 7, 8);
      r = (r2 << 2) | (r1 << 1) | r0;
      if (i78 === 3) {
        const i5 = getBit(blockModeData, 5) !== 0;
        mode.weightGridWidth = i5 ? 10 : 6;
        mode.weightGridHeight = i5 ? 6 : 10;
      } else {
        const a = getBits(blockModeData, 5, 6);
        if (i78 === 0) {
          mode.weightGridWidth = 12;
          mode.weightGridHeight = a + 2;
        } else if (i78 === 1) {
          mode.weightGridWidth = a + 2;
          mode.weightGridHeight = 12;
        } else {
          mode.weightGridWidth = a + 6;
          mode.weightGridHeight = getBits(blockModeData, 9, 10) + 6;
        }
      }
    } else {
      const r0 = getBit(blockModeData, 4);
      const r1 = getBit(blockModeData, 0);
      const r2 = getBit(blockModeData, 1);
      const i23 = getBits(blockModeData, 2, 3);
      const a = getBits(blockModeData, 5, 6);
      r = (r2 << 2) | (r1 << 1) | r0;
      if (i23 === 3) {
        const b = getBit(blockModeData, 7);
        const i8 = getBit(blockModeData, 8) !== 0;
        mode.weightGridWidth = i8 ? b + 2 : a + 2;
        mode.weightGridHeight = i8 ? a + 2 : b + 6;
      } else {
        const b = getBits(blockModeData, 7, 8);
        if (i23 === 0) {
          mode.weightGridWidth = b + 4;
          mode.weightGridHeight = a + 2;
        } else if (i23 === 1) {
          mode.weightGridWidth = b + 8;
          mode.weightGridHeight = a + 2;
        } else {
          mode.weightGridWidth = a + 2;
          mode.weightGridHeight = b + 8;
        }
      }
    }
    const zeroDH = getBits(blockModeData, 0, 1) === 0 && getBits(blockModeData, 7, 8) === 2;
    const h = zeroDH ? 0 : getBit(blockModeData, 9);
    mode.isDualPlane = zeroDH ? false : getBit(blockModeData, 10) !== 0;
    let iseMode = ISE_PLAIN;
    let numBits = 0;
    if (h) {
      switch (r) {
        case 2:
          iseMode = ISE_QUINT;
          numBits = 1;
          break;
        case 3:
          iseMode = ISE_TRIT;
          numBits = 2;
          break;
        case 4:
          numBits = 4;
          break;
        case 5:
          iseMode = ISE_QUINT;
          numBits = 2;
          break;
        case 6:
          iseMode = ISE_TRIT;
          numBits = 3;
          break;
        case 7:
          numBits = 5;
          break;
        default:
          return { ...mode, isError: true };
      }
    } else {
      switch (r) {
        case 2:
          numBits = 1;
          break;
        case 3:
          iseMode = ISE_TRIT;
          break;
        case 4:
          numBits = 2;
          break;
        case 5:
          iseMode = ISE_QUINT;
          break;
        case 6:
          iseMode = ISE_TRIT;
          numBits = 1;
          break;
        case 7:
          numBits = 3;
          break;
        default:
          return { ...mode, isError: true };
      }
    }
    mode.weightISEParams = { mode: iseMode, numBits };
  }
  mode.isError = false;
  return mode;
}

function computeNumWeights(mode: BlockMode): number {
  return mode.weightGridWidth * mode.weightGridHeight * (mode.isDualPlane ? 2 : 1);
}

function decodeIseTritBlock(dst: IseResult[], offset: number, numValues: number, data: BitStream, numBits: number): void {
  const m = [0, 0, 0, 0, 0];
  m[0] = data.next(numBits);
  let t01 = data.next(2);
  m[1] = data.next(numBits);
  let t23 = data.next(2);
  m[2] = data.next(numBits);
  let t4 = data.next(1);
  m[3] = data.next(numBits);
  let t56 = data.next(2);
  m[4] = data.next(numBits);
  let t7 = data.next(1);
  if (numValues <= 4) t7 = 0;
  if (numValues <= 3) t56 = 0;
  if (numValues <= 2) t4 = 0;
  if (numValues <= 1) t23 = 0;
  const t = (t7 << 7) | (t56 << 5) | (t4 << 4) | (t23 << 2) | t01;
  for (let i = 0; i < numValues; i += 1) {
    const trit = TRITS[t * 5 + i];
    dst[offset + i] = { m: m[i], tq: trit, v: (trit << numBits) + m[i] };
  }
}

function decodeIseQuintBlock(dst: IseResult[], offset: number, numValues: number, data: BitStream, numBits: number): void {
  const m = [0, 0, 0];
  m[0] = data.next(numBits);
  const q012 = data.next(3);
  m[1] = data.next(numBits);
  let q34 = data.next(2);
  m[2] = data.next(numBits);
  let q56 = data.next(2);
  if (numValues <= 2) q56 = 0;
  if (numValues <= 1) q34 = 0;
  const q = (q56 << 5) | (q34 << 3) | q012;
  for (let i = 0; i < numValues; i += 1) {
    const quint = QUINTS[q * 3 + i];
    dst[offset + i] = { m: m[i], tq: quint, v: (quint << numBits) + m[i] };
  }
}

function decodeIse(dst: IseResult[], numValues: number, data: BitStream, params: IseParams): void {
  if (params.mode === ISE_TRIT) {
    const numBlocks = divRoundUp(numValues, 5);
    for (let block = 0; block < numBlocks; block += 1) {
      const inBlock = block === numBlocks - 1 ? numValues - 5 * (numBlocks - 1) : 5;
      decodeIseTritBlock(dst, 5 * block, inBlock, data, params.numBits);
    }
  } else if (params.mode === ISE_QUINT) {
    const numBlocks = divRoundUp(numValues, 3);
    for (let block = 0; block < numBlocks; block += 1) {
      const inBlock = block === numBlocks - 1 ? numValues - 3 * (numBlocks - 1) : 3;
      decodeIseQuintBlock(dst, 3 * block, inBlock, data, params.numBits);
    }
  } else {
    for (let i = 0; i < numValues; i += 1) {
      const v = data.next(params.numBits);
      dst[i] = { m: v, tq: 0, v };
    }
  }
}

const UNQUANTIZE_COLOR_CA = [204, 113, 93, 54, 44, 26, 22, 13, 11, 6, 5];

function unquantizeColorEndpoints(dst: number[], iseResults: IseResult[], numEndpoints: number, params: IseParams): void {
  if (params.mode === ISE_TRIT || params.mode === ISE_QUINT) {
    const rangeCase = params.numBits * 2 - (params.mode === ISE_TRIT ? 2 : 1);
    const c = UNQUANTIZE_COLOR_CA[rangeCase];
    for (let i = 0; i < numEndpoints; i += 1) {
      const m = iseResults[i].m;
      const a = getBit(m, 0);
      const b = getBit(m, 1);
      const cBit = getBit(m, 2);
      const d = getBit(m, 3);
      const e = getBit(m, 4);
      const f = getBit(m, 5);
      const bigA = a === 0 ? 0 : (1 << 9) - 1;
      let bigB: number;
      switch (rangeCase) {
        case 0:
        case 1:
          bigB = 0;
          break;
        case 2:
          bigB = (b << 8) | (b << 4) | (b << 2) | (b << 1);
          break;
        case 3:
          bigB = (b << 8) | (b << 3) | (b << 2);
          break;
        case 4:
          bigB = (cBit << 8) | (b << 7) | (cBit << 3) | (b << 2) | (cBit << 1) | b;
          break;
        case 5:
          bigB = (cBit << 8) | (b << 7) | (cBit << 2) | (b << 1) | cBit;
          break;
        case 6:
          bigB = (d << 8) | (cBit << 7) | (b << 6) | (d << 2) | (cBit << 1) | b;
          break;
        case 7:
          bigB = (d << 8) | (cBit << 7) | (b << 6) | (d << 1) | cBit;
          break;
        case 8:
          bigB = (e << 8) | (d << 7) | (cBit << 6) | (b << 5) | (e << 1) | d;
          break;
        case 9:
          bigB = (e << 8) | (d << 7) | (cBit << 6) | (b << 5) | e;
          break;
        case 10:
          bigB = (f << 8) | (e << 7) | (d << 6) | (cBit << 5) | (b << 4) | f;
          break;
        default:
          bigB = 0;
          break;
      }
      dst[i] = ((((iseResults[i].tq * c + bigB) ^ bigA) >>> 2) | (bigA & 0x80)) >>> 0;
    }
  } else {
    for (let i = 0; i < numEndpoints; i += 1)
      dst[i] = bitReplicationScale(iseResults[i].v, params.numBits, 8);
  }
}

/**
 * The spec's signed-delta unpacking (deqp bitTransferSigned(vDelta, vBase), called with the delta field first): the
 * delta field's top bit joins the base, and the delta becomes a signed six-bit value. Returns [base, delta].
 */
function bitTransferSigned(vDelta: number, vBase: number): [number, number] {
  let base = vBase >>> 1;
  base |= vDelta & 0x80;
  let delta = vDelta >>> 1;
  delta &= 0x3f;
  if (delta & 0x20) delta -= 0x40;
  return [base, delta];
}

function clampedRgba(r: number, g: number, b: number, a: number): U32x4 {
  return vec4(clamp(r, 0, 0xff), clamp(g, 0, 0xff), clamp(b, 0, 0xff), clamp(a, 0, 0xff));
}

function blueContract(r: number, g: number, b: number, a: number): U32x4 {
  return vec4((r + b) >> 1, (g + b) >> 1, b, a);
}

interface ColorEndpointPair {
  e0: U32x4;
  e1: U32x4;
}

function decodeColorEndpoints(
  dst: ColorEndpointPair[],
  unquantized: number[],
  endpointModes: number[],
  numPartitions: number,
): void {
  let at = 0;
  for (let p = 0; p < numPartitions; p += 1) {
    const mode = endpointModes[p];
    const v = unquantized.slice(at, at + 8);
    at += numColorEndpointValues(mode);
    let e0 = vec4(0, 0, 0, 0);
    let e1 = vec4(0, 0, 0, 0);
    switch (mode) {
      case 0:
        e0 = vec4(v[0], v[0], v[0], 0xff);
        e1 = vec4(v[1], v[1], v[1], 0xff);
        break;
      case 1: {
        const l0 = (v[0] >>> 2) | (getBits(v[1], 6, 7) << 6);
        const l1 = Math.min(0xff, l0 + getBits(v[1], 0, 5));
        e0 = vec4(l0, l0, l0, 0xff);
        e1 = vec4(l1, l1, l1, 0xff);
        break;
      }
      case 4:
        e0 = vec4(v[0], v[0], v[0], v[2]);
        e1 = vec4(v[1], v[1], v[1], v[3]);
        break;
      case 5: {
        const [lBase, lDelta] = bitTransferSigned(v[1], v[0]);
        const [aBase, aDelta] = bitTransferSigned(v[3], v[2]);
        e0 = clampedRgba(lBase, lBase, lBase, aBase);
        e1 = clampedRgba(lBase + lDelta, lBase + lDelta, lBase + lDelta, aBase + aDelta);
        break;
      }
      case 6:
        e0 = vec4((v[0] * v[3]) >> 8, (v[1] * v[3]) >> 8, (v[2] * v[3]) >> 8, 0xff);
        e1 = vec4(v[0], v[1], v[2], 0xff);
        break;
      case 8:
        if (v[1] + v[3] + v[5] >= v[0] + v[2] + v[4]) {
          e0 = vec4(v[0], v[2], v[4], 0xff);
          e1 = vec4(v[1], v[3], v[5], 0xff);
        } else {
          e0 = blueContract(v[1], v[3], v[5], 0xff);
          e1 = blueContract(v[0], v[2], v[4], 0xff);
        }
        break;
      case 9: {
        const [rBase, rDelta] = bitTransferSigned(v[1], v[0]);
        const [gBase, gDelta] = bitTransferSigned(v[3], v[2]);
        const [bBase, bDelta] = bitTransferSigned(v[5], v[4]);
        if (rDelta + gDelta + bDelta >= 0) {
          e0 = clampedRgba(rBase, gBase, bBase, 0xff);
          e1 = clampedRgba(rBase + rDelta, gBase + gDelta, bBase + bDelta, 0xff);
        } else {
          e0 = clampedRgba(...(blueContract(rBase + rDelta, gBase + gDelta, bBase + bDelta, 0xff) as unknown as [number, number, number, number]));
          e1 = clampedRgba(...(blueContract(rBase, gBase, bBase, 0xff) as unknown as [number, number, number, number]));
        }
        break;
      }
      case 10:
        e0 = vec4((v[0] * v[3]) >> 8, (v[1] * v[3]) >> 8, (v[2] * v[3]) >> 8, v[4]);
        e1 = vec4(v[0], v[1], v[2], v[5]);
        break;
      case 12:
        if (v[1] + v[3] + v[5] >= v[0] + v[2] + v[4]) {
          e0 = vec4(v[0], v[2], v[4], v[6]);
          e1 = vec4(v[1], v[3], v[5], v[7]);
        } else {
          e0 = clampedRgba(...(blueContract(v[1], v[3], v[5], v[7]) as unknown as [number, number, number, number]));
          e1 = clampedRgba(...(blueContract(v[0], v[2], v[4], v[6]) as unknown as [number, number, number, number]));
        }
        break;
      case 13: {
        const [rBase, rDelta] = bitTransferSigned(v[1], v[0]);
        const [gBase, gDelta] = bitTransferSigned(v[3], v[2]);
        const [bBase, bDelta] = bitTransferSigned(v[5], v[4]);
        const [aBase, aDelta] = bitTransferSigned(v[7], v[6]);
        if (rDelta + gDelta + bDelta >= 0) {
          e0 = clampedRgba(rBase, gBase, bBase, aBase);
          e1 = clampedRgba(rBase + rDelta, gBase + gDelta, bBase + bDelta, aBase + aDelta);
        } else {
          e0 = clampedRgba(...(blueContract(rBase + rDelta, gBase + gDelta, bBase + bDelta, aBase + aDelta) as unknown as [number, number, number, number]));
          e1 = clampedRgba(...(blueContract(rBase, gBase, bBase, aBase) as unknown as [number, number, number, number]));
        }
        break;
      }
      default:
        // HDR modes (2, 3, 7, 11, 14, 15) are refused before this is called.
        break;
    }
    dst[p] = { e0, e1 };
  }
}

function decodeColorEndpointModes(block: Block128, numPartitions: number, extraCemBitsStart: number): number[] {
  const modes: number[] = [];
  if (numPartitions === 1) {
    modes.push(block.bitsAt(13, 16));
    return modes;
  }
  const highLevelSelector = block.bitsAt(23, 24);
  if (highLevelSelector === 0) {
    const mode = block.bitsAt(25, 28);
    for (let i = 0; i < numPartitions; i += 1) modes.push(mode);
    return modes;
  }
  for (let p = 0; p < numPartitions; p += 1) {
    const cemClass = highLevelSelector - (block.bit(25 + p) ? 0 : 1);
    const lowBit0Ndx = numPartitions + 2 * p;
    const lowBit1Ndx = numPartitions + 2 * p + 1;
    const lowBit0 = block.bit(lowBit0Ndx < 4 ? 25 + lowBit0Ndx : extraCemBitsStart + lowBit0Ndx - 4);
    const lowBit1 = block.bit(lowBit1Ndx < 4 ? 25 + lowBit1Ndx : extraCemBitsStart + lowBit1Ndx - 4);
    modes.push((cemClass << 2) | (lowBit1 << 1) | lowBit0);
  }
  return modes;
}

function computeColorEndpoints(
  dst: ColorEndpointPair[],
  block: Block128,
  endpointModes: number[],
  numPartitions: number,
  numValues: number,
  iseParams: IseParams,
  numBitsAvailable: number,
): void {
  const start = numPartitions === 1 ? 17 : 29;
  const decoded: IseResult[] = [];
  decodeIse(decoded, numValues, new BitStream(block, start, numBitsAvailable, true), iseParams);
  const unquantized: number[] = [];
  unquantizeColorEndpoints(unquantized, decoded, numValues, iseParams);
  decodeColorEndpoints(dst, unquantized, endpointModes, numPartitions);
}

const WEIGHT_MAP0 = [0, 32, 63];
const WEIGHT_MAP1 = [0, 16, 32, 47, 63];
const UNQUANTIZE_WEIGHT_CA = [50, 28, 23, 13, 11];

function unquantizeWeights(weightGrid: IseResult[], mode: BlockMode): number[] {
  const numWeights = computeNumWeights(mode);
  const params = mode.weightISEParams;
  const dst: number[] = new Array(64).fill(0xffffffff);
  if (params.mode === ISE_TRIT || params.mode === ISE_QUINT) {
    const rangeCase = params.numBits * 2 + (params.mode === ISE_QUINT ? 1 : 0);
    if (rangeCase === 0 || rangeCase === 1) {
      const map = rangeCase === 0 ? WEIGHT_MAP0 : WEIGHT_MAP1;
      for (let i = 0; i < numWeights; i += 1) dst[i] = map[weightGrid[i].v];
    } else {
      const c = UNQUANTIZE_WEIGHT_CA[rangeCase - 2];
      for (let i = 0; i < numWeights; i += 1) {
        const m = weightGrid[i].m;
        const a = getBit(m, 0);
        const b = getBit(m, 1);
        const cBit = getBit(m, 2);
        const bigA = a === 0 ? 0 : (1 << 7) - 1;
        let bigB: number;
        switch (rangeCase) {
          case 2:
          case 3:
            bigB = 0;
            break;
          case 4:
            bigB = (b << 6) | (b << 2) | b;
            break;
          case 5:
            bigB = (b << 6) | (b << 1);
            break;
          case 6:
            bigB = (cBit << 6) | (b << 5) | (cBit << 1) | b;
            break;
          default:
            bigB = 0;
            break;
        }
        dst[i] = ((((weightGrid[i].tq * c + bigB) ^ bigA) >>> 2) | (bigA & 0x20)) >>> 0;
      }
    }
  } else {
    for (let i = 0; i < numWeights; i += 1)
      dst[i] = bitReplicationScale(weightGrid[i].v, params.numBits, 6);
  }
  for (let i = 0; i < numWeights; i += 1) dst[i] += dst[i] > 32 ? 1 : 0;
  return dst;
}

function interpolateWeights(
  unquantized: number[],
  blockWidth: number,
  blockHeight: number,
  mode: BlockMode,
): number[][] {
  const perTexel = mode.isDualPlane ? 2 : 1;
  const scaleX = Math.floor((1024 + blockWidth / 2) / (blockWidth - 1));
  const scaleY = Math.floor((1024 + blockHeight / 2) / (blockHeight - 1));
  const out: number[][] = [];
  for (let texelY = 0; texelY < blockHeight; texelY += 1) {
    for (let texelX = 0; texelX < blockWidth; texelX += 1) {
      const gX = (scaleX * texelX * (mode.weightGridWidth - 1) + 32) >> 6;
      const gY = (scaleY * texelY * (mode.weightGridHeight - 1) + 32) >> 6;
      const jX = gX >> 4;
      const jY = gY >> 4;
      const fX = gX & 0xf;
      const fY = gY & 0xf;
      const w11 = (fX * fY + 8) >> 4;
      const w10 = fY - w11;
      const w01 = fX - w11;
      const w00 = 16 - fX - fY + w11;
      const i00 = jY * mode.weightGridWidth + jX;
      const i01 = i00 + 1;
      const i10 = i00 + mode.weightGridWidth;
      const i11 = i00 + mode.weightGridWidth + 1;
      const pair = [0, 0];
      for (let t = 0; t < perTexel; t += 1) {
        const p00 = unquantized[(i00 * perTexel + t) & 0x3f];
        const p01 = unquantized[(i01 * perTexel + t) & 0x3f];
        const p10 = unquantized[(i10 * perTexel + t) & 0x3f];
        const p11 = unquantized[(i11 * perTexel + t) & 0x3f];
        pair[t] = (p00 * w00 + p01 * w01 + p10 * w10 + p11 * w11 + 8) >> 4;
      }
      out.push(pair);
    }
  }
  return out;
}

function computeTexelWeights(block: Block128, blockWidth: number, blockHeight: number, mode: BlockMode): number[][] {
  const numWeights = computeNumWeights(mode);
  const grid: IseResult[] = [];
  const bitsNeeded = computeNumRequiredBits(mode.weightISEParams, numWeights);
  decodeIse(grid, numWeights, new BitStream(block, 127, bitsNeeded, false), mode.weightISEParams);
  const unquantized = unquantizeWeights(grid, mode);
  return interpolateWeights(unquantized, blockWidth, blockHeight, mode);
}

function hash52(value: number): number {
  let p = value >>> 0;
  p = (p ^ (p >>> 15)) >>> 0;
  p = (p - ((p << 17) >>> 0)) >>> 0;
  p = (p + ((p << 7) >>> 0)) >>> 0;
  p = (p + ((p << 4) >>> 0)) >>> 0;
  p = (p ^ (p >>> 5)) >>> 0;
  p = (p + ((p << 16) >>> 0)) >>> 0;
  p = (p ^ (p >>> 7)) >>> 0;
  p = (p ^ (p >>> 3)) >>> 0;
  p = (p ^ ((p << 6) >>> 0)) >>> 0;
  p = (p ^ (p >>> 17)) >>> 0;
  return p;
}

function computeTexelPartition(
  seedIn: number,
  xIn: number,
  yIn: number,
  numPartitions: number,
  smallBlock: boolean,
  firstPartitionIndex: number,
): number {
  const x = smallBlock ? xIn << 1 : xIn;
  const y = smallBlock ? yIn << 1 : yIn;
  const seed = (seedIn + 1024 * (numPartitions - 1)) >>> 0;
  const rnum = hash52(seed);
  const nibble = (n: number): number => (n & 0xf) & 0xff;
  let s1 = nibble(rnum);
  let s2 = nibble(rnum >>> 4);
  let s3 = nibble(rnum >>> 8);
  let s4 = nibble(rnum >>> 12);
  let s5 = nibble(rnum >>> 16);
  let s6 = nibble(rnum >>> 20);
  let s7 = nibble(rnum >>> 24);
  let s8 = nibble(rnum >>> 28);
  let s9 = nibble(rnum >>> 18);
  let s10 = nibble(rnum >>> 22);
  let s11 = nibble(rnum >>> 26);
  let s12 = nibble((rnum >>> 30) | (rnum << 2));
  s1 = (s1 * s1) & 0xff;
  s2 = (s2 * s2) & 0xff;
  s3 = (s3 * s3) & 0xff;
  s4 = (s4 * s4) & 0xff;
  s5 = (s5 * s5) & 0xff;
  s6 = (s6 * s6) & 0xff;
  s7 = (s7 * s7) & 0xff;
  s8 = (s8 * s8) & 0xff;
  s9 = (s9 * s9) & 0xff;
  s10 = (s10 * s10) & 0xff;
  s11 = (s11 * s11) & 0xff;
  s12 = (s12 * s12) & 0xff;
  const shA = (seed & 2) !== 0 ? 4 : 5;
  const shB = numPartitions === 3 ? 6 : 5;
  const sh1 = (seed & 1) !== 0 ? shA : shB;
  const sh2 = (seed & 1) !== 0 ? shB : shA;
  const sh3 = (seed & 0x10) !== 0 ? sh1 : sh2;
  s1 >>>= sh1;
  s2 >>>= sh2;
  s3 >>>= sh1;
  s4 >>>= sh2;
  s5 >>>= sh1;
  s6 >>>= sh2;
  s7 >>>= sh1;
  s8 >>>= sh2;
  s9 >>>= sh3;
  s10 >>>= sh3;
  s11 >>>= sh3;
  s12 >>>= sh3;
  const a = 0x3f & (s1 * x + s2 * y + (rnum >>> 14));
  const b = 0x3f & (s3 * x + s4 * y + s12 * 0 + (rnum >>> 10));
  const c = numPartitions >= 3 ? 0x3f & (s5 * x + s6 * y + (rnum >>> 6)) : 0;
  const d = numPartitions >= 4 ? 0x3f & (s7 * x + s8 * y + (rnum >>> 2)) : 0;
  const index = a >= b && a >= c && a >= d ? 0 : b >= c && b >= d ? 1 : c >= d ? 2 : 3;
  return (index + firstPartitionIndex) % numPartitions;
}

function decodeVoidExtent(block: Block128, blockWidth: number, blockHeight: number): AstcBlockResult | null {
  const minS = block.bitsAt(12, 24);
  const maxS = block.bitsAt(25, 37);
  const minT = block.bitsAt(38, 50);
  const maxT = block.bitsAt(51, 63);
  const allOnes = minS === 0x1fff && maxS === 0x1fff && minT === 0x1fff && maxT === 0x1fff;
  const isHdr = block.bit(9) !== 0;
  if (isHdr) return { ok: false, reason: "void-extent block with the HDR flag set (this decoder reads LDR only)" };
  if (!allOnes && (minS >= maxS || minT >= maxT))
    return { ok: false, reason: "void-extent block whose extents are out of range" };
  const texels = blockWidth * blockHeight;
  const rgba = new Uint8Array(texels * 4);
  for (let i = 0; i < texels; i += 1) {
    for (let c = 0; c < 4; c += 1) rgba[i * 4 + c] = (block.bitsAt(64 + c * 16, 79 + c * 16) >>> 8) & 0xff;
  }
  return { ok: true, rgba };
}

/** Decode one LDR ASTC block (16 bytes) to blockWidth×blockHeight RGBA texels, row-major. */
export function decodeAstcBlock(
  bytes: Uint8Array,
  offset: number,
  blockWidth: number,
  blockHeight: number,
): AstcBlockResult {
  const blockData = new Block128(bytes.subarray(offset, offset + 16));
  const blockMode = getAstcBlockMode(blockData.bitsAt(0, 10));
  if (blockMode.isError) return { ok: false, reason: "reserved block mode" };
  if (blockMode.isVoidExtent) {
    const voidExtent = decodeVoidExtent(blockData, blockWidth, blockHeight);
    if (!voidExtent) return { ok: false, reason: "void-extent block" };
    return voidExtent;
  }
  const numWeights = computeNumWeights(blockMode);
  const numWeightDataBits = computeNumRequiredBits(blockMode.weightISEParams, numWeights);
  const numPartitions = blockData.bitsAt(11, 12) + 1;
  if (
    numWeights > 64 ||
    numWeightDataBits > 96 ||
    numWeightDataBits < 24 ||
    blockMode.weightGridWidth > blockWidth ||
    blockMode.weightGridHeight > blockHeight ||
    (numPartitions === 4 && blockMode.isDualPlane)
  )
    return { ok: false, reason: `block parameters out of range for a ${blockWidth}×${blockHeight} block (weight grid ${blockMode.weightGridWidth}×${blockMode.weightGridHeight}, ${numWeights} weights, ${numWeightDataBits} weight bits, ${numPartitions} partitions)` };

  const isSingleUniqueCem = numPartitions === 1 || blockData.bitsAt(23, 24) === 0;
  const numConfigDataBits =
    (numPartitions === 1 ? 17 : isSingleUniqueCem ? 29 : 25 + 3 * numPartitions) + (blockMode.isDualPlane ? 2 : 0);
  const numBitsForColorEndpoints = 128 - numWeightDataBits - numConfigDataBits;
  const extraCemBitsStart =
    127 -
    numWeightDataBits -
    (isSingleUniqueCem ? -1 : numPartitions === 4 ? 7 : numPartitions === 3 ? 4 : numPartitions === 2 ? 1 : 0);

  const endpointModes = decodeColorEndpointModes(blockData, numPartitions, extraCemBitsStart);
  for (let i = 0; i < numPartitions; i += 1) {
    if (isColorEndpointModeHdr(endpointModes[i]))
      return { ok: false, reason: `HDR colour endpoint mode ${endpointModes[i]} (this decoder reads LDR only)` };
  }
  const numValues = endpointModes.reduce((sum, mode) => sum + numColorEndpointValues(mode), 0);
  if (numValues > 18 || numBitsForColorEndpoints < divRoundUp(13 * numValues, 5))
    return { ok: false, reason: `colour endpoint data does not fit (${numValues} values in ${numBitsForColorEndpoints} bits)` };

  const colorEndpoints: ColorEndpointPair[] = [];
  computeColorEndpoints(
    colorEndpoints,
    blockData,
    endpointModes,
    numPartitions,
    numValues,
    computeMaximumRangeISEParams(numBitsForColorEndpoints, numValues),
    numBitsForColorEndpoints,
  );
  const texelWeights = computeTexelWeights(blockData, blockWidth, blockHeight, blockMode);
  const ccs = blockMode.isDualPlane ? blockData.bitsAt(extraCemBitsStart - 2, extraCemBitsStart - 1) : -1;
  const partitionSeed = numPartitions > 1 ? blockData.bitsAt(13, 22) : 0;
  const firstPartitionIndex = 0;
  // Blocks smaller than 31 texels (4×4, 5×5, 4×5, 5×4) sample the partition hash at doubled coordinates.
  const smallBlock = blockWidth * blockHeight < 31;

  const rgba = new Uint8Array(blockWidth * blockHeight * 4);
  for (let texelY = 0; texelY < blockHeight; texelY += 1) {
    for (let texelX = 0; texelX < blockWidth; texelX += 1) {
      const texelNdx = texelY * blockWidth + texelX;
      const partition =
        numPartitions === 1
          ? 0
          : computeTexelPartition(partitionSeed, texelX, texelY, numPartitions, smallBlock, firstPartitionIndex);
      const { e0, e1 } = colorEndpoints[partition];
      const weight = texelWeights[texelNdx];
      for (let channel = 0; channel < 4; channel += 1) {
        const c0 = (e0[channel] << 8) | e0[channel];
        const c1 = (e1[channel] << 8) | e1[channel];
        const w = weight[ccs === channel ? 1 : 0] ?? 0;
        const c = Math.floor((c0 * (64 - w) + c1 * w + 32) / 64);
        rgba[texelNdx * 4 + channel] = (c >>> 8) & 0xff;
      }
    }
  }
  return { ok: true, rgba };
}

/**
 * Decode a texture held as raw LDR ASTC blocks of one block size. If any block is refused the whole texture is refused
 * with the block's number and the reason, so a caller can never show a block that drew a flat colour in place of its
 * pixels.
 */
export function decodeAstc(
  bytes: Uint8Array,
  width: number,
  height: number,
  blockWidth: number,
  blockHeight: number,
): AstcDecodeResult {
  const blocksWide = Math.ceil(width / blockWidth);
  const blocksHigh = Math.ceil(height / blockHeight);
  const label = `ASTC ${blockWidth}×${blockHeight}`;
  if (bytes.length < blocksWide * blocksHigh * 16)
    return { ok: false, reason: `${label} data is ${bytes.length} bytes, short of the ${blocksWide * blocksHigh * 16} the size needs` };
  const texels = blockWidth * blockHeight;
  const rgba = new Uint8Array(width * height * 4);
  for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
    for (let blockX = 0; blockX < blocksWide; blockX += 1) {
      const index = blockY * blocksWide + blockX;
      const decoded = decodeAstcBlock(bytes, index * 16, blockWidth, blockHeight);
      if (!decoded.ok) return { ok: false, reason: `${label} block ${index}: ${decoded.reason}` };
      for (let pixel = 0; pixel < texels; pixel += 1) {
        const x = blockX * blockWidth + (pixel % blockWidth);
        const y = blockY * blockHeight + Math.floor(pixel / blockWidth);
        if (x >= width || y >= height) continue;
        const at = (y * width + x) * 4;
        rgba[at] = decoded.rgba[pixel * 4];
        rgba[at + 1] = decoded.rgba[pixel * 4 + 1];
        rgba[at + 2] = decoded.rgba[pixel * 4 + 2];
        rgba[at + 3] = decoded.rgba[pixel * 4 + 3];
      }
    }
  }
  return { ok: true, rgba };
}
