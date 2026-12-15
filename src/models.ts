/**
 * Penteract Unity Scene Importer — the model formats a Unity project folder actually holds.
 *
 * A project keeps a mesh in one of three places: inside the scene (a built-in or an imported `.asset`), in a `.obj` text
 * file, or in an `.fbx`. The `.obj` text form is read here. An `.fbx` is not: Penteract already has an FBX reader with
 * its own decompressor, and a second one in a plugin would be two answers to one question. The project reader takes a
 * resolver instead, so the caller passes bytes to the reader the editor already trusts.
 */
import { UnityFormatError } from "./binary";
import { encodePng } from "./png";
import type { UnityMesh } from "./mesh";

/** Build one mesh from plain arrays; the shapes are the only thing every model format shares. */
export function meshFromArrays(input: {
  readonly name: string;
  readonly positions: readonly number[];
  readonly normals?: readonly number[];
  readonly uvs?: readonly number[];
  readonly indices: readonly number[];
}): UnityMesh {
  const positions = new Float32Array(input.positions);
  const vertexCount = positions.length / 3;
  if (!Number.isInteger(vertexCount) || vertexCount === 0)
    throw new UnityFormatError("This model has no vertices in its position list.");
  const indices = new Uint32Array(input.indices);
  for (const index of indices)
    if (index >= vertexCount) throw new UnityFormatError(`This model names vertex ${index} but holds ${vertexCount}.`);
  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (let index = 0; index < vertexCount; index += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], positions[index * 3 + axis]);
      max[axis] = Math.max(max[axis], positions[index * 3 + axis]);
    }
  }
  return {
    name: input.name,
    positions,
    normals: input.normals?.length ? new Float32Array(input.normals) : null,
    uvs: input.uvs?.length ? new Float32Array(input.uvs) : null,
    colors: null,
    indices,
    submeshes: [{ indexCount: indices.length, firstByte: 0, baseVertex: 0, firstVertex: 0, vertexCount, topology: 0, slot: 0 }],
    bounds: {
      center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
      size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    },
    vertexCount,
    triangles: Math.floor(indices.length / 3),
    // A model file read from a project folder carries no skin; a skinned mesh comes from a bundle's mesh object.
    skinJoints: null,
    skinWeights: null,
    bindPoses: new Float64Array(0),
    boneNameHashes: [],
    compression: 0,
  };
}

/**
 * Read an `.obj` file: `v`, `vn`, `vt` and `f` lines, with a face corner written as `v/vt/vn` or `v//vn` or `v`.
 *
 * Unity triangulates a polygon face itself; an importer given a quad has to do the same, so a face with more than three
 * corners becomes a fan. A face index is one-based in the file and may be negative (relative to the end).
 */
export function readObjMesh(text: string, name = "Model"): UnityMesh {
  const sourcePositions: number[] = [];
  const sourceNormals: number[] = [];
  const sourceUvs: number[] = [];
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const map = new Map<string, number>();
  let sawFace = false;
  const index = (raw: string, count: number): number => {
    const value = Number(raw);
    if (!Number.isFinite(value) || value === 0) throw new UnityFormatError(`This .obj names index “${raw}”, which is not a vertex index.`);
    return value > 0 ? value - 1 : count + value;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === "v") sourcePositions.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
    else if (parts[0] === "vn") sourceNormals.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
    else if (parts[0] === "vt") sourceUvs.push(Number(parts[1]), parts[2] === undefined ? 0 : Number(parts[2]));
    else if (parts[0] === "f") {
      sawFace = true;
      const corners: number[] = [];
      for (const corner of parts.slice(1)) {
        if (!corner) continue;
        const [v, t, n] = corner.split("/");
        const key = `${v}/${t ?? ""}/${n ?? ""}`;
        const known = map.get(key);
        if (known !== undefined) {
          corners.push(known);
          continue;
        }
        const position = index(v, sourcePositions.length / 3) * 3;
        if (position < 0 || position + 2 >= sourcePositions.length)
          throw new UnityFormatError(`This .obj names vertex ${v}, but the file has ${sourcePositions.length / 3}.`);
        // An .obj keeps one vertex table and separate index tables, so a corner whose normal or UV differs from its
        // neighbour is its own vertex here, which is exactly what Unity's importer does too.
        const vertex = positions.length / 3;
        map.set(key, vertex);
        corners.push(vertex);
        positions.push(sourcePositions[position], sourcePositions[position + 1], sourcePositions[position + 2]);
        const normal = n ? index(n, sourceNormals.length / 3) * 3 : -1;
        normals.push(
          normal >= 0 && normal + 2 < sourceNormals.length ? sourceNormals[normal] : 0,
          normal >= 0 && normal + 2 < sourceNormals.length ? sourceNormals[normal + 1] : 0,
          normal >= 0 && normal + 2 < sourceNormals.length ? sourceNormals[normal + 2] : 0,
        );
        const uv = t ? index(t, sourceUvs.length / 2) * 2 : -1;
        uvs.push(uv >= 0 && uv + 1 < sourceUvs.length ? sourceUvs[uv] : 0, uv >= 0 && uv + 1 < sourceUvs.length ? sourceUvs[uv + 1] : 0);
      }
      for (let corner = 1; corner + 1 < corners.length; corner += 1) indices.push(corners[0], corners[corner], corners[corner + 1]);
    }
  }
  if (!sawFace) throw new UnityFormatError("This .obj has no faces, so there is nothing to draw.");
  return meshFromArrays({
    name,
    positions,
    normals: normals.some((value) => value !== 0) ? normals : undefined,
    uvs: uvs.length ? uvs : undefined,
    indices,
  });
}

