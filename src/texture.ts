/**
 * Penteract Unity Scene Importer — Texture2D decoding, without a GPU.
 *
 * A texture's pixels are either inside the object or in the file's `.resS` stream, named by a `StreamingInfo`
 * (offset, size, path). Only mip 0 is decoded: it is what a wall needs, and a mip chain is three quarters of the bytes
 * for no visible gain.
 *
 * Every format this build does not decode is refused with the format's own name, and the texture is then listed as
 * missing with its full path. Nothing becomes a flat colour in silence.
 */
import { decodeAstc } from "./astc";
import { decodeBc6h } from "./bc6h";
import { decodeBc7 } from "./bc7";
import { UnityFormatError } from "./binary";
import { encodePng, type PngImage } from "./png";
import {
  arrayField,
  bytesField,
  numberField,
  objectField,
  stringField,
  type UnityObject,
} from "./type-tree";

/** Unity's `TextureFormat` values this importer names. */
export const TEXTURE_FORMAT = Object.freeze({
  alpha8: 1,
  argb4444: 2,
  rgb24: 3,
  rgba32: 4,
  argb32: 5,
  rgb565: 7,
  r16: 9,
  dxt1: 10,
  dxt5: 12,
  rgba4444: 13,
  bgra32: 14,
  bc6h: 24,
  bc7: 25,
  bc4: 26,
  bc5: 27,
  etc2Rgb4: 34,
  etc2Rgba8: 47,
  astc4x4: 48,
  astc5x5: 49,
  astc6x6: 50,
  astc8x8: 51,
  astc10x10: 52,
  astc12x12: 53,
} as const);

const FORMAT_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: "Alpha8",
  2: "ARGB4444",
  3: "RGB24",
  4: "RGBA32",
  5: "ARGB32",
  7: "RGB565",
  9: "R16",
  10: "DXT1 (BC1)",
  12: "DXT5 (BC3)",
  13: "RGBA4444",
  14: "BGRA32",
  24: "BC6H",
  25: "BC7",
  26: "BC4",
  27: "BC5",
  34: "ETC2 RGB4",
  47: "ETC2 RGBA8",
  48: "ASTC 4×4",
  49: "ASTC 5×5",
  50: "ASTC 6×6",
  51: "ASTC 8×8",
  52: "ASTC 10×10",
  53: "ASTC 12×12",
});

export function textureFormatName(format: number): string {
  return FORMAT_NAMES[format] ?? `format ${format}`;
}

/** The Texture2D fields this reader uses. */
export interface TextureHeader {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly format: number;
  readonly mipCount: number;
  readonly completeImageSize: number;
  /** The stream a texture's pixels live in, when they are not in the object. */
  readonly stream: { readonly path: string; readonly offset: number; readonly size: number } | null;
  /** The object's own bytes after the header, which hold the pixels when no stream is named. */
  readonly inline: Uint8Array;
}

export function readTextureHeader(object: UnityObject): TextureHeader {
  const stream = objectField(object, "m_StreamData");
  return {
    name: stringField(object, "m_Name"),
    width: numberField(object, "m_Width"),
    height: numberField(object, "m_Height"),
    format: numberField(object, "m_TextureFormat"),
    mipCount: numberField(object, "m_MipCount", 1) || 1,
    completeImageSize: numberField(object, "m_CompleteImageSize"),
    stream: stream
      ? {
          path: stringField(stream, "path"),
          offset: numberField(stream, "offset"),
          size: numberField(stream, "size"),
        }
      : null,
    inline: bytesField(object, "image data"),
  };
}

function blockBytes(format: number): number {
  switch (format) {
    case TEXTURE_FORMAT.dxt1:
    case TEXTURE_FORMAT.bc4:
      return 8;
    case TEXTURE_FORMAT.dxt5:
    case TEXTURE_FORMAT.bc5:
    case TEXTURE_FORMAT.bc6h:
    case TEXTURE_FORMAT.bc7:
    case TEXTURE_FORMAT.astc4x4:
    case TEXTURE_FORMAT.astc5x5:
    case TEXTURE_FORMAT.astc6x6:
    case TEXTURE_FORMAT.astc8x8:
    case TEXTURE_FORMAT.astc10x10:
    case TEXTURE_FORMAT.astc12x12:
      return 16;
    default:
      return 0;
  }
}

