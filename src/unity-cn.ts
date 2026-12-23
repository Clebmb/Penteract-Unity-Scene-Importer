/**
 * Unity 6 / VRChat bundle encryption (UnityCN AES-256-GCM).
 *
 * A UnityFS bundle with header flag `0x400` (or `0x1000`) keeps its header and block table in plain bytes, but wraps
 * every data block in AES-256-GCM envelopes. Each envelope is:
 *
 * ```
 * 12 bytes  nonce
 *  4 bytes  u32 little-endian plaintext length (at most 65536)
 *  N bytes  ciphertext (same length as plaintext)
 * 16 bytes  GCM tag
 * ```
 *
 * Large blocks are several envelopes in a row. The block table's `compressedSize` counts the envelopes too, so after
 * decrypting them the plaintext chunk is shorter by 32 bytes per envelope.
 *
 * This implementation is synchronous because the UnityFS readers are synchronous. AES-256 uses T-tables and GHASH
 * uses a 4-bit window, so a real cached world decrypts in a few seconds, not minutes.
 */
import { UnityFormatError } from "./binary";
import { sha256 } from "./sha256";

/** VRChat's key derivation salt, as documented by the VRChat API tooling. */
export const VRCHAT_UNITYCN_SALT = "-MKEf6MXxgp5zN4YZkSdoj3oVygj6rLDTLXk6BQHnpyCRdv6R7d8Hm4nGs6LwQ9Ce";

/** The largest plaintext one AES-GCM envelope carries. */
export const UNITY_CN_ENVELOPE_PLAINTEXT_BYTES = 65536;

const encoder = new TextEncoder();

/** Derive VRChat's 32-byte world-bundle key: SHA-256 of `worldId + salt`, UTF-8. */
export function deriveVrchatWorldKey(worldId: string): Uint8Array {
  const id = worldId.trim();
  if (!/^wrld_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    throw new UnityFormatError(`“${id || "(empty)"}” is not a VRChat world id (wrld_…); no key can be derived from it.`);
  return sha256([encoder.encode(id + VRCHAT_UNITYCN_SALT)]);
}

/** Accept a raw 32-byte key, 64 hex characters, or base64 (44 characters with padding). */
export function parseUnityCnKey(value: string | Uint8Array): Uint8Array {
  if (value instanceof Uint8Array) {
    if (value.length !== 32) throw new UnityFormatError(`A UnityCN key is 32 bytes; this one is ${value.length}.`);
    return value.slice();
  }
  const text = value.trim();
  if (/^[0-9a-f]{64}$/i.test(text)) {
    const key = new Uint8Array(32);
    for (let index = 0; index < 32; index++) key[index] = parseInt(text.slice(index * 2, index * 2 + 2), 16);
    return key;
  }
  if (typeof Buffer !== "undefined") {
    const decoded = Buffer.from(text, "base64");
    if (decoded.length === 32) return new Uint8Array(decoded);
  }
  try {
    const binary = atob(text);
    if (binary.length === 32) {
      const key = new Uint8Array(32);
      for (let index = 0; index < 32; index++) key[index] = binary.charCodeAt(index);
      return key;
    }
  } catch {
    // Fall through to the refusal below.
  }
  throw new UnityFormatError("A UnityCN key is 32 bytes, written as 64 hex characters or as base64; this value is neither.");
}

/** Find a VRChat blueprint id in a file name or path. */
export function vrchatBlueprintIdIn(text: string, kind: "wrld" | "avtr"): string | null {
  const match = new RegExp(`\\b${kind}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b`, "i").exec(text);
  return match ? match[0] : null;
}

/* -------------------------------------------------------------------------------------------------------------- */
/* AES-256 encrypt (CTR keystream and GHASH finalization)                                                          */
/* -------------------------------------------------------------------------------------------------------------- */

const SBOX = new Uint8Array(256);
const T0 = new Uint32Array(256);
const T1 = new Uint32Array(256);
const T2 = new Uint32Array(256);
const T3 = new Uint32Array(256);

(function buildTables() {
  // Compute the AES S-box from GF(2^8) inverses and the affine transform, so no long literal can hide a typo.
  const inverse = new Uint8Array(256);
  let p = 1;
  let q = 1;
  do {
    p = p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0);
    p &= 0xff;
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    inverse[p] = q;
  } while (p !== 1);
  inverse[0] = 0;
  for (let x = 0; x < 256; x++) {
    const s = inverse[x]!;
    let y = s;
    for (let shift = 1; shift <= 4; shift++) {
      y ^= ((s << shift) | (s >>> (8 - shift))) & 0xff;
    }
    y ^= 0x63;
    SBOX[x] = y;
  }
  const xtime = (value: number): number => ((value << 1) ^ (value & 0x80 ? 0x1b : 0)) & 0xff;
  for (let x = 0; x < 256; x++) {
    const s = SBOX[x]!;
    const s2 = xtime(s);
    const s3 = s2 ^ s;
    T0[x] = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
    T1[x] = ((s3 << 24) | (s2 << 16) | (s << 8) | s) >>> 0;
    T2[x] = ((s << 24) | (s3 << 16) | (s2 << 8) | s) >>> 0;
    T3[x] = ((s << 24) | (s << 16) | (s3 << 8) | s2) >>> 0;
  }
})();

