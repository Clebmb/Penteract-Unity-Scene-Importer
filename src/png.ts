/**
 * Penteract Unity Scene Importer — a PNG writer with no dependency.
 *
 * A decoded Unity texture has to reach Penteract's material library as a picture, and Penteract's library takes PNG
 * data URLs. This encoder writes a valid PNG with stored (uncompressed) deflate blocks: bigger than a compressed one,
 * exactly correct, and it needs no zlib. A 1024² texture is about 3 MB, which the material library's budget holds, and
 * the picture that goes to the GPU is the same either way.
 */
import { UnityFormatError } from "./binary";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb8_8320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffff_ffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffff_ffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let index = 0; index < 4; index += 1) out[4 + index] = type.charCodeAt(index);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/** deflate, stored blocks only: a 5-byte header, up to 65,535 bytes per block, and a final-block flag. */
function deflateStored(raw: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(raw.length / 65_535));
  const out = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  let position = 0;
  out[position++] = 0x78; // zlib: deflate, 32K window
  out[position++] = 0x01; // no dictionary, fastest level
  for (let block = 0; block < blocks; block += 1) {
    const start = block * 65_535;
    const length = Math.min(65_535, raw.length - start);
    const last = block === blocks - 1;
    out[position++] = last ? 1 : 0;
    out[position++] = length & 0xff;
    out[position++] = (length >>> 8) & 0xff;
    out[position++] = ~length & 0xff;
    out[position++] = (~length >>> 8) & 0xff;
    out.set(raw.subarray(start, start + length), position);
    position += length;
  }
  new DataView(out.buffer).setUint32(position, adler32(raw), false);
  return out.subarray(0, position + 4);
}

export interface PngImage {
  readonly width: number;
  readonly height: number;
  /** RGBA, 8 bits per channel, rows top to bottom. */
  readonly rgba: Uint8Array;
}

/** Encode one RGBA image as a PNG. A wrong buffer length is refused, because a short buffer would shift every row. */
export function encodePng(image: PngImage): Uint8Array {
  const { width, height, rgba } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
    throw new UnityFormatError(`A picture cannot be ${width} by ${height}.`);
  if (rgba.length !== width * height * 4)
    throw new UnityFormatError(
      `A ${width}×${height} picture needs ${width * height * 4} bytes of RGBA, and this one has ${rgba.length}.`,
    );
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let row = 0; row < height; row += 1) {
    raw[row * (stride + 1)] = 0; // filter: none
    raw.set(rgba.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1);
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace
  const ihdr = chunk("IHDR", header);
  const idat = chunk("IDAT", deflateStored(raw));
  const iend = chunk("IEND", new Uint8Array(0));
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const out = new Uint8Array(signature.length + ihdr.length + idat.length + iend.length);
  out.set(signature, 0);
  out.set(ihdr, signature.length);
  out.set(idat, signature.length + ihdr.length);
  out.set(iend, signature.length + ihdr.length + idat.length);
  return out;
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function base64(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index];
    const b = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const c = index + 2 < bytes.length ? bytes[index + 2] : 0;
    out += BASE64[a >> 2];
    out += BASE64[((a & 3) << 4) | (b >> 4)];
    out += index + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)] : "=";
    out += index + 2 < bytes.length ? BASE64[c & 63] : "=";
  }
  return out;
}

export function pngDataUrl(bytes: Uint8Array): string {
  return `data:image/png;base64,${base64(bytes)}`;
}