/** The block footprint of an ASTC format this build decodes, or `null` for any other format. */
function astcBlockSize(format: number): readonly [number, number] | null {
  switch (format) {
    case TEXTURE_FORMAT.astc4x4:
      return [4, 4];
    case TEXTURE_FORMAT.astc5x5:
      return [5, 5];
    case TEXTURE_FORMAT.astc6x6:
      return [6, 6];
    case TEXTURE_FORMAT.astc8x8:
      return [8, 8];
    case TEXTURE_FORMAT.astc10x10:
      return [10, 10];
    case TEXTURE_FORMAT.astc12x12:
      return [12, 12];
    default:
      return null;
  }
}

/** How many bytes a texture's mip 0 needs, or `null` for a format this build does not decode. */
export function expectedMipBytes(format: number, width: number, height: number): number | null {
  switch (format) {
    case TEXTURE_FORMAT.rgba32:
    case TEXTURE_FORMAT.argb32:
    case TEXTURE_FORMAT.bgra32:
      return width * height * 4;
    case TEXTURE_FORMAT.rgb24:
      return width * height * 3;
    case TEXTURE_FORMAT.alpha8:
      return width * height;
    case TEXTURE_FORMAT.rgba4444:
    case TEXTURE_FORMAT.argb4444:
    case TEXTURE_FORMAT.r16:
    case TEXTURE_FORMAT.rgb565:
      return width * height * 2;
    default: {
      const block = blockBytes(format);
      if (!block) return null;
      const [blockWidth, blockHeight] = astcBlockSize(format) ?? [4, 4];
      const blocksWide = Math.ceil(width / blockWidth);
      const blocksHigh = Math.ceil(height / blockHeight);
      return blocksWide * blocksHigh * block;
    }
  }
}

export type TextureDecode =
  | {
      readonly ok: true;
      readonly image: PngImage;
      readonly png: Uint8Array;
      readonly formatName: string;
      /** The biggest value an HDR texture held before it was clamped to eight bits, when it held more than 1.0. */
      readonly peak?: number;
    }
  | { readonly ok: false; readonly reason: string };

export interface TextureSource {
  /** The bytes at the stream's offset, already sliced out of the `.resS`. */
  readonly streamBytes?: Uint8Array;
}

function read5(value: number): number {
  return Math.round((value / 31) * 255);
}
function read6(value: number): number {
  return Math.round((value / 63) * 255);
}

function put(out: Uint8Array, base: number, width: number, x: number, y: number, r: number, g: number, b: number, a: number): void {
  const at = base + (y * width + x) * 4;
  if (at + 3 >= out.length) return;
  out[at] = r;
  out[at + 1] = g;
  out[at + 2] = b;
  out[at + 3] = a;
}

/** DXT1: 2 colour endpoints, 32 bits of indices, 4×4 pixels. Index 3 is transparent black when c0 ≤ c1. */
function decodeDxt1(source: Uint8Array, offset: number, out: Uint8Array, width: number, base: number): void {
  const c0 = source[offset] | (source[offset + 1] << 8);
  const c1 = source[offset + 2] | (source[offset + 3] << 8);
  const r0 = read5((c0 >> 11) & 0x1f);
  const g0 = read6((c0 >> 5) & 0x3f);
  const b0 = read5(c0 & 0x1f);
  const r1 = read5((c1 >> 11) & 0x1f);
  const g1 = read6((c1 >> 5) & 0x3f);
  const b1 = read5(c1 & 0x1f);
  const palette: [number, number, number, number][] = [
    [r0, g0, b0, 255],
    [r1, g1, b1, 255],
    c0 > c1
      ? [(2 * r0 + r1) / 3, (2 * g0 + g1) / 3, (2 * b0 + b1) / 3, 255]
      : [(r0 + r1) / 2, (g0 + g1) / 2, (b0 + b1) / 2, 255],
    c0 > c1 ? [(r0 + 2 * r1) / 3, (g0 + 2 * g1) / 3, (b0 + 2 * b1) / 3, 255] : [0, 0, 0, 0],
  ];
  const bits = source[offset + 4] | (source[offset + 5] << 8) | (source[offset + 6] << 16) | (source[offset + 7] << 24);
  for (let pixel = 0; pixel < 16; pixel += 1) {
    const colour = palette[(bits >>> (pixel * 2)) & 3];
    put(out, base, width, pixel & 3, pixel >> 2, colour[0], colour[1], colour[2], colour[3]);
  }
}