const RCON = new Uint8Array([0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

/** AES state as four big-endian words, where each word holds one column's four bytes. */
function expandAes256Key(key: Uint8Array): Uint32Array {
  const words = new Uint32Array(60);
  for (let index = 0; index < 8; index++) {
    const at = index * 4;
    words[index] = ((key[at]! << 24) | (key[at + 1]! << 16) | (key[at + 2]! << 8) | key[at + 3]!) >>> 0;
  }
  for (let index = 8; index < 60; index++) {
    let temp = words[index - 1]!;
    if (index % 8 === 0) {
      temp = ((temp << 8) | (temp >>> 24)) >>> 0;
      temp =
        ((SBOX[(temp >>> 24) & 0xff]! << 24) |
          (SBOX[(temp >>> 16) & 0xff]! << 16) |
          (SBOX[(temp >>> 8) & 0xff]! << 8) |
          SBOX[temp & 0xff]!) >>>
        0;
      temp = (temp ^ (RCON[index / 8]! << 24)) >>> 0;
    } else if (index % 8 === 4) {
      temp =
        ((SBOX[(temp >>> 24) & 0xff]! << 24) |
          (SBOX[(temp >>> 16) & 0xff]! << 16) |
          (SBOX[(temp >>> 8) & 0xff]! << 8) |
          SBOX[temp & 0xff]!) >>>
        0;
    }
    words[index] = (words[index - 8]! ^ temp) >>> 0;
  }
  return words;
}

/** Encrypt one 16-byte block into four big-endian words. */
function encryptBlockWords(rk: Uint32Array, in0: number, in1: number, in2: number, in3: number, out: Uint32Array): void {
  let s0 = (in0 ^ rk[0]!) >>> 0;
  let s1 = (in1 ^ rk[1]!) >>> 0;
  let s2 = (in2 ^ rk[2]!) >>> 0;
  let s3 = (in3 ^ rk[3]!) >>> 0;
  for (let round = 1; round < 14; round++) {
    const at = round * 4;
    const t0 =
      (T0[s0 >>> 24]! ^ T1[(s1 >>> 16) & 0xff]! ^ T2[(s2 >>> 8) & 0xff]! ^ T3[s3 & 0xff]! ^ rk[at]!) >>> 0;
    const t1 =
      (T0[s1 >>> 24]! ^ T1[(s2 >>> 16) & 0xff]! ^ T2[(s3 >>> 8) & 0xff]! ^ T3[s0 & 0xff]! ^ rk[at + 1]!) >>> 0;
    const t2 =
      (T0[s2 >>> 24]! ^ T1[(s3 >>> 16) & 0xff]! ^ T2[(s0 >>> 8) & 0xff]! ^ T3[s1 & 0xff]! ^ rk[at + 2]!) >>> 0;
    const t3 =
      (T0[s3 >>> 24]! ^ T1[(s0 >>> 16) & 0xff]! ^ T2[(s1 >>> 8) & 0xff]! ^ T3[s2 & 0xff]! ^ rk[at + 3]!) >>> 0;
    s0 = t0;
    s1 = t1;
    s2 = t2;
    s3 = t3;
  }
  const at = 14 * 4;
  const last0 =
    ((SBOX[s0 >>> 24]! << 24) |
      (SBOX[(s1 >>> 16) & 0xff]! << 16) |
      (SBOX[(s2 >>> 8) & 0xff]! << 8) |
      SBOX[s3 & 0xff]!) ^
    rk[at]!;
  const last1 =
    ((SBOX[s1 >>> 24]! << 24) |
      (SBOX[(s2 >>> 16) & 0xff]! << 16) |
      (SBOX[(s3 >>> 8) & 0xff]! << 8) |
      SBOX[s0 & 0xff]!) ^
    rk[at + 1]!;
  const last2 =
    ((SBOX[s2 >>> 24]! << 24) |
      (SBOX[(s3 >>> 16) & 0xff]! << 16) |
      (SBOX[(s0 >>> 8) & 0xff]! << 8) |
      SBOX[s1 & 0xff]!) ^
    rk[at + 2]!;
  const last3 =
    ((SBOX[s3 >>> 24]! << 24) |
      (SBOX[(s0 >>> 16) & 0xff]! << 16) |
      (SBOX[(s1 >>> 8) & 0xff]! << 8) |
      SBOX[s2 & 0xff]!) ^
    rk[at + 3]!;
  out[0] = last0 >>> 0;
  out[1] = last1 >>> 0;
  out[2] = last2 >>> 0;
  out[3] = last3 >>> 0;
}

/** Encrypt one 16-byte block with AES-256, exposed so a test can compare it with Node's implementation. */
export function aes256EncryptBlockForTest(key: Uint8Array, block: Uint8Array): Uint8Array {
  const rk = expandAes256Key(key);
  const input = new DataView(block.buffer, block.byteOffset, block.byteLength);
  const out = new Uint32Array(4);
  encryptBlockWords(rk, input.getUint32(0, false), input.getUint32(4, false), input.getUint32(8, false), input.getUint32(12, false), out);
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < 4; index++) view.setUint32(index * 4, out[index]!, false);
  return bytes;
}

/* -------------------------------------------------------------------------------------------------------------- */
/* GHASH over GF(2^128), 4-bit window                                                                               */
/* -------------------------------------------------------------------------------------------------------------- */

interface GHashKey {
  readonly table: Uint32Array; // 16 entries * 4 words
  readonly reduction: Uint32Array; // 16 entries * 4 words
}

const ghashKeys = new WeakMap<Uint32Array, GHashKey>();

/** Multiply one 128-bit value by x (right shift, with reduction when the dropped bit is set). */
function mulX(words: Uint32Array, at: number): void {
  const w0 = words[at]!;
  const w1 = words[at + 1]!;
  const w2 = words[at + 2]!;
  const w3 = words[at + 3]!;
  const low = w3 & 1;
  words[at] = ((w0 >>> 1) ^ (low ? 0xe1000000 : 0)) >>> 0;
  words[at + 1] = ((w1 >>> 1) | ((w0 & 1) << 31)) >>> 0;
  words[at + 2] = ((w2 >>> 1) | ((w1 & 1) << 31)) >>> 0;
  words[at + 3] = ((w3 >>> 1) | ((w2 & 1) << 31)) >>> 0;
}

function ghashKeyFor(rk: Uint32Array): GHashKey {
  const cached = ghashKeys.get(rk);
  if (cached) return cached;
  const zero = new Uint32Array(4);
  const h = new Uint32Array(4);
  encryptBlockWords(rk, 0, 0, 0, 0, zero);
  // H = AES_K(0^128)
  h.set(zero);
  const powers = new Uint32Array(16); // H*x^0 .. H*x^3
  powers.set(h, 0);
  for (let index = 1; index < 4; index++) {
    powers.set(h, index * 4);
    for (let step = 0; step < index; step++) mulX(powers, index * 4);
  }
  const table = new Uint32Array(16 * 4);
  for (let nibble = 0; nibble < 16; nibble++) {
    const entry = nibble * 4;
    for (let power = 0; power < 4; power++) {
      // Nibble bit (3 - power) is the coefficient of x^power.
      if (nibble & (1 << (3 - power))) {
        table[entry] = (table[entry]! ^ powers[power * 4]!) >>> 0;
        table[entry + 1] = (table[entry + 1]! ^ powers[power * 4 + 1]!) >>> 0;
        table[entry + 2] = (table[entry + 2]! ^ powers[power * 4 + 2]!) >>> 0;
        table[entry + 3] = (table[entry + 3]! ^ powers[power * 4 + 3]!) >>> 0;
      }
    }
  }
  // Reduction for dropping the low nibble: R*x^0 .. R*x^3, where R = 0xe1 << 120.
  const r0 = new Uint32Array([0xe1000000, 0, 0, 0]);
  const rPowers = new Uint32Array(16);
  rPowers.set(r0, 0);
  for (let index = 1; index < 4; index++) {
    rPowers.set(r0, index * 4);
    for (let step = 0; step < index; step++) mulX(rPowers, index * 4);
  }
  const reduction = new Uint32Array(16 * 4);
  for (let nibble = 0; nibble < 16; nibble++) {
    const entry = nibble * 4;
    for (let power = 0; power < 4; power++) {
      // Low nibble bit 3 is x^124 (R*x^0), bit 2 is x^125 (R*x^1), ...
      if (nibble & (1 << (3 - power))) {
        reduction[entry] = (reduction[entry]! ^ rPowers[power * 4]!) >>> 0;
        reduction[entry + 1] = (reduction[entry + 1]! ^ rPowers[power * 4 + 1]!) >>> 0;
        reduction[entry + 2] = (reduction[entry + 2]! ^ rPowers[power * 4 + 2]!) >>> 0;
        reduction[entry + 3] = (reduction[entry + 3]! ^ rPowers[power * 4 + 3]!) >>> 0;
      }
    }
  }
  const key = { table, reduction };
  ghashKeys.set(rk, key);
  return key;
}

/**
 * Run GHASH over `ciphertext` (no AAD), then fold the two 64-bit lengths. Returns four words.
 */
function ghash(rk: Uint32Array, ciphertext: Uint8Array): Uint32Array {
  const { table, reduction } = ghashKeyFor(rk);
  let z0 = 0;
  let z1 = 0;
  let z2 = 0;
  let z3 = 0;
  const absorbWords = (w0: number, w1: number, w2: number, w3: number): void => {
    const source0 = (z0 ^ w0) >>> 0;
    const source1 = (z1 ^ w1) >>> 0;
    const source2 = (z2 ^ w2) >>> 0;
    const source3 = (z3 ^ w3) >>> 0;
    let a0 = 0;
    let a1 = 0;
    let a2 = 0;
    let a3 = 0;
    // Nibbles of (state ^ block) from the last (x^124..x^127) back to the first (x^0..x^3).
    const words = [source0, source1, source2, source3];
    for (let wordIndex = 3; wordIndex >= 0; wordIndex--) {
      let word = words[wordIndex]!;
      // Eight low-to-high nibbles: bits 0..3, 4..7, ... 28..31.
      for (let step = 0; step < 8; step++) {
        const dropped = a3 & 0xf;
        const redAt = dropped * 4;
        const old0 = a0;
        const old1 = a1;
        const old2 = a2;
        const old3 = a3;
        a0 = ((old0 >>> 4) ^ reduction[redAt]!) >>> 0;
        a1 = (((old1 >>> 4) | ((old0 & 0xf) << 28)) ^ reduction[redAt + 1]!) >>> 0;
        a2 = (((old2 >>> 4) | ((old1 & 0xf) << 28)) ^ reduction[redAt + 2]!) >>> 0;
        a3 = (((old3 >>> 4) | ((old2 & 0xf) << 28)) ^ reduction[redAt + 3]!) >>> 0;
        const nAt = (word & 0xf) * 4;
        a0 = (a0 ^ table[nAt]!) >>> 0;
        a1 = (a1 ^ table[nAt + 1]!) >>> 0;
        a2 = (a2 ^ table[nAt + 2]!) >>> 0;
        a3 = (a3 ^ table[nAt + 3]!) >>> 0;
        word >>>= 4;
      }
    }
    z0 = a0;
    z1 = a1;
    z2 = a2;
    z3 = a3;
  };
  const absorbBytes = (block: Uint8Array, offset: number): void => {
    const w0 = ((block[offset]! << 24) | (block[offset + 1]! << 16) | (block[offset + 2]! << 8) | block[offset + 3]!) >>> 0;
    const w1 = ((block[offset + 4]! << 24) | (block[offset + 5]! << 16) | (block[offset + 6]! << 8) | block[offset + 7]!) >>> 0;
    const w2 = ((block[offset + 8]! << 24) | (block[offset + 9]! << 16) | (block[offset + 10]! << 8) | block[offset + 11]!) >>> 0;
    const w3 = ((block[offset + 12]! << 24) | (block[offset + 13]! << 16) | (block[offset + 14]! << 8) | block[offset + 15]!) >>> 0;
    absorbWords(w0, w1, w2, w3);
  };
  let offset = 0;
  for (; offset + 16 <= ciphertext.length; offset += 16) absorbBytes(ciphertext, offset);
  if (offset < ciphertext.length) {
    const tail = new Uint8Array(16);
    tail.set(ciphertext.subarray(offset), 0);
    absorbBytes(tail, 0);
  }
  const bits = ciphertext.length * 8;
  absorbWords(0, 0, Math.floor(bits / 0x1_0000_0000) >>> 0, bits >>> 0);
  return new Uint32Array([z0, z1, z2, z3]);
}

/** The tag AES-GCM expects for a ciphertext, exposed so a test can compare it with Node's GCM. */
export function unityCnGcmTagForTest(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const rk = expandAes256Key(key);
  const j0 = new Uint8Array(16);
  j0.set(nonce, 0);
  j0[15] = 1;
  const j0View = new DataView(j0.buffer);
  const mask = new Uint32Array(4);
  encryptBlockWords(rk, j0View.getUint32(0, false), j0View.getUint32(4, false), j0View.getUint32(8, false), j0View.getUint32(12, false), mask);
  const hash = ghash(rk, ciphertext);
  const out = new Uint8Array(16);
  for (let index = 0; index < 4; index++) {
    const value = (mask[index]! ^ hash[index]!) >>> 0;
    out[index * 4] = (value >>> 24) & 0xff;
    out[index * 4 + 1] = (value >>> 16) & 0xff;
    out[index * 4 + 2] = (value >>> 8) & 0xff;
    out[index * 4 + 3] = value & 0xff;
  }
  return out;
}

/** Decrypt one nonce + ciphertext + tag with AES-256-GCM. */
function aesGcmDecrypt(rk: Uint32Array, nonce: Uint8Array, ciphertext: Uint8Array, tag: Uint8Array): Uint8Array {
  if (nonce.length !== 12) throw new UnityFormatError(`A UnityCN envelope has a 12-byte nonce; this one has ${nonce.length}.`);
  if (tag.length !== 16) throw new UnityFormatError(`A UnityCN envelope has a 16-byte tag; this one has ${tag.length}.`);
  const output = new Uint8Array(ciphertext.length);
  const keystream = new Uint32Array(4);
  const counter = new Uint8Array(16);
  counter.set(nonce, 0);
  let counterValue = 2;
  let position = 0;
  while (position < ciphertext.length) {
    counter[12] = (counterValue >>> 24) & 0xff;
    counter[13] = (counterValue >>> 16) & 0xff;
    counter[14] = (counterValue >>> 8) & 0xff;
    counter[15] = counterValue & 0xff;
    const counterView = new DataView(counter.buffer);
    encryptBlockWords(
      rk,
      counterView.getUint32(0, false),
      counterView.getUint32(4, false),
      counterView.getUint32(8, false),
      counterView.getUint32(12, false),
      keystream,
    );
    const take = Math.min(16, ciphertext.length - position);
    for (let index = 0; index < take; index++) {
      const word = keystream[index >> 2]!;
      const byte = (word >>> (24 - (index & 3) * 8)) & 0xff;
      output[position + index] = ciphertext[position + index]! ^ byte;
    }
    // Keystream words stay big-endian for the next chunk.
    position += take;
    counterValue = (counterValue + 1) >>> 0;
  }
  // Expected tag = AES_K(J0) XOR GHASH_H(ciphertext).
  const j0 = new Uint8Array(16);
  j0.set(nonce, 0);
  j0[15] = 1;
  const j0View = new DataView(j0.buffer);
  const mask = new Uint32Array(4);
  encryptBlockWords(
    rk,
    j0View.getUint32(0, false),
    j0View.getUint32(4, false),
    j0View.getUint32(8, false),
    j0View.getUint32(12, false),
    mask,
  );
  const hash = ghash(rk, ciphertext);
  let mismatch = 0;
  for (let index = 0; index < 4; index++) {
    const expected = (mask[index]! ^ hash[index]!) >>> 0;
    const supplied =
      ((tag[index * 4]! << 24) | (tag[index * 4 + 1]! << 16) | (tag[index * 4 + 2]! << 8) | tag[index * 4 + 3]!) >>> 0;
    mismatch |= expected ^ supplied;
  }
  if (mismatch !== 0)
    throw new UnityFormatError(
      "This VRChat bundle's AES-GCM tag did not match its key. The key is wrong or belongs to another file version.",
    );
  return output;
}

/** Decrypt one data block made of one or more UnityCN envelopes. */
export function decryptUnityCnBlock(block: Uint8Array, key: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new UnityFormatError(`A UnityCN key is 32 bytes; this one is ${key.length}.`);
  const rk = expandAes256Key(key);
  const parts: Uint8Array[] = [];
  let total = 0;
  let offset = 0;
  while (offset < block.length) {
    if (offset + 16 > block.length)
      throw new UnityFormatError(
        `An encrypted UnityFS block ends inside an envelope header at byte ${offset} of ${block.length}.`,
      );
    const nonce = block.subarray(offset, offset + 12);
    const length = (block[offset + 12]! | (block[offset + 13]! << 8) | (block[offset + 14]! << 16) | (block[offset + 15]! << 24)) >>> 0;
    if (length === 0 || length > UNITY_CN_ENVELOPE_PLAINTEXT_BYTES)
      throw new UnityFormatError(
        `An encrypted UnityFS envelope at byte ${offset} declares ${length} bytes; one envelope carries 1–${UNITY_CN_ENVELOPE_PLAINTEXT_BYTES}.`,
      );
    const end = offset + 16 + length + 16;
    if (end > block.length)
      throw new UnityFormatError(
        `An encrypted UnityFS envelope at byte ${offset} needs ${length + 32} bytes, past the block's ${block.length}.`,
      );
    const ciphertext = block.subarray(offset + 16, offset + 16 + length);
    const tag = block.subarray(offset + 16 + length, end);
    parts.push(aesGcmDecrypt(rk, nonce, ciphertext, tag));
    total += length;
    offset = end;
  }
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