/** A PNG's width and height from its own IHDR chunk, without decoding it. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

/**
 * Read an uncompressed or RLE true-colour TGA, which is the other picture a Unity project may hold.
 *
 * A TGA whose colour map or interlacing this reader does not support is refused with the sentence that names it, and
 * the texture is listed. Unity projects increasingly use PNG, but a TGA has to stay readable for older content.
 */
export function readTga(bytes: Uint8Array): { width: number; height: number; png: Uint8Array } | { error: string } {
  if (bytes.length < 18) return { error: "This .tga is shorter than its own header." };
  const header = new Uint8Array(bytes.buffer, bytes.byteOffset, 18);
  const idLength = header[0];
  const colourMap = header[1];
  const imageType = header[2];
  const width = header[12] | (header[13] << 8);
  const height = header[14] | (header[15] << 8);
  const depth = header[16];
  if (colourMap) return { error: "This .tga has a colour map, which this build does not read." };
  if (![2, 3, 10, 11].includes(imageType))
    return { error: `This .tga is image type ${imageType}; this build reads true-colour and grey (2, 3, 10, 11).` };
  if (width <= 0 || height <= 0) return { error: "This .tga declares no pixels." };
  if (header[17] & 0x40) return { error: "This .tga is interlaced, which this build does not read." };
  const bytesPerPixel = depth === 24 ? 3 : depth === 32 ? 4 : depth === 8 ? 1 : 0;
  if (!bytesPerPixel) return { error: `This .tga is ${depth} bits per pixel; this build reads 8, 24 and 32.` };
  const rgba = new Uint8Array(width * height * 4);
  let at = 18 + idLength;
  const write = (index: number, b: number, g: number, r: number, a: number): void => {
    const x = index % width;
    const y = Math.floor(index / width);
    // A TGA row 0 is the bottom row unless the header's top-origin bit is set.
    const target = ((header[17] & 0x20 ? y : height - 1 - y) * width + x) * 4;
    rgba[target] = r;
    rgba[target + 1] = g;
    rgba[target + 2] = b;
    rgba[target + 3] = a;
  };
  const readPixel = (index: number): void => {
    if (at + bytesPerPixel > bytes.length) throw new UnityFormatError("This .tga ends before its pixels do.");
    if (bytesPerPixel === 1) {
      const value = bytes[at];
      write(index, value, value, value, 255);
    } else {
      const b = bytes[at];
      const g = bytes[at + 1];
      const r = bytes[at + 2];
      const a = bytesPerPixel === 4 ? bytes[at + 3] : 255;
      write(index, b, g, r, a);
    }
    at += bytesPerPixel;
  };
  try {
    if (imageType === 2 || imageType === 3) {
      for (let index = 0; index < width * height; index += 1) readPixel(index);
    } else {
      let index = 0;
      while (index < width * height) {
        if (at >= bytes.length) throw new UnityFormatError("This .tga ends before its pixels do.");
        const packet = bytes[at++];
        const count = (packet & 0x7f) + 1;
        if (packet & 0x80) {
          const start = at;
          for (let run = 0; run < count && index < width * height; run += 1) {
            at = start;
            readPixel(index++);
          }
          at = start + bytesPerPixel;
        } else {
          for (let run = 0; run < count && index < width * height; run += 1) readPixel(index++);
        }
      }
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  return { width, height, png: encodePng({ width, height, rgba }) };
}