/** An 8-value alpha ramp, the shape DXT5's alpha block and BC4 both use. */
function ramp(a0: number, a1: number): number[] {
  const values = [a0, a1];
  if (a0 > a1) {
    for (let index = 1; index < 7; index += 1) values.push(Math.round(((7 - index) * a0 + index * a1) / 7));
  } else {
    for (let index = 1; index < 5; index += 1) values.push(Math.round(((5 - index) * a0 + index * a1) / 5));
    values.push(0, 255);
  }
  return values;
}

function readRampBits(source: Uint8Array, offset: number): bigint {
  let bits = 0n;
  for (let index = 0; index < 6; index += 1) bits |= BigInt(source[offset + 2 + index]) << BigInt(8 * index);
  return bits;
}

function decodeDxt5(source: Uint8Array, offset: number, out: Uint8Array, width: number, base: number): void {
  const alphas = ramp(source[offset], source[offset + 1]);
  const alphaBits = readRampBits(source, offset);
  const c0 = source[offset + 8] | (source[offset + 9] << 8);
  const c1 = source[offset + 10] | (source[offset + 11] << 8);
  const r0 = read5((c0 >> 11) & 0x1f);
  const g0 = read6((c0 >> 5) & 0x3f);
  const b0 = read5(c0 & 0x1f);
  const r1 = read5((c1 >> 11) & 0x1f);
  const g1 = read6((c1 >> 5) & 0x3f);
  const b1 = read5(c1 & 0x1f);
  const palette: [number, number, number][] = [
    [r0, g0, b0],
    [r1, g1, b1],
    [(2 * r0 + r1) / 3, (2 * g0 + g1) / 3, (2 * b0 + b1) / 3],
    [(r0 + 2 * r1) / 3, (g0 + 2 * g1) / 3, (b0 + 2 * b1) / 3],
  ];
  const bits = source[offset + 12] | (source[offset + 13] << 8) | (source[offset + 14] << 16) | (source[offset + 15] << 24);
  for (let pixel = 0; pixel < 16; pixel += 1) {
    const colour = palette[(bits >>> (pixel * 2)) & 3];
    const alpha = alphas[Number((alphaBits >> BigInt(pixel * 3)) & 7n)];
    put(out, base, width, pixel & 3, pixel >> 2, colour[0], colour[1], colour[2], alpha);
  }
}

function decodeBc4(source: Uint8Array, offset: number, out: Uint8Array, width: number, base: number, channel: number): void {
  const values = ramp(source[offset], source[offset + 1]);
  const bits = readRampBits(source, offset);
  for (let pixel = 0; pixel < 16; pixel += 1) {
    const value = values[Number((bits >> BigInt(pixel * 3)) & 7n)];
    put(out, base, width, pixel & 3, pixel >> 2, channel === 0 ? value : 0, channel === 1 ? value : 0, 0, 255);
  }
}

/**
 * Decode mip 0 of one texture.
 *
 * The uncompressed formats are a straight swizzle. DXT1, DXT5, BC4, BC5, BC7 and ASTC at every block size Unity uses
 * (4×4 to 12×12) decode from their own block layout. A format this build does not decode — ETC2, the BC6H modes that
 * are not verified, or a DXT payload whose size does not match its own header (a Crunch stream) — returns a reason
 * that names the format, and the caller lists it.
 */
export function decodeTexture(header: TextureHeader, source: TextureSource = {}): TextureDecode {
  const { width, height, format } = header;
  if (width <= 0 || height <= 0 || width > 8192 || height > 8192)
    return { ok: false, reason: `The texture is ${width}×${height}, which is not a size this import reads.` };
  if (header.stream && header.stream.size > 0 && !source.streamBytes)
    return {
      ok: false,
      reason: `The pixels live in ${header.stream.path || "a .resS stream"} at ${header.stream.offset}, and that stream is not open.`,
    };
  const bytes = header.stream && header.stream.size > 0 ? (source.streamBytes ?? new Uint8Array(0)) : header.inline;
  const needed = expectedMipBytes(format, width, height);
  if (needed === null)
    return { ok: false, reason: `The texture is ${textureFormatName(format)}, which this build does not decode.` };
  if (bytes.length < needed)
    return {
      ok: false,
      reason:
        format === TEXTURE_FORMAT.dxt1 || format === TEXTURE_FORMAT.dxt5
          ? `The texture says ${textureFormatName(format)} and needs ${needed} bytes, but ${bytes.length} are there: it is probably Crunch-compressed, which this build does not decode.`
          : `The texture needs ${needed} bytes of ${textureFormatName(format)} pixels, but ${bytes.length} are there.`,
    };
  const rgba = new Uint8Array(width * height * 4);
  const blocksWide = Math.ceil(width / 4);
  switch (format) {
    case TEXTURE_FORMAT.rgba32:
      rgba.set(bytes.subarray(0, width * height * 4));
      break;
    case TEXTURE_FORMAT.bgra32:
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        rgba[pixel * 4] = bytes[pixel * 4 + 2];
        rgba[pixel * 4 + 1] = bytes[pixel * 4 + 1];
        rgba[pixel * 4 + 2] = bytes[pixel * 4];
        rgba[pixel * 4 + 3] = bytes[pixel * 4 + 3];
      }
      break;
    case TEXTURE_FORMAT.argb32:
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        rgba[pixel * 4] = bytes[pixel * 4 + 1];
        rgba[pixel * 4 + 1] = bytes[pixel * 4 + 2];
        rgba[pixel * 4 + 2] = bytes[pixel * 4 + 3];
        rgba[pixel * 4 + 3] = bytes[pixel * 4];
      }
      break;
    case TEXTURE_FORMAT.rgb24:
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        rgba[pixel * 4] = bytes[pixel * 3];
        rgba[pixel * 4 + 1] = bytes[pixel * 3 + 1];
        rgba[pixel * 4 + 2] = bytes[pixel * 3 + 2];
        rgba[pixel * 4 + 3] = 255;
      }
      break;
    case TEXTURE_FORMAT.alpha8:
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        rgba[pixel * 4] = 255;
        rgba[pixel * 4 + 1] = 255;
        rgba[pixel * 4 + 2] = 255;
        rgba[pixel * 4 + 3] = bytes[pixel];
      }
      break;
    case TEXTURE_FORMAT.r16:
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        const value = bytes[pixel * 2] | (bytes[pixel * 2 + 1] << 8);
        rgba[pixel * 4] = value & 0xff;
        rgba[pixel * 4 + 1] = value & 0xff;
        rgba[pixel * 4 + 2] = value & 0xff;
        rgba[pixel * 4 + 3] = 255;
      }
      break;
    case TEXTURE_FORMAT.rgba4444:
    case TEXTURE_FORMAT.argb4444:
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        const lo = bytes[pixel * 2];
        const hi = bytes[pixel * 2 + 1];
        const c0 = (lo & 0x0f) * 17;
        const c1 = (lo >> 4) * 17;
        const c2 = (hi & 0x0f) * 17;
        const c3 = (hi >> 4) * 17;
        // ARGB4444 keeps alpha in the high nibble; RGBA4444 keeps red in the low one.
        rgba[pixel * 4] = format === TEXTURE_FORMAT.rgba4444 ? c0 : c1;
        rgba[pixel * 4 + 1] = format === TEXTURE_FORMAT.rgba4444 ? c1 : c2;
        rgba[pixel * 4 + 2] = format === TEXTURE_FORMAT.rgba4444 ? c2 : c3;
        rgba[pixel * 4 + 3] = format === TEXTURE_FORMAT.rgba4444 ? c3 : c0;
      }
      break;
    case TEXTURE_FORMAT.rgb565:
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        const value = bytes[pixel * 2] | (bytes[pixel * 2 + 1] << 8);
        rgba[pixel * 4] = read5((value >> 11) & 0x1f);
        rgba[pixel * 4 + 1] = read6((value >> 5) & 0x3f);
        rgba[pixel * 4 + 2] = read5(value & 0x1f);
        rgba[pixel * 4 + 3] = 255;
      }
      break;
    case TEXTURE_FORMAT.dxt1:
    case TEXTURE_FORMAT.dxt5:
    case TEXTURE_FORMAT.bc4:
    case TEXTURE_FORMAT.bc5: {
      const stride = blockBytes(format);
      const blocksHigh = Math.ceil(height / 4);
      for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
        for (let blockX = 0; blockX < blocksWide; blockX += 1) {
          const offset = (blockY * blocksWide + blockX) * stride;
          const base = (blockY * 4 * width + blockX * 4) * 4;
          if (format === TEXTURE_FORMAT.dxt1) decodeDxt1(bytes, offset, rgba, width, base);
          else if (format === TEXTURE_FORMAT.dxt5) decodeDxt5(bytes, offset, rgba, width, base);
          else if (format === TEXTURE_FORMAT.bc4) decodeBc4(bytes, offset, rgba, width, base, 0);
          else {
            // BC5 is two BC4 channels: red in the first block, green in the second.
            decodeBc4(bytes, offset, rgba, width, base, 0);
            const green = new Uint8Array(rgba.length);
            decodeBc4(bytes, offset + 8, green, width, base, 1);
            for (let pixel = 0; pixel < 16; pixel += 1) {
              const x = pixel & 3;
              const y = pixel >> 2;
              const at = base + (y * width + x) * 4;
              if (at + 3 < rgba.length) rgba[at + 1] = green[at + 1];
            }
          }
        }
      }
      break;
    }
    case TEXTURE_FORMAT.astc4x4:
    case TEXTURE_FORMAT.astc5x5:
    case TEXTURE_FORMAT.astc6x6:
    case TEXTURE_FORMAT.astc8x8:
    case TEXTURE_FORMAT.astc10x10:
    case TEXTURE_FORMAT.astc12x12: {
      // ASTC, every block size Unity uses, LDR only: a block that cannot decode — a reserved block mode, an HDR colour endpoint
      // mode, an HDR void-extent block, or parameters out of range — refuses the whole texture by name, never a flat
      // colour.
      const [blockWidth, blockHeight] = astcBlockSize(format) ?? [4, 4];
      const decoded = decodeAstc(bytes, width, height, blockWidth, blockHeight);
      if (!decoded.ok) return { ok: false, reason: `${decoded.reason} (format ${textureFormatName(format)})` };
      rgba.set(decoded.rgba);
      break;
    }
    case TEXTURE_FORMAT.bc6h: {
      // BC6H holds floats and a texture is eight bits a channel, so the colours are clamped to white and the top value
      // is kept: the caller may carry it into the material as emission strength. A reserved-mode block is refused.
      const decoded = decodeBc6h(bytes, 0, width, height);
      if (!decoded.ok) return { ok: false, reason: `${decoded.reason} (format ${textureFormatName(format)})` };
      rgba.set(decoded.rgba);
      const image: PngImage = { width, height, rgba };
      return {
        ok: true,
        image,
        png: encodePng(image),
        formatName: textureFormatName(format),
        peak: decoded.peak > 1 ? decoded.peak : undefined,
      };
    }
    case TEXTURE_FORMAT.bc7:
      rgba.set(decodeBc7(bytes, 0, width, height));
      break;
    default:
      return { ok: false, reason: `The texture is ${textureFormatName(format)}, which this build does not decode.` };
  }
  const image: PngImage = { width, height, rgba };
  return { ok: true, image, png: encodePng(image), formatName: textureFormatName(format) };
}

/** The Sprite fields a scene needs: its texture, its rect and its pivot. */
export interface SpriteInfo {
  readonly name: string;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly pixelsToUnits: number;
  readonly border: readonly number[];
}

export function readSprite(object: UnityObject): SpriteInfo {
  const rect = objectField(object, "m_Rect");
  const offset = objectField(object, "m_Offset");
  return {
    name: stringField(object, "m_Name"),
    rect: {
      x: numberField(rect ?? {}, "x", numberField(offset ?? {}, "x", 0)),
      y: numberField(rect ?? {}, "y", numberField(offset ?? {}, "y", 0)),
      width: numberField(rect ?? {}, "width", 0),
      height: numberField(rect ?? {}, "height", 0),
    },
    pixelsToUnits: numberField(object, "m_PixelsToUnits", 100) || 100,
    border: arrayField(object, "m_Border").map((value) => Number(value)),
  };
}

/** True when a texture object carries pixels at all (a `.resS` stream or inline bytes). */
export function textureHasPixels(header: TextureHeader): boolean {
  return (header.stream !== null && header.stream.size > 0) || header.inline.length > 0;
}

export { UnityFormatError };
